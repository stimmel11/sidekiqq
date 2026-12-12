package com.sidekiqq.shared.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/*
 * Kotlin mirrors of the Brain API models in ARCHITECTURE.md.
 * Field names match the JSON exactly; optional TS fields are nullable with a null default.
 */

@Serializable
enum class Importance { CRITICAL, HIGH, MEDIUM, LOW, FYI }

@Serializable
enum class Confidence { CONFIRMED, LIKELY, INFERRED, UNKNOWN }

/** Device kind. Serialized lowercase ("watch", "glasses", "medallion", "phone", "reachy", "web"). */
@Serializable
enum class Device(val wire: String) {
    @SerialName("watch") WATCH("watch"),
    @SerialName("glasses") GLASSES("glasses"),
    @SerialName("medallion") MEDALLION("medallion"),
    @SerialName("phone") PHONE("phone"),
    /** Reachy Mini desktop robot (Python app in /reachy). Never used by the Android apps themselves. */
    @SerialName("reachy") REACHY("reachy"),
    /**
     * A signed-in browser (owner dashboard / customer web app). Never used by the Android apps
     * themselves and never pairable; it can appear in timelines and command `from` fields, never as a target.
     */
    @SerialName("web") WEB("web"),
}

/**
 * Commitment status. OPEN / DONE / OVERDUE appear on [Commitment.status].
 * ALL exists only as a `?status=all` query filter and never appears in a payload.
 */
@Serializable
enum class CommitmentStatus(val wire: String) {
    @SerialName("open") OPEN("open"),
    @SerialName("done") DONE("done"),
    @SerialName("overdue") OVERDUE("overdue"),
    @SerialName("all") ALL("all"),
}

/**
 * Values of [CommitmentSource.kind]. A plain string on the wire (like [AlertKind] and
 * [Draft.kind]), so a newer brain can add kinds without breaking `GET /api/commitments` decoding
 * on older apps (docs/CHANNELS.md §2). Treat unknown kinds like [OTHER]: show the item, label the
 * source generically.
 */
object SourceKind {
    const val EMAIL = "email"
    const val MEETING = "meeting"
    const val VOICE = "voice"
    /** Reserved for channel messages (SMS, Messenger, ...). The brain does not emit it yet. */
    const val MESSAGE = "message"
    /** Reserved for voicemail transcripts. The brain does not emit it yet. */
    const val VOICEMAIL = "voicemail"
    /** Not a wire value: what [normalize] returns for a kind this build doesn't know. */
    const val OTHER = "other"

    private val KNOWN = setOf(EMAIL, MEETING, VOICE, MESSAGE, VOICEMAIL)

    /** The kind if this build knows it, else [OTHER]. Use this before branching on a kind. */
    fun normalize(kind: String): String = if (kind in KNOWN) kind else OTHER
}

@Serializable
data class CommitmentSource(
    /** One of [SourceKind]; unknown values from a newer brain are kept as sent. */
    val kind: String,
    val ref: String? = null,
)

@Serializable
data class Commitment(
    val id: String,
    val who: String,
    val what: String,
    val madeAt: String,
    val dueAt: String? = null,
    val dueInferred: Boolean = false,
    val status: CommitmentStatus,
    val client: String? = null,
    val project: String? = null,
    val source: CommitmentSource,
    val confidence: Confidence,
)

@Serializable
data class FollowUp(
    val id: String,
    val person: String,
    val client: String? = null,
    val reason: String,
    val daysQuiet: Int? = null,
    val importance: Importance,
    val suggestedMessage: String? = null,
    val draftId: String? = null,
)

@Serializable
data class TopItem(
    val id: String,
    val title: String,
    val why: String,
    val importance: Importance,
    val dueAt: String? = null,
)

@Serializable
enum class ActionType {
    @SerialName("draft_created") DRAFT_CREATED,
    @SerialName("commitment_added") COMMITMENT_ADDED,
    @SerialName("event_proposed") EVENT_PROPOSED,
}

@Serializable
data class Action(
    val type: ActionType,
    val id: String,
    val summary: String,
    /**
     * `draft_created` only: the draft's kind (see [DraftKind]), a plain string so new kinds can't
     * break parsing. Absent from older brains = "email". Don't offer to approve a kind you don't know.
     */
    val draftKind: String? = null,
)

// ---- Drafts (GET /api/drafts) ----

/** Start and end (ISO-8601) of a calendar draft. */
@Serializable
data class DraftWhen(
    val start: String,
    val end: String,
)

