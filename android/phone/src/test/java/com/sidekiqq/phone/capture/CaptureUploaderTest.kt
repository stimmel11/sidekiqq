package com.sidekiqq.phone.capture

import com.sidekiqq.shared.SideKiqqApiException
import com.sidekiqq.shared.model.IngestHandleKind
import com.sidekiqq.shared.model.IngestMessage
import com.sidekiqq.shared.model.IngestMessagesRequest
import com.sidekiqq.shared.model.IngestMessagesResponse
import com.sidekiqq.shared.model.IngestSender
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import java.nio.file.Files

class CaptureUploaderTest {
    private val queue = CaptureQueue(File(Files.createTempDirectory("up").toFile(), "queue.json"))

    private fun msg(thread: String, text: String) =
        IngestMessage(threadKey = thread, from = IngestSender("Dana", IngestHandleKind.NAME), at = "2026-12-29T10:00:00Z", text = text, textComplete = true)

    private fun uploader(post: suspend (IngestMessagesRequest) -> IngestMessagesResponse) =
        CaptureUploader(queue, labelFor = { "Phone — $it" }, post = { post })

    @Test fun postsEachAppSeparatelyWithItsLabel() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        queue.add(CaptureApps.MESSENGER, listOf(msg("b", "2")))
        val seen = mutableListOf<IngestMessagesRequest>()
        val out = uploader { seen += it; IngestMessagesResponse(accepted = it.messages.size) }.flush()
        assertEquals(FlushOutcome.Done, out)
        assertEquals(listOf(CaptureApps.GOOGLE_MESSAGES, CaptureApps.MESSENGER), seen.map { it.channel.appPackage })
        assertEquals("Phone — com.facebook.orca", seen[1].channel.label)
        assertEquals(0, queue.size)
    }

    @Test fun notPairedLeavesTheQueue() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        val out = CaptureUploader(queue, { it }, post = { null }).flush()
        assertEquals(FlushOutcome.NotAuthorized, out)
        assertEquals(1, queue.size)
    }

    @Test fun unauthorizedStopsAndKeepsMessages() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        assertEquals(FlushOutcome.NotAuthorized, uploader { throw SideKiqqApiException(401, "{}") }.flush())
        assertEquals(1, queue.size)
    }

    @Test fun turnedOffAppIsNeverPosted() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        queue.add(CaptureApps.MESSENGER, listOf(msg("b", "2")))
        val seen = mutableListOf<String>()
        val up = CaptureUploader(queue, { it }, post = { { req: IngestMessagesRequest -> seen += req.channel.appPackage; IngestMessagesResponse(accepted = 1) } },
            isEnabled = { it == CaptureApps.MESSENGER })
        assertEquals(FlushOutcome.Done, up.flush())
        assertEquals(listOf(CaptureApps.MESSENGER), seen)
        assertEquals(0, queue.size)
    }

    @Test fun channelOffWipesThatApp() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        queue.add(CaptureApps.MESSENGER, listOf(msg("b", "2")))
        val seen = mutableListOf<String>()
        val off = mutableListOf<String>()
        val post: suspend (IngestMessagesRequest) -> IngestMessagesResponse = {
            seen += it.channel.appPackage
            if (it.channel.appPackage == CaptureApps.GOOGLE_MESSAGES) {
                throw SideKiqqApiException(409, """{"error":"This channel is turned off","code":"channel_off"}""")
            }
            IngestMessagesResponse(accepted = 1)
        }
        val out = CaptureUploader(queue, { it }, post = { post }, onChannelOff = { off += it }).flush()
        assertEquals(FlushOutcome.Done, out)
        assertEquals(listOf(CaptureApps.GOOGLE_MESSAGES, CaptureApps.MESSENGER), seen)
        assertEquals(listOf(CaptureApps.GOOGLE_MESSAGES), off)
        assertEquals(listOf(CaptureApps.GOOGLE_MESSAGES, CaptureApps.SAMSUNG_MESSAGES), CaptureApps.sameChannel(CaptureApps.GOOGLE_MESSAGES))
        assertEquals(0, queue.size)
    }

    @Test fun badRequestDropsTheBatchOnly() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        queue.add(CaptureApps.MESSENGER, listOf(msg("b", "2")))
        var calls = 0
        val out = uploader {
            calls++
            if (calls == 1) throw SideKiqqApiException(400, """{"code":"unknown_app"}""")
            IngestMessagesResponse(accepted = 1)
        }.flush()
        assertEquals(FlushOutcome.Done, out)
        assertEquals(2, calls)
    }

    @Test fun busyAndNetworkErrorsBackOffAndKeepTheBatch() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        val busy = uploader { throw SideKiqqApiException(429, """{"code":"busy"}""") }
        assertEquals(FlushOutcome.RetryAfter(CaptureUploader.BUSY_DELAY_MS), busy.flush())
        assertEquals(FlushOutcome.RetryAfter(CaptureUploader.BUSY_DELAY_MS), busy.flush())
        val down = uploader { throw SideKiqqApiException(503, "{}") }
        assertEquals(FlushOutcome.RetryAfter(30_000), down.flush())
        assertEquals(FlushOutcome.RetryAfter(60_000), down.flush())
        val offline = uploader { throw java.io.IOException("offline") }
        assertEquals(FlushOutcome.RetryAfter(30_000), offline.flush())
        assertEquals(1, queue.size)
        // An unrelated 409 is temporary too, not a wipe.
        assertEquals(FlushOutcome.RetryAfter(30_000), uploader { throw SideKiqqApiException(409, "{}") }.flush())
        assertEquals(1, queue.size)
    }

    @Test fun mutedThreadsFromTheReplyStopFurtherQueuing() = runTest {
        queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "1")))
        uploader { IngestMessagesResponse(accepted = 1, mutedThreads = listOf("a")) }.flush()
        assertEquals(0, queue.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("a", "2"))))
    }

    @Test fun backoffDoublesAndCaps() {
        assertEquals(30_000L, CaptureUploader.backoffMs(1))
        assertEquals(60_000L, CaptureUploader.backoffMs(2))
        assertEquals(120_000L, CaptureUploader.backoffMs(3))
        assertEquals(30 * 60_000L, CaptureUploader.backoffMs(50))
        assertEquals(30_000L, CaptureUploader.backoffMs(0))
    }
}
