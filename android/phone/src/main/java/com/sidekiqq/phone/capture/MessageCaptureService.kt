package com.sidekiqq.phone.capture

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import com.sidekiqq.phone.sideKiqqApp
import com.sidekiqq.shared.model.IngestMessagesRequest
import com.sidekiqq.shared.model.IngestMessagesResponse
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Reads incoming SMS and Messenger notifications from the apps the owner turned on and posts them to
 * `POST /api/messages/ingest` (docs/CHANNELS.md §5.1). Runs only after the owner grants notification
 * access in system settings, and reads nothing from an app until that app is turned on in SideKiqq.
 *
 * Read-only: this service never touches a notification's actions (no Reply, no mark-as-read, no
 * dismiss) and never sends anything. Keeping Reply actions for approved replies is a later slice
 * (§6) and must go through the approve route's one-time send ticket.
 */
class MessageCaptureService : NotificationListenerService() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    /** Queue writes happen off the main thread, one at a time and in arrival order. */
    @OptIn(ExperimentalCoroutinesApi::class)
    private val queueDispatcher = Dispatchers.IO.limitedParallelism(1)
    private var flushJob: Job? = null
    private val uploader: CaptureUploader by lazy {
        CaptureUploader(
            queue = MessageCapture.queue(this),
            labelFor = MessageCapture::label,
            post = ::ingestCall,
            isEnabled = { MessageCapture.isEnabled(this, it) },
            onChannelOff = { MessageCapture.turnedOffOnBrain(this, it) },
        )
    }

    /** The ingest call for the current pairing, or null when the phone isn't paired. */
    private fun ingestCall(): (suspend (IngestMessagesRequest) -> IngestMessagesResponse)? {
        val app = sideKiqqApp
        if (app.tokenStore.token() == null) return null
        val client = app.client() ?: return null
        return { req -> client.ingestMessages(req) }
    }

    override fun onListenerConnected() {
        scheduleFlush(0)
    }

    override fun onListenerDisconnected() {
        synchronized(this) { flushJob?.cancel(); flushJob = null }
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        val pkg = sbn.packageName ?: return
        // Not allowlisted or not turned on: ignored before anything in it is read.
        if (!MessageCapture.isEnabled(this, pkg)) return
        if (!sideKiqqApp.tokenStore.isPaired) return
        val snapshot = try {
            snapshotOf(sbn)
        } catch (_: Exception) {
            return // An app's odd notification must never crash the listener.
        }
        scope.launch(queueDispatcher) {
            if (!MessageCapture.isEnabled(this@MessageCaptureService, pkg)) return@launch
            val notBefore = MessageCapture.enabledAt(this@MessageCaptureService, pkg)
            val messages = try {
                MessageExtractor.extract(snapshot, ownPackage = packageName, notBeforeMillis = notBefore)
            } catch (_: Exception) {
                return@launch
            }
            if (messages.isNotEmpty() && MessageCapture.queue(this@MessageCaptureService).add(pkg, messages) > 0) {
                scheduleFlush(BATCH_DELAY_MS)
            }
        }
    }

    /**
     * One flush loop at a time; a running loop picks up whatever was queued since it started. The
     * loop only ends on an empty queue while holding the same lock [scheduleFlush] takes, so a
     * message queued as it finishes always gets a new loop.
     */
    private fun scheduleFlush(initialDelayMs: Long): Unit = synchronized(this) {
        if (flushJob?.isActive == true) return
        flushJob = scope.launch {
            delay(initialDelayMs)
            while (isActive) {
                when (val outcome = uploader.flush()) {
                    FlushOutcome.NotAuthorized -> break
                    FlushOutcome.Done -> {
                        val finished = synchronized(this@MessageCaptureService) {
                            (MessageCapture.queue(this@MessageCaptureService).size == 0).also { if (it) flushJob = null }
                        }
                        if (finished) break
                    }
                    is FlushOutcome.RetryAfter -> delay(outcome.delayMs)
                }
            }
        }
    }

    companion object {
        /** Wait a moment so a burst of notifications goes up as one batch. */
        private const val BATCH_DELAY_MS = 5_000L

        /** Copies only what extraction needs out of the notification. Never reads or keeps its actions. */
        internal fun snapshotOf(sbn: StatusBarNotification): NotificationSnapshot {
            val n = sbn.notification
            val extras = n.extras
            val style = NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(n)
            val user = style?.user
            val messages = style?.messages.orEmpty().map { m ->
                val p = m.person
                val fromUser = p == null ||
                    (user?.key != null && p.key == user.key) ||
                    (user?.key == null && p.key == null && p.uri == null && p.name != null && p.name.toString() == user?.name?.toString())
                SnapshotMessage(
                    text = m.text?.toString().orEmpty(),
                    timeMillis = m.timestamp,
                    senderName = p?.name?.toString(),
                    senderUri = p?.uri,
                    fromUser = fromUser,
                    mimeType = m.dataMimeType,
                )
            }
            return NotificationSnapshot(
                appPackage = sbn.packageName,
                postedAtMillis = sbn.postTime,
                ongoing = (n.flags and Notification.FLAG_ONGOING_EVENT) != 0,
                groupSummary = (n.flags and Notification.FLAG_GROUP_SUMMARY) != 0,
                conversationId = n.shortcutId?.takeIf { it.isNotBlank() } ?: n.locusId?.id?.takeIf { it.isNotBlank() },
                title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString(),
                text = (extras.getCharSequence(Notification.EXTRA_BIG_TEXT) ?: extras.getCharSequence(Notification.EXTRA_TEXT))?.toString(),
                conversationTitle = style?.conversationTitle?.toString(),
                isGroupConversation = style?.isGroupConversation ?: false,
                messages = messages,
                category = n.category,
            )
        }
    }
}