/**
 * A pending draft from `GET /api/drafts`: an action the owner must confirm before
 * `POST /api/drafts/:id/approve` executes it.
 *
 * [readback] is the one sentence to speak or show before asking for confirmation. The brain builds
 * it in code (every recipient address in full, the subject, the time for calendar kinds), so prefer
 * it over composing your own from [to]/[subject]. It is also what `Action.summary` carries for
 * `draft_created`. Older brains don't send it, hence the empty default.
 *
 * [kind] is a plain string (see [DraftKind]) so a newer brain can add kinds without breaking
 * parsing; absent = "email". Don't offer to approve a kind you don't know.
 */
@Serializable
data class Draft(
    val id: String,
    val kind: String = DraftKind.EMAIL,
    val to: List<String> = emptyList(),
    val cc: List<String> = emptyList(),
    val subject: String = "",
    val body: String = "",
    val readback: String = "",
    /** Calendar kinds only. */
    val `when`: DraftWhen? = null,
    /** Calendar kinds only: the event location. */
    val location: String? = null,
    /** calendar_invite only: "meet" = a Google Meet link, "zoom" = a Zoom link, added when it's sent. */
    val conference: String? = null,
    val client: String? = null,
    val createdAt: String,
)

object DraftKind {
    const val EMAIL = "email"
    const val CALENDAR_INVITE = "calendar_invite"
    const val CALENDAR_HOLD = "calendar_hold"

    /** Kinds this app knows how to word a confirm step for. Anything else is never approved here. */
    val APPROVABLE: Set<String> = setOf(EMAIL, CALENDAR_INVITE)

    /** [Action.draftKind] / [Draft.kind] with the back-compatible default (absent = email). */
    fun of(kind: String?): String = kind ?: EMAIL
}

@Serializable
enum class BriefKind(val wire: String) {
    @SerialName("daily") DAILY("daily"),
    @SerialName("eod") EOD("eod"),
    @SerialName("weekly") WEEKLY("weekly"),
}

@Serializable
data class BriefSection(
    val title: String,
    val items: List<String> = emptyList(),
)

@Serializable
data class Brief(
    val kind: BriefKind,
    val generatedAt: String,
    val sections: List<BriefSection> = emptyList(),
    val top5: List<TopItem> = emptyList(),
)

@Serializable
data class AskResponse(
    val reply: String,
    val spoken: String,
    val conversationId: String,
    val actions: List<Action> = emptyList(),
)

@Serializable
data class Top5Response(
    val items: List<TopItem> = emptyList(),
    val updatedAt: String,
)

// ---- Request / envelope types (wire-only) ----

@Serializable
data class AskRequest(
    val text: String,
    val device: Device,
    val conversationId: String? = null,
)

@Serializable
data class TranscribeResponse(val text: String)

@Serializable
data class ItemsResponse<T>(val items: List<T> = emptyList())

@Serializable
data class OkResponse(val ok: Boolean = false)

/**
 * POST /api/devices/register, FCM form. The brain's `transport` field defaults to "fcm", so native apps
 * omit it. `transport: "webpush"` is for browsers (`web` devices) only and has no Kotlin model.
 */
@Serializable
data class RegisterDeviceRequest(val fcmToken: String, val device: Device)

/** POST /api/devices/pair body, matching brain/src/app/api/devices/pair/route.ts. */
@Serializable
data class PairRequest(val code: String, val device: Device = Device.PHONE)

@Serializable
data class PairResponse(val token: String)

// ---- Device commands (GET/POST /api/commands, POST /api/commands/:id/ack) ----

/**
 * A command started on one device to run on another (e.g. "call Dana" said to the watch opens the
 * dialer on the phone). Every command is a hand-off: show [label] and act ONLY after the owner taps.
 * Never auto-launch, never dial with ACTION_CALL (use ACTION_DIAL), never send anything because of one.
 * For call_contact, show [number] on its own line (not only inside [label]). Treat a command as live
 * only while GET /api/commands still returns it (don't trust the device clock against [expiresAt]).
 *
 * [kind] is a plain string (see [CommandKind]) so a newer brain can add kinds without breaking
 * parsing; ignore kinds you don't know.
 */
@Serializable
data class DeviceCommand(
    val id: String,
    val at: String,
    val expiresAt: String,
    val kind: String,
    val label: String,
    val from: String,
    val url: String? = null,
    val number: String? = null,
    val name: String? = null,
    /** call_contact: "phone" or "whatsapp". */
    val app: String? = null,
    /** reachy_wake: "chat", "brief", "dance" or "game". reachy_start: "chat", "brief" or "dance". */
    val activity: String? = null,
)

