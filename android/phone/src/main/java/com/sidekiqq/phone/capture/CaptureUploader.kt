package com.sidekiqq.phone.capture

import com.sidekiqq.shared.SideKiqqApiException
import com.sidekiqq.shared.model.IngestMessagesRequest
import com.sidekiqq.shared.model.IngestMessagesResponse
import kotlinx.coroutines.CancellationException

/** What one [CaptureUploader.flush] ended with. */
sealed interface FlushOutcome {
    /** The queue is empty. */
    data object Done : FlushOutcome

    /** A temporary failure (network, 429, 5xx): try again after [delayMs]. */
    data class RetryAfter(val delayMs: Long) : FlushOutcome

    /** Not paired, or the brain refused the device token: stop until the phone is paired again. */
    data object NotAuthorized : FlushOutcome
}

/**
 * Posts the [CaptureQueue] to `POST /api/messages/ingest` in batches (docs/CHANNELS.md §5.1).
 * The reply can only remove things from the queue (stored, muted, channel off); nothing in it
 * makes the phone act or send.
 *
 * @param post the ingest call for the current pairing, or null when the phone isn't paired.
 * @param labelFor the channel label the owner sees for an app, e.g. "Pixel 9 — Google Messages".
 */
class CaptureUploader(
    private val queue: CaptureQueue,
    private val labelFor: (appPackage: String) -> String,
    private val post: () -> (suspend (IngestMessagesRequest) -> IngestMessagesResponse)?,
    /** Whether the owner still has this app turned on; checked right before each post. */
    private val isEnabled: (appPackage: String) -> Boolean = { true },
    /** The brain says this app's channel is turned off: stop reading it on the phone too. */
    private val onChannelOff: (appPackage: String) -> Unit = {},
) {
    private var failures = 0

    suspend fun flush(maxBatches: Int = 20): FlushOutcome {
        val send = post() ?: return FlushOutcome.NotAuthorized
        repeat(maxBatches) {
            val batch = queue.nextBatch() ?: run { failures = 0; return FlushOutcome.Done }
            if (!isEnabled(batch.appPackage)) {
                // Turned off since it was queued: never post it.
                queue.wipe(batch.appPackage)
                return@repeat
            }
            try {
                val res = send(batch.request(labelFor(batch.appPackage)))
                queue.complete(batch, res.mutedThreads)
                failures = 0
            } catch (e: CancellationException) {
                throw e
            } catch (e: SideKiqqApiException) {
                when {
                    e.status == 401 || e.status == 403 -> return FlushOutcome.NotAuthorized
                    // The owner turned this channel off on the brain: wipe what's queued for it.
                    e.status == 409 && e.responseBody.contains("channel_off") -> {
                        queue.wipe(batch.appPackage)
                        onChannelOff(batch.appPackage)
                    }
                    // The brain's per-tenant ingest lock: a short wait, not a failure.
                    e.status == 429 -> return FlushOutcome.RetryAfter(BUSY_DELAY_MS)
                    // Unknown app, bad shape or too large: retrying would block the queue forever.
                    e.status == 400 || e.status == 413 -> queue.drop(batch)
                    else -> return retry()
                }
            } catch (e: Exception) {
                return retry()
            }
        }
        // More left: come back soon rather than holding the listener thread.
        return if (queue.size == 0) FlushOutcome.Done else FlushOutcome.RetryAfter(MORE_LEFT_DELAY_MS)
    }

    private fun retry(): FlushOutcome {
        failures++
        return FlushOutcome.RetryAfter(backoffMs(failures))
    }

    companion object {
        const val MORE_LEFT_DELAY_MS = 1_000L
        const val BUSY_DELAY_MS = 5_000L
        private const val BASE_MS = 30_000L
        private const val MAX_MS = 30 * 60_000L

        /** 30 s, 1 min, 2 min, … capped at 30 min. */
        fun backoffMs(failures: Int): Long {
            val n = (failures - 1).coerceIn(0, 10)
            return (BASE_MS shl n).coerceAtMost(MAX_MS)
        }
    }
}
