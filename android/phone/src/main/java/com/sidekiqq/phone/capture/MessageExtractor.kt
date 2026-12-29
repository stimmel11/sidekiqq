package com.sidekiqq.phone.capture

import com.sidekiqq.shared.model.AttachmentKind
import com.sidekiqq.shared.model.IngestAttachment
import com.sidekiqq.shared.model.IngestHandleKind
import com.sidekiqq.shared.model.IngestMessage
import com.sidekiqq.shared.model.IngestSender
import com.sidekiqq.shared.model.MessageDirection
import java.security.MessageDigest
import java.time.Instant

/** One `MessagingStyle` entry, copied out of the notification (plain data, so it's JVM-testable). */
data class SnapshotMessage(
    val text: String,
    val timeMillis: Long,
    /** The sender's display name as the app shows it (untrusted). */
    val senderName: String?,
    /** `Person.uri`, e.g. `tel:+13035550100`, when the app sets one. */
    val senderUri: String?,
    /** True for the device user's own message. */
    val fromUser: Boolean,
    /** `dataMimeType` of an attached image/audio/video, if any (the data itself is never read). */
    val mimeType: String? = null,
)

/** What the listener copies out of a `StatusBarNotification` for an allowlisted, turned-on app. */
data class NotificationSnapshot(
    val appPackage: String,
    val postedAtMillis: Long,
    val ongoing: Boolean,
    val groupSummary: Boolean,
    /** Shortcut id, else `LocusId`: the app's stable conversation id. Never the title. */
    val conversationId: String?,
    val title: String?,
    val text: String?,
    val conversationTitle: String?,
    val isGroupConversation: Boolean,
    /** `MessagingStyle` entries, oldest first; empty when the notification has none. */
    val messages: List<SnapshotMessage>,
    /** `Notification.category`; the title+text fallback is used only for `"msg"` (CATEGORY_MESSAGE). */
    val category: String? = null,
)

/**
 * Turns a notification snapshot into ingest messages (docs/CHANNELS.md §5.1, §7). Pure: it reads
 * nothing from Android and sends nothing.
 *
 * Skipped entirely: apps not in [CaptureApps], our own notifications, ongoing notifications, group
 * summaries, and notifications with no stable conversation id (the thread key must never come from
 * the title, which the sender controls). Messages that look like one-time codes never leave the phone.
 */
object MessageExtractor {
    const val MAX_TEXT = 4000
    private const val MAX_THREAD_KEY = 256
    private const val MAX_TITLE = 500
    private const val MAX_NAME = 200
    private const val MAX_HANDLE = 128

    /** The owner's own messages: the brain marks them `isOwner` from `direction: "out"`. */
    const val OWNER_HANDLE = "me"

    /**
     * @param notBeforeMillis when the owner turned this app on: older messages (the conversation
     *   history a `MessagingStyle` notification carries) are not reported.
     */
    fun extract(snapshot: NotificationSnapshot, ownPackage: String, notBeforeMillis: Long = 0): List<IngestMessage> {
        if (snapshot.appPackage == ownPackage) return emptyList()
        if (!CaptureApps.isKnown(snapshot.appPackage)) return emptyList()
        if (snapshot.ongoing || snapshot.groupSummary) return emptyList()
        val conversationId = snapshot.conversationId?.trim().orEmpty()
        if (conversationId.isEmpty()) return emptyList()
        val threadKey = threadKey(snapshot.appPackage, conversationId)

        if (snapshot.postedAtMillis < notBeforeMillis) return emptyList()

        if (snapshot.messages.isNotEmpty()) {
            val title = clean(
                snapshot.conversationTitle
                    ?: snapshot.messages.firstOrNull { !it.fromUser }?.senderName
                    ?: snapshot.title,
                MAX_TITLE,
            )
            return snapshot.messages.mapNotNull { m ->
                val attachments = listOfNotNull(attachmentFor(m.mimeType))
                val at = messageTime(m.timeMillis, snapshot.postedAtMillis)
                if (at < notBeforeMillis) return@mapNotNull null
                val body = m.text.trim()
                if (body.isEmpty() && attachments.isEmpty()) return@mapNotNull null
                if (OneTimeCodes.looksLikeCode(body)) return@mapNotNull null
                val (text, complete) = capText(body, complete = true)
                IngestMessage(
                    threadKey = threadKey,
                    threadTitle = title,
                    isGroup = snapshot.isGroupConversation,
                    direction = if (m.fromUser) MessageDirection.OUT else MessageDirection.IN,
                    from = if (m.fromUser) ownerSender() else sender(m.senderName, m.senderUri),
                    at = iso(at),
                    text = text,
                    textComplete = complete,
                    attachments = attachments,
                )
            }
        }

        // No MessagingStyle: title + text, which may be a cut-off preview. Only for message
        // notifications, so missed calls or "message not sent" notices aren't reported as texts.
        if (snapshot.category != CATEGORY_MESSAGE) return emptyList()
        val from = snapshot.title?.let { clean(it, MAX_NAME) }.orEmpty()
        val body = snapshot.text?.trim().orEmpty()
        if (from.isEmpty() || body.isEmpty()) return emptyList()
        if (OneTimeCodes.looksLikeCode(body)) return emptyList()
        val (text, _) = capText(body, complete = false)
        return listOf(
            IngestMessage(
                threadKey = threadKey,
                threadTitle = clean(snapshot.conversationTitle ?: from, MAX_TITLE),
                isGroup = snapshot.isGroupConversation,
                direction = MessageDirection.IN,
                from = sender(from, null),
                at = iso(snapshot.postedAtMillis),
                text = text,
                textComplete = false,
            ),
        )
    }

