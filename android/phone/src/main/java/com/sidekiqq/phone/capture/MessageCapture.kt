package com.sidekiqq.phone.capture

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import java.io.File

/**
 * Process-wide pieces of message capture: the per-app opt-in and the on-disk queue
 * (docs/CHANNELS.md §5.1, §7). Every app starts off; turning one off wipes what was queued from it.
 */
object MessageCapture {
    private const val PREFS = "sidekiqq_capture"
    private const val KEY_ENABLED = "enabled_packages"
    private const val KEY_OFF_ON_BRAIN = "off_on_brain_packages"
    private fun keyEnabledAt(appPackage: String) = "enabled_at:$appPackage"

    @Volatile private var queue: CaptureQueue? = null

    fun queue(context: Context): CaptureQueue =
        queue ?: synchronized(this) {
            queue ?: CaptureQueue(File(context.applicationContext.noBackupFilesDir, "capture/queue.json")).also { queue = it }
        }

    /** Calls [onChange] whenever an app is turned on or off (here, or because of the brain). Returns the unregister call. */
    fun observe(context: Context, onChange: () -> Unit): () -> Unit {
        val listener = android.content.SharedPreferences.OnSharedPreferenceChangeListener { _, _ -> onChange() }
        val p = prefs(context)
        p.registerOnSharedPreferenceChangeListener(listener)
        return { p.unregisterOnSharedPreferenceChangeListener(listener) }
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Packages the owner turned on, limited to [CaptureApps] (anything else in storage is ignored). */
    fun enabledApps(context: Context): Set<String> =
        prefs(context).getStringSet(KEY_ENABLED, emptySet()).orEmpty().filterTo(HashSet()) { CaptureApps.isKnown(it) }

    fun isEnabled(context: Context, appPackage: String): Boolean =
        CaptureApps.isKnown(appPackage) && appPackage in enabledApps(context)

    /** Messages older than this (epoch ms) are never reported: the owner turned the app on then. */
    fun enabledAt(context: Context, appPackage: String): Long = prefs(context).getLong(keyEnabledAt(appPackage), Long.MAX_VALUE)

    @Synchronized
    fun setEnabled(context: Context, appPackage: String, enabled: Boolean) {
        if (!CaptureApps.isKnown(appPackage)) return
        val next = enabledApps(context).toMutableSet()
        val wasOn = appPackage in next
        if (enabled) next += appPackage else next -= appPackage
        val edit = prefs(context).edit().putStringSet(KEY_ENABLED, next)
            .putStringSet(KEY_OFF_ON_BRAIN, offOnBrain(context) - appPackage)
        if (enabled && !wasOn) edit.putLong(keyEnabledAt(appPackage), System.currentTimeMillis())
        if (!enabled) edit.remove(keyEnabledAt(appPackage))
        edit.apply()
        if (!enabled) queue(context).wipe(appPackage)
    }

    /** Apps switched off here because the owner turned their channel off on the dashboard. */
    fun offOnBrain(context: Context): Set<String> = prefs(context).getStringSet(KEY_OFF_ON_BRAIN, emptySet()).orEmpty().toSet()

    /** The brain answered `channel_off`: stop reading every app of that channel and say why in the card. */
    @Synchronized
    fun turnedOffOnBrain(context: Context, appPackage: String) {
        val pkgs = CaptureApps.sameChannel(appPackage).filter { isEnabled(context, it) }
        for (p in pkgs) setEnabled(context, p, false)
        prefs(context).edit().putStringSet(KEY_OFF_ON_BRAIN, offOnBrain(context) + pkgs).commit()
    }

    /** Unpaired: consent belongs to the old account, so every app goes back to off and the queue is deleted. */
    @Synchronized
    fun reset(context: Context) {
        prefs(context).edit().clear().commit()
        queue(context).clear()
    }

    /** Whether the owner granted SideKiqq notification access in system settings. */
    fun hasNotificationAccess(context: Context): Boolean =
        NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)

    /**
     * System screens where the owner grants (or removes) notification access for SideKiqq: the
     * per-app page first, then the full list for phones that don't have the per-app page.
     */
    fun accessSettingsIntents(context: Context): List<Intent> = listOf(
        Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS).putExtra(
            Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME,
            ComponentName(context, MessageCaptureService::class.java).flattenToString(),
        ),
        Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS),
    )

    /** "Pixel 9 — Google Messages": the channel name the owner sees on the dashboard. */
    fun label(appPackage: String): String {
        val app = CaptureApps.find(appPackage)?.label ?: appPackage
        val model = Build.MODEL?.trim().orEmpty()
        return (if (model.isEmpty()) app else "$model — $app").take(100)
    }
}