object CommandKind {
    const val OPEN_URL = "open_url"
    const val CALL_CONTACT = "call_contact"
    const val REACHY_WAKE = "reachy_wake"
    /** Phone: start the SideKiqq app on Reachy over the home LAN after a tap, then queue a reachy_wake. */
    const val REACHY_START = "reachy_start"
}

/**
 * Values of the `kind` key in alert pushes (FCM data) and `GET /api/alerts` items. A plain string
 * on the wire, so a newer brain can add kinds; show unknown kinds as a plain notification.
 */
object AlertKind {
    const val EMAIL = "email"
    const val COMMITMENT_OVERDUE = "commitment_overdue"
    /** A connected account (e.g. Google) stopped working; the owner reconnects it from the dashboard. */
    const val CONNECTION_NEEDS_REAUTH = "connection_needs_reauth"
}

/** Values for [DeviceCommand.app] / [CreateCommandRequest.app]. WhatsApp needs a "+" international number. */
object CallApp {
    const val PHONE = "phone"
    const val WHATSAPP = "whatsapp"
}

/** Values for [DeviceCommand.activity] / [CreateCommandRequest.activity]. */
object ReachyActivity {
    const val CHAT = "chat"
    const val BRIEF = "brief"
    const val DANCE = "dance"
    const val GAME = "game"
}

/** What the owner did with a command on its target device. */
@Serializable
enum class CommandResult {
    @SerialName("opened") OPENED,
    @SerialName("dismissed") DISMISSED,
    @SerialName("failed") FAILED,
}

/** Route to a specific paired device id, or to the most recently seen device of a kind. Give one, not both. */
@Serializable
data class CommandTarget(
    val deviceId: String? = null,
    val device: Device? = null,
)

@Serializable
data class CreateCommandRequest(
    val kind: String,
    val target: CommandTarget? = null,
    val url: String? = null,
    val number: String? = null,
    val name: String? = null,
    val app: String? = null,
    val activity: String? = null,
)

@Serializable
data class CreateCommandResponse(
    val command: DeviceCommand,
    val deviceId: String,
    /** Device kind as a plain string ("phone", "reachy", ...) so a new kind can't break parsing. */
    val device: String,
)

@Serializable
data class AckCommandRequest(val result: CommandResult)

// --- Channels: POST /api/messages/ingest (docs/CHANNELS.md §5.1). Read-only: nothing here sends. ---

/** Devices only see phone numbers or display names; API ids come from provider/Meta webhooks only. */
@Serializable
enum class IngestHandleKind {
    @SerialName("phone") PHONE,
    @SerialName("name") NAME,
}

@Serializable
enum class MessageDirection {
    @SerialName("in") IN,
    /** The owner's own message (e.g. a MessagingStyle entry from the device user). */
    @SerialName("out") OUT,
}

@Serializable
enum class AttachmentKind {
    @SerialName("image") IMAGE,
    @SerialName("audio") AUDIO,
    @SerialName("video") VIDEO,
    @SerialName("file") FILE,
    @SerialName("other") OTHER,
}

@Serializable
data class IngestSender(val handle: String, val handleKind: IngestHandleKind, val name: String? = null)

@Serializable
data class IngestAttachment(val kind: AttachmentKind, val note: String? = null)

@Serializable
data class IngestMessage(
    /** The source's stable conversation id (shortcut/conversation id or LocusId), never the title. */
    val threadKey: String,
    val threadTitle: String = "",
    val isGroup: Boolean = false,
    val direction: MessageDirection = MessageDirection.IN,
    val from: IngestSender,
    /** ISO-8601 with offset. */
    val at: String,
    val text: String,
    /** false when a notification preview may be cut off. */
    val textComplete: Boolean,
    val attachments: List<IngestAttachment> = emptyList(),
    val externalId: String? = null,
)

/** The app the notifications came from. The brain maps the package to a channel kind; unknown packages get 400. */
@Serializable
data class IngestChannel(val appPackage: String, val label: String = "")

/** At most 50 messages and 64 KB per call. */
@Serializable
data class IngestMessagesRequest(val channel: IngestChannel, val messages: List<IngestMessage>)

@Serializable
data class IngestMessagesResponse(
    val accepted: Int = 0,
    val duplicates: Int = 0,
    /** threadKeys the owner muted: stop reporting those. */
    val mutedThreads: List<String> = emptyList(),
)