    private const val CATEGORY_MESSAGE = "msg"
    private const val MAX_FUTURE_MS = 5 * 60_000L

    /** The app's own time, unless missing or implausible (later than the post time + 5 min): then the post time. */
    internal fun messageTime(timeMillis: Long, postedAtMillis: Long): Long =
        if (timeMillis <= 0 || timeMillis > postedAtMillis + MAX_FUTURE_MS) postedAtMillis else timeMillis

    /** `<package>:<conversation id>`, hashed when it would be longer than the brain accepts. */
    fun threadKey(appPackage: String, conversationId: String): String {
        val raw = "$appPackage:$conversationId"
        if (raw.length <= MAX_THREAD_KEY) return raw
        val digest = MessageDigest.getInstance("SHA-256").digest(conversationId.toByteArray(Charsets.UTF_8))
        return "$appPackage#" + digest.joinToString("") { "%02x".format(it) }
    }

    private fun ownerSender() = IngestSender(handle = OWNER_HANDLE, handleKind = IngestHandleKind.NAME)

    private val phoneLike = Regex("""^\+?[0-9(][0-9\s\-().]{1,22}$""")

    /** A `tel:` uri or a phone-shaped name becomes a phone handle (the brain re-checks); anything else is a name. */
    internal fun sender(name: String?, uri: String?): IngestSender {
        val shown = name?.let { clean(it, MAX_NAME) }?.takeIf { it.isNotEmpty() }
        val tel = uri?.takeIf { it.startsWith("tel:", ignoreCase = true) }
            ?.substring(4)?.let { decodeTel(it) }?.trim()
            ?.takeIf { phoneLike.matches(it) }
        if (tel != null) return IngestSender(handle = compactPhone(tel), handleKind = IngestHandleKind.PHONE, name = shown)
        if (shown != null && phoneLike.matches(shown)) {
            return IngestSender(handle = compactPhone(shown), handleKind = IngestHandleKind.PHONE)
        }
        return IngestSender(handle = (shown ?: "unknown").take(MAX_HANDLE), handleKind = IngestHandleKind.NAME, name = shown)
    }

    /** Percent-decodes a `tel:` body; a literal `+` stays a plus (URLDecoder would turn it into a space). */
    private fun decodeTel(s: String): String? = try {
        java.net.URLDecoder.decode(s.replace("+", "%2B"), "UTF-8")
    } catch (_: IllegalArgumentException) {
        null
    }

    private fun compactPhone(s: String) = s.replace(Regex("""[\s\-().]"""), "").take(MAX_HANDLE)

    private fun attachmentFor(mimeType: String?): IngestAttachment? {
        val type = mimeType?.lowercase()?.substringBefore('/') ?: return null
        val kind = when (type) {
            "image" -> AttachmentKind.IMAGE
            "audio" -> AttachmentKind.AUDIO
            "video" -> AttachmentKind.VIDEO
            "application", "text" -> AttachmentKind.FILE
            else -> AttachmentKind.OTHER
        }
        return IngestAttachment(kind)
    }

    private fun capText(text: String, complete: Boolean): Pair<String, Boolean> {
        if (text.length <= MAX_TEXT) return text to complete
        // Don't split a surrogate pair at the cut.
        var end = MAX_TEXT
        if (Character.isHighSurrogate(text[end - 1])) end--
        return text.substring(0, end) to false
    }

    /** One line, no control characters, at most [max] chars. */
    internal fun clean(s: String?, max: Int): String {
        if (s == null) return ""
        val sb = StringBuilder()
        var lastSpace = false
        for (ch in s) {
            val c = if (ch.isWhitespace() || Character.isISOControl(ch)) ' ' else ch
            if (c == ' ') {
                if (!lastSpace && sb.isNotEmpty()) sb.append(' ')
                lastSpace = true
            } else {
                sb.append(c)
                lastSpace = false
            }
        }
        return sb.toString().trimEnd().take(max).trimEnd()
    }

    private fun iso(millis: Long): String = Instant.ofEpochMilli(millis).toString()
}

/**
 * Verification / one-time codes never leave the phone (docs/CHANNELS.md §7), in addition to
 * Android 15's own redaction. Deliberately broad: a missed business text costs less than a leaked code.
 */
object OneTimeCodes {
    // No leading word boundary on "code" so compounds like "Bestätigungscode" / "verificatiecode" match.
    private val keyword = Regex(
        """(?i)(code|codes|kode|codice|\bcódigo|\bcodigo|\botp\b|\bpasscode|\bpassword|\bpin\b|\bverif\w*|""" +
            """\bone[- ]?time\b|\b2fa\b|\btwo[- ]factor|\bauthenticat\w*|\blog ?in\w*|\bsign ?in\w*|""" +
            """\bconfirm\w*|\btoken\b|код|验证码|認証)""",
    )

    /**
     * A 4–8 digit run, `123-456` / `123 456`, `12 34 56`, Google's `G-123456`, or an alphanumeric
     * code with at least one digit and one letter like `X7K-9PQ` / `A1B2C3`.
     */
    private val digits = Regex(
        """(?<![0-9])(?:[0-9]{4,8}|[0-9]{3}[- ][0-9]{3}|[0-9]{2} [0-9]{2} [0-9]{2})(?![0-9])|\bG-[0-9]{4,8}\b|""" +
            """\b(?=[A-Z0-9-]*[0-9])(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{3,4}-?[A-Z0-9]{3,4}\b""",
    )

    fun looksLikeCode(text: String): Boolean = keyword.containsMatchIn(text) && digits.containsMatchIn(text)
}
