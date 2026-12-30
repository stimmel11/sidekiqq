package com.sidekiqq.phone.capture

import com.sidekiqq.shared.SideKiqqJson
import com.sidekiqq.shared.model.IngestHandleKind
import com.sidekiqq.shared.model.IngestMessage
import com.sidekiqq.shared.model.IngestSender
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class CaptureQueueTest {
    private val dir: File = Files.createTempDirectory("capture").toFile()
    private val file = File(dir, "q/queue.json")

    private fun msg(thread: String = "t1", text: String = "hello", at: String = "2026-12-29T10:00:00Z") =
        IngestMessage(threadKey = thread, from = IngestSender("Dana", IngestHandleKind.NAME), at = at, text = text, textComplete = true)

    @Test fun addsBatchesAndCompletes() {
        val q = CaptureQueue(file)
        assertEquals(2, q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "a"), msg(text = "b"))))
        val b = q.nextBatch()!!
        assertEquals(CaptureApps.GOOGLE_MESSAGES, b.appPackage)
        assertEquals(listOf("a", "b"), b.messages.map { it.text })
        q.complete(b, emptyList())
        assertNull(q.nextBatch())
    }

    @Test fun dropsRepostedHistory() {
        val q = CaptureQueue(file)
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "a")))
        assertEquals(1, q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "a"), msg(text = "b"))))
        assertEquals(2, q.size)
    }

    @Test fun batchesOneAppAtATimeWithinLimits() {
        val q = CaptureQueue(file)
        q.add(CaptureApps.GOOGLE_MESSAGES, (1..60).map { msg(text = "g$it") })
        q.add(CaptureApps.MESSENGER, listOf(msg(text = "m1")))
        val b = q.nextBatch()!!
        assertEquals(50, b.messages.size)
        assertTrue(b.messages.all { it.text.startsWith("g") })
        q.complete(b, emptyList())
        val b2 = q.nextBatch()!!
        assertEquals(CaptureApps.GOOGLE_MESSAGES, b2.appPackage)
        assertEquals(10, b2.messages.size)
        q.complete(b2, emptyList())
        assertEquals(CaptureApps.MESSENGER, q.nextBatch()!!.appPackage)
    }

    @Test fun batchStaysUnderTheBrainsByteLimit() {
        val q = CaptureQueue(file)
        q.add(CaptureApps.GOOGLE_MESSAGES, (1..50).map { msg(text = "é".repeat(3990) + it) })
        val b = q.nextBatch()!!
        val bytes = SideKiqqJson.encodeToString(com.sidekiqq.shared.model.IngestMessagesRequest.serializer(), b.request("Pixel — Google Messages"))
            .toByteArray().size
        assertTrue("batch is $bytes bytes", bytes <= 65_536)
        assertTrue(b.messages.size in 1..49)
    }

    @Test fun mutedThreadsAreRemovedAndNeverQueuedAgain() {
        val q = CaptureQueue(file)
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("t1", "a")))
        val b = q.nextBatch()!!
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("t1", "b"), msg("t2", "c")))
        q.complete(b, listOf("t1"))
        assertEquals(listOf("c"), q.nextBatch()!!.messages.map { it.text })
        assertEquals(0, q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg("t1", "d"))))
        // Muting is per app: the same key from another app still queues.
        assertEquals(1, q.add(CaptureApps.MESSENGER, listOf(msg("t1", "e"))))
    }

    @Test fun wipeRemovesOneAppsMessagesAndMutes() {
        val q = CaptureQueue(file)
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "a")))
        q.add(CaptureApps.MESSENGER, listOf(msg(text = "m")))
        q.complete(q.nextBatch()!!, listOf("t1")) // Google batch stored; its thread t1 muted
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(thread = "t2", text = "x")))
        q.wipe(CaptureApps.GOOGLE_MESSAGES)
        assertEquals(listOf("m"), q.nextBatch()!!.messages.map { it.text })
        assertEquals(1, q.size)
        // After a wipe the app's mutes and recent memory are gone too.
        assertEquals(1, q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "a"))))
    }

    @Test fun survivesARestartAndKeepsIdsUnique() {
        val q = CaptureQueue(file)
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "a")))
        val reopened = CaptureQueue(file)
        assertEquals(1, reopened.size)
        reopened.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "b")))
        val ids = reopened.nextBatch()!!.ids
        assertEquals(2, ids.toSet().size)
    }

    @Test fun corruptFileStartsEmpty() {
        file.parentFile!!.mkdirs()
        file.writeText("{not json")
        val q = CaptureQueue(file)
        assertEquals(0, q.size)
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg()))
        assertEquals(1, CaptureQueue(file).size)
    }

    @Test fun dropsOldestPastTheCap() {
        val q = CaptureQueue(file, maxItems = 3)
        q.add(CaptureApps.GOOGLE_MESSAGES, (1..5).map { msg(text = "m$it") })
        assertEquals(listOf("m3", "m4", "m5"), q.nextBatch()!!.messages.map { it.text })
    }

    @Test fun messagesOlderThanAWeekAreDroppedUnsent() {
        var now = 1_000_000_000_000L
        val q = CaptureQueue(file, now = { now })
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "old")))
        now += CaptureQueue.MAX_AGE_MS - 1
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg(text = "new")))
        now += 2
        assertEquals(listOf("new"), q.nextBatch()!!.messages.map { it.text })
        assertEquals(1, CaptureQueue(file, now = { now }).size)
    }

    @Test fun clearEmptiesEverything() {
        val q = CaptureQueue(file)
        q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg()))
        q.clear()
        assertEquals(0, CaptureQueue(file).size)
        assertEquals(1, q.add(CaptureApps.GOOGLE_MESSAGES, listOf(msg())))
    }
}
