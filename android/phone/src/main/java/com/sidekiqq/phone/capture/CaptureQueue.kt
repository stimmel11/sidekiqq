package com.sidekiqq.phone.capture

import com.sidekiqq.shared.SideKiqqJson
import com.sidekiqq.shared.model.IngestChannel
import com.sidekiqq.shared.model.IngestMessage
import com.sidekiqq.shared.model.IngestMessagesRequest
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File

@Serializable
data class QueuedMessage(
    val id: Long,
    val appPackage: String,
    val message: IngestMessage,
    /** When it was queued (epoch ms). Older than [CaptureQueue.MAX_AGE_MS] → dropped unsent. */
    val queuedAt: Long = 0,
)

@Serializable
private data class QueueFile(
    val nextId: Long = 1,
    val items: List<QueuedMessage> = emptyList(),
    /** Per package: thread keys the owner muted on the brain. Never queued again. */
    val muted: Map<String, List<String>> = emptyMap(),
)

/** Messages from one app, ready for one `POST /api/messages/ingest`. */
data class CaptureBatch(val appPackage: String, val ids: List<Long>, val messages: List<IngestMessage>) {
    fun request(label: String) = IngestMessagesRequest(IngestChannel(appPackage, label.take(100)), messages)
}

/**
 * The on-disk queue of captured messages waiting to be posted (docs/CHANNELS.md §5.1). Holds only
 * what the listener read from turned-on apps; [wipe] removes an app's messages when the owner turns
 * it off. Bounded: past [maxItems] the oldest messages are dropped. Thread-safe.
 *
 * Nothing here sends a message to anyone: batches only go to the brain's ingest route.
 */
class CaptureQueue(
    private val file: File,
    private val maxItems: Int = 2000,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val lock = Any()
    private var state: QueueFile = load()

    /** Fingerprints of recently queued messages: `MessagingStyle` re-posts the conversation's history. */
    private val recent = object : LinkedHashMap<String, Unit>(256, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Unit>?) = size > RECENT_MAX
    }

    val size: Int get() = synchronized(lock) { state.items.size }

    /** Queues [messages] from [appPackage], minus muted threads and ones queued recently. Returns how many were added. */
    fun add(appPackage: String, messages: List<IngestMessage>): Int = synchronized(lock) {
        val muted = state.muted[appPackage].orEmpty().toHashSet()
        var nextId = state.nextId
        val added = ArrayList<QueuedMessage>()
        for (m in messages) {
            if (m.threadKey in muted) continue
            val fp = fingerprint(appPackage, m)
            if (recent.containsKey(fp)) continue
            recent[fp] = Unit
            added += QueuedMessage(nextId++, appPackage, m, queuedAt = now())
        }
        if (added.isEmpty()) return 0
        state = state.copy(nextId = nextId, items = (state.items + added).takeLast(maxItems))
        save()
        added.size
    }

    /**
     * The oldest queued app's messages, oldest first, at most [maxMessages] and about [maxBytes] of
     * JSON (the brain takes 50 messages and 64 KB per call). Null when the queue is empty.
     */
    fun nextBatch(maxMessages: Int = MAX_BATCH_MESSAGES, maxBytes: Int = MAX_BATCH_BYTES): CaptureBatch? = synchronized(lock) {
        dropExpired()
        val first = state.items.firstOrNull() ?: return null
        val ids = ArrayList<Long>()
        val messages = ArrayList<IngestMessage>()
        var bytes = REQUEST_OVERHEAD
        for (item in state.items) {
            if (item.appPackage != first.appPackage) continue
            val size = SideKiqqJson.encodeToString(IngestMessage.serializer(), item.message).toByteArray(Charsets.UTF_8).size + 1
            if (messages.isNotEmpty() && (messages.size >= maxMessages || bytes + size > maxBytes)) break
            ids += item.id
            messages += item.message
            bytes += size
        }
        CaptureBatch(first.appPackage, ids, messages)
    }

    /** The brain stored [batch]; forget it, and stop queuing the threads it says are muted. */
    fun complete(batch: CaptureBatch, mutedThreads: List<String>) = synchronized(lock) {
        val done = batch.ids.toHashSet()
        var items = state.items.filter { it.id !in done }
        var muted = state.muted
        if (mutedThreads.isNotEmpty()) {
            val keys = (muted[batch.appPackage].orEmpty() + mutedThreads).distinct().takeLast(MAX_MUTED)
            muted = muted + (batch.appPackage to keys)
            val set = keys.toHashSet()
            items = items.filter { !(it.appPackage == batch.appPackage && it.message.threadKey in set) }
        }
        state = state.copy(items = items, muted = muted)
        save()
    }

    /** The brain refused [batch] for good (bad request): drop it so it can't block the queue. */
    fun drop(batch: CaptureBatch) = synchronized(lock) {
        val gone = batch.ids.toHashSet()
        state = state.copy(items = state.items.filter { it.id !in gone })
        save()
    }

    /** Deletes everything queued from [appPackage] (the app was turned off here or on the brain). */
    fun wipe(appPackage: String) = synchronized(lock) {
        state = state.copy(items = state.items.filter { it.appPackage != appPackage }, muted = state.muted - appPackage)
        recent.keys.removeAll { it.startsWith("$appPackage\n") }
        save()
    }

    /** Deletes the whole queue (unpaired, or capture switched off). */
    fun clear() = synchronized(lock) {
        state = QueueFile(nextId = state.nextId)
        recent.clear()
        save()
    }

    /** Messages that couldn't be posted for a week (unpaired, token revoked, offline) are deleted. */
    private fun dropExpired() {
        val cutoff = now() - MAX_AGE_MS
        if (state.items.none { it.queuedAt < cutoff }) return
        state = state.copy(items = state.items.filter { it.queuedAt >= cutoff })
        save()
    }

    private fun fingerprint(appPackage: String, m: IngestMessage) =
        "$appPackage\n${m.threadKey}\n${m.direction}\n${m.from.handle}\n${m.at}\n${m.text.hashCode()}\n${m.text.length}"

    private fun load(): QueueFile = try {
        if (file.exists()) json.decodeFromString(QueueFile.serializer(), file.readText()) else QueueFile()
    } catch (_: Exception) {
        // A corrupt queue is dropped rather than crashing the listener; the messages are lost.
        QueueFile()
    }

    private fun save() {
        try {
            file.parentFile?.mkdirs()
            val tmp = File(file.path + ".tmp")
            tmp.writeText(json.encodeToString(QueueFile.serializer(), state))
            if (!tmp.renameTo(file)) {
                file.delete()
                tmp.renameTo(file)
            }
        } catch (_: Exception) {
            // Best effort: the in-memory queue still posts; a crash before then loses it.
        }
    }

    companion object {
        const val MAX_BATCH_MESSAGES = 50
        const val MAX_AGE_MS = 7 * 24 * 60 * 60_000L
        /** Under the brain's 64 KB (65,536 bytes), with room for the channel object. */
        const val MAX_BATCH_BYTES = 60_000
        private const val REQUEST_OVERHEAD = 400
        private const val MAX_MUTED = 500
        private const val RECENT_MAX = 2000
        private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    }
}
