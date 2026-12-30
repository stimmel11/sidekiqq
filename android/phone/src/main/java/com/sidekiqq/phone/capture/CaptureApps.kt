package com.sidekiqq.phone.capture

/**
 * The apps whose notifications SideKiqq may read (docs/CHANNELS.md §5.1). Each one is off until the
 * owner turns it on in the "Messages" card. Notifications from any other package are ignored before
 * anything in them is read.
 *
 * Every package here must also be in the brain's server-side allowlist
 * (`brain/src/lib/channels/apps.ts`, `ANDROID_APPS`); a brain test checks that. This list is the
 * SMS and Messenger slice only: Facebook app activity, personal WhatsApp and voicemail apps come later.
 * [CaptureApp.kind] mirrors the brain's channel kind for the package: one brain channel per (phone, kind).
 */
data class CaptureApp(val appPackage: String, val label: String, val kind: String)

object CaptureApps {
    const val GOOGLE_MESSAGES = "com.google.android.apps.messaging"
    const val SAMSUNG_MESSAGES = "com.samsung.android.messaging"
    const val MESSENGER = "com.facebook.orca"

    val ALL: List<CaptureApp> = listOf(
        CaptureApp(GOOGLE_MESSAGES, "Google Messages", "sms"),
        CaptureApp(SAMSUNG_MESSAGES, "Samsung Messages", "sms"),
        CaptureApp(MESSENGER, "Messenger", "messenger"),
    )

    private val byPackage = ALL.associateBy { it.appPackage }

    fun find(appPackage: String): CaptureApp? = byPackage[appPackage]

    fun isKnown(appPackage: String): Boolean = appPackage in byPackage

    /** Every package that reports into the same brain channel as [appPackage] (e.g. both SMS apps). */
    fun sameChannel(appPackage: String): List<String> {
        val kind = find(appPackage)?.kind ?: return emptyList()
        return ALL.filter { it.kind == kind }.map { it.appPackage }
    }
}
