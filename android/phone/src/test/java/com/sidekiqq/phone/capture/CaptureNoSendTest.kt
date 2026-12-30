package com.sidekiqq.phone.capture

import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/**
 * The phone's version of the no-send scan (docs/CHANNELS.md §5.1, §6): message capture only reads.
 * It must never fire, keep or touch a notification's actions (Reply, mark as read), dismiss or
 * snooze a notification, or send anything. Approved replies get their own send-ticket handler later.
 */
class CaptureNoSendTest {
    private val forbidden = listOf(
        "PendingIntent", "RemoteInput", ".actions", "Notification.Action", "NotificationCompat.Action",
        "getAction(", "cancelNotification", "cancelAllNotifications", "snoozeNotification",
        "setNotificationsShown", "approveDraft", "SmsManager", "ACTION_SEND", "ACTION_SENDTO",
        "invisibleActions", "getActions(", "contentIntent", "deleteIntent", "fullScreenIntent", ".send(",
        "EXTRA_REMOTE_INPUT", "getActiveNotifications", "WearableExtender",
    )

    private fun sources(): List<File> {
        val roots = listOf(File("src/main/java/com/sidekiqq/phone"), File("phone/src/main/java/com/sidekiqq/phone"))
        val root = roots.firstOrNull { it.isDirectory } ?: run { fail("phone sources not found from ${File(".").absolutePath}"); error("") }
        return File(root, "capture").walk().filter { it.isFile && it.extension == "kt" }.toList() +
            File(root, "ui/MessageCaptureCard.kt")
    }

    @Test fun captureCodeNeverTouchesActionsOrSends() {
        val files = sources()
        assertTrue("expected the capture sources", files.size >= 5)
        for (f in files) {
            val code = f.readLines().filterNot { it.trimStart().startsWith("*") || it.trimStart().startsWith("//") || it.trimStart().startsWith("/**") }
                .joinToString("\n")
            for (word in forbidden) {
                assertTrue("${f.name} must not use $word", !code.contains(word))
            }
        }
    }
}
