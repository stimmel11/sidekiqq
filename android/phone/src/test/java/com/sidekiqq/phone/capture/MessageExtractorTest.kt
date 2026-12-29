package com.sidekiqq.phone.capture

import com.sidekiqq.shared.model.AttachmentKind
import com.sidekiqq.shared.model.IngestHandleKind
import com.sidekiqq.shared.model.MessageDirection
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageExtractorTest {
    private val own = "com.sidekiqq.app"

    private fun snap(
        pkg: String = CaptureApps.GOOGLE_MESSAGES,
        conversationId: String? = "conv-42",
        messages: List<SnapshotMessage> = listOf(SnapshotMessage("Can you send the quote by Friday?", 1_767_000_000_000, "Dana Ruiz", "tel:+1%20303-555-0100", false)),
        title: String? = "Dana Ruiz",
        text: String? = "Can you send the quote by Friday?",
        ongoing: Boolean = false,
        groupSummary: Boolean = false,
        conversationTitle: String? = null,
        isGroup: Boolean = false,
        category: String? = "msg",
    ) = NotificationSnapshot(pkg, 1_767_000_100_000, ongoing, groupSummary, conversationId, title, text, conversationTitle, isGroup, messages, category)

    @Test fun messagingStyleEntryBecomesAnIngestMessage() {
        val out = MessageExtractor.extract(snap(), own)
        assertEquals(1, out.size)
        val m = out[0]
        assertEquals("com.google.android.apps.messaging:conv-42", m.threadKey)
        assertEquals("Dana Ruiz", m.threadTitle)
        assertEquals(MessageDirection.IN, m.direction)
        assertEquals(IngestHandleKind.PHONE, m.from.handleKind)
        assertEquals("+13035550100", m.from.handle)
        assertEquals("Dana Ruiz", m.from.name)
        assertEquals("2025-12-29T09:20:00Z", m.at)
        assertTrue(m.textComplete)
        assertFalse(m.isGroup)
    }

    @Test fun ownMessagesAreOutFromMe() {
        val out = MessageExtractor.extract(snap(messages = listOf(SnapshotMessage("Will do", 1_767_000_000_000, "Stimmel", null, true))), own)
        assertEquals(MessageDirection.OUT, out.single().direction)
        assertEquals(MessageExtractor.OWNER_HANDLE, out.single().from.handle)
    }

    @Test fun skipsUnknownAppsOwnAppOngoingAndSummaries() {
        assertTrue(MessageExtractor.extract(snap(pkg = "com.example.chat"), own).isEmpty())
        assertTrue(MessageExtractor.extract(snap(pkg = "com.facebook.katana"), own).isEmpty())
        assertTrue(MessageExtractor.extract(snap(pkg = own), own).isEmpty())
        assertTrue(MessageExtractor.extract(snap(ongoing = true), own).isEmpty())
        assertTrue(MessageExtractor.extract(snap(groupSummary = true), own).isEmpty())
    }

    @Test fun neverUsesTheTitleAsTheThreadKey() {
        assertTrue(MessageExtractor.extract(snap(conversationId = null), own).isEmpty())
        assertTrue(MessageExtractor.extract(snap(conversationId = "  "), own).isEmpty())
    }

    @Test fun longConversationIdsAreHashedUnderTheLimit() {
        val key = MessageExtractor.threadKey(CaptureApps.MESSENGER, "x".repeat(400))
        assertTrue(key.length <= 256)
        assertTrue(key.startsWith("com.facebook.orca#"))
        assertEquals(key, MessageExtractor.threadKey(CaptureApps.MESSENGER, "x".repeat(400)))
    }

    @Test fun fallbackWithoutMessagingStyleIsMarkedIncomplete() {
        val m = MessageExtractor.extract(snap(messages = emptyList()), own).single()
        assertFalse(m.textComplete)
        assertEquals("Dana Ruiz", m.from.handle)
        assertEquals(IngestHandleKind.NAME, m.from.handleKind)
        assertEquals("2025-12-29T09:21:40Z", m.at)
    }

    @Test fun fallbackOnlyForMessageNotifications() {
        assertTrue(MessageExtractor.extract(snap(messages = emptyList(), category = "call"), own).isEmpty())
        assertTrue(MessageExtractor.extract(snap(messages = emptyList(), category = null), own).isEmpty())
    }

    @Test fun historyFromBeforeOptInIsNotReported() {
        val optIn = 1_767_000_050_000
        val history = listOf(
            SnapshotMessage("old", 1_767_000_000_000, "Dana", null, false),
            SnapshotMessage("new", 1_767_000_090_000, "Dana", null, false),
        )
        assertEquals(listOf("new"), MessageExtractor.extract(snap(messages = history), own, notBeforeMillis = optIn).map { it.text })
        // Posted before opt-in at all (e.g. a re-post of an old notification): nothing.
        assertTrue(MessageExtractor.extract(snap(messages = history), own, notBeforeMillis = 1_767_000_200_000).isEmpty())
    }

    @Test fun implausibleMessageTimesUseThePostTime() {
        val far = MessageExtractor.extract(snap(messages = listOf(SnapshotMessage("hi", Long.MAX_VALUE, "Dana", null, false))), own).single()
        assertEquals("2025-12-29T09:21:40Z", far.at)
        assertEquals(1_000L, MessageExtractor.messageTime(1_000L, 2_000L))
        assertEquals(2_000L, MessageExtractor.messageTime(2_000L + 10 * 60_000L, 2_000L))
    }

    @Test fun fallbackNeedsTitleAndText() {
        assertTrue(MessageExtractor.extract(snap(messages = emptyList(), title = null), own).isEmpty())
        assertTrue(MessageExtractor.extract(snap(messages = emptyList(), text = " "), own).isEmpty())
    }

    @Test fun oneTimeCodesNeverLeaveThePhone() {
        val codes = listOf(
            "Your verification code is 482913",
            "G-123456 is your Google verification code.",
            "Use 123-456 to sign in",
            "Your OTP: 7781",
            "Bank: your security code is 55 1290 — 991203",
            "Use 4821 to log into Acme",
            "Enter 482913 to sign into your account",
            "Ihr Bestätigungscode lautet 482913",
            "Uw verificatiecode: 4829",
            "Enter 482913 to confirm",
            "Your code: 12 34 56",
            "Your login code is X7K-9PQ",
            "Ваш код: 5821",
        )
        for (c in codes) {
            val out = MessageExtractor.extract(snap(messages = listOf(SnapshotMessage(c, 1L, "Bank", null, false))), own)
            assertTrue("should drop: $c", out.isEmpty())
            assertTrue("fallback should drop: $c", MessageExtractor.extract(snap(messages = emptyList(), text = c), own).isEmpty())
        }
        val kept = listOf("Meet at 1234 Main St at 2pm?", "The invoice is 4500 dollars", "Can you call me back?")
        for (k in kept) assertFalse("should keep: $k", OneTimeCodes.looksLikeCode(k))
    }

    @Test fun longTextIsCutAndMarkedIncomplete() {
        val m = MessageExtractor.extract(snap(messages = listOf(SnapshotMessage("a".repeat(5000), 1L, "Dana", null, false))), own).single()
        assertEquals(MessageExtractor.MAX_TEXT, m.text.length)
        assertFalse(m.textComplete)
    }

    @Test fun cutDoesNotSplitASurrogatePair() {
        val text = "a".repeat(MessageExtractor.MAX_TEXT - 1) + "😀" + "tail"
        val m = MessageExtractor.extract(snap(messages = listOf(SnapshotMessage(text, 1L, "Dana", null, false))), own).single()
        assertEquals(MessageExtractor.MAX_TEXT - 1, m.text.length)
    }

    @Test fun imageOnlyMessageKeepsAnAttachmentNote() {
        val m = MessageExtractor.extract(snap(messages = listOf(SnapshotMessage("", 1L, "Dana", null, false, "image/jpeg"))), own).single()
        assertEquals(AttachmentKind.IMAGE, m.attachments.single().kind)
        assertEquals("", m.text)
    }

    @Test fun emptyMessagesAreSkipped() {
        assertTrue(MessageExtractor.extract(snap(messages = listOf(SnapshotMessage("  ", 1L, "Dana", null, false))), own).isEmpty())
    }

    @Test fun groupConversationUsesItsTitle() {
        val m = MessageExtractor.extract(snap(pkg = CaptureApps.MESSENGER, conversationTitle = "Job site crew", isGroup = true), own).single()
        assertTrue(m.isGroup)
        assertEquals("Job site crew", m.threadTitle)
        assertEquals("com.facebook.orca:conv-42", m.threadKey)
    }

    @Test fun senderNamesAreOneLineAndPhoneShapedNamesBecomePhones() {
        val s = MessageExtractor.sender("Dana\nRuiz\u0000 ", null)
        assertEquals("Dana Ruiz", s.handle)
        assertEquals(IngestHandleKind.NAME, s.handleKind)
        val p = MessageExtractor.sender("(303) 555-0100", null)
        assertEquals(IngestHandleKind.PHONE, p.handleKind)
        assertEquals("3035550100", p.handle)
        assertEquals("unknown", MessageExtractor.sender(null, "content://contacts/1").handle)
    }

    @Test fun zeroTimestampFallsBackToPostTime() {
        val m = MessageExtractor.extract(snap(messages = listOf(SnapshotMessage("hi", 0L, "Dana", null, false))), own).single()
        assertEquals("2025-12-29T09:21:40Z", m.at)
    }
}
