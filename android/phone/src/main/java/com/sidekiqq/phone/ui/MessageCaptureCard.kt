package com.sidekiqq.phone.ui

import android.content.ActivityNotFoundException
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.sidekiqq.phone.capture.CaptureApps
import com.sidekiqq.phone.capture.MessageCapture

/**
 * "Messages": opt-in, per app, to let SideKiqq read incoming SMS and Messenger notifications
 * (docs/CHANNELS.md §5.1, §7). Everything starts off. Reading only: SideKiqq never replies from here.
 */
@Composable
fun MessageCaptureCard() {
    val ctx = LocalContext.current
    var access by remember { mutableStateOf(MessageCapture.hasNotificationAccess(ctx)) }
    var enabled by remember { mutableStateOf(MessageCapture.enabledApps(ctx)) }
    var offOnBrain by remember { mutableStateOf(MessageCapture.offOnBrain(ctx)) }
    // The owner grants access in system settings; re-check when they come back.
    // The brain's channel_off switches apps off from the upload thread; reflect it right away.
    DisposableEffect(ctx) {
        val stop = MessageCapture.observe(ctx) {
            enabled = MessageCapture.enabledApps(ctx)
            offOnBrain = MessageCapture.offOnBrain(ctx)
        }
        onDispose { stop() }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        access = MessageCapture.hasNotificationAccess(ctx)
        enabled = MessageCapture.enabledApps(ctx)
        offOnBrain = MessageCapture.offOnBrain(ctx)
    }

    SectionCard(
        title = "Messages",
        subtitle = if (access) {
            "SideKiqq reads new texts from the apps you turn on, so it can track commitments and follow-ups. " +
                "It never replies or marks anything read. Verification codes stay on this phone."
        } else {
            "Let SideKiqq read new texts and Messenger messages from the apps you choose. " +
                "First allow notification access for SideKiqq in Settings."
        },
    ) {
        if (!access) {
            OutlinedButton(onClick = {
                for (intent in MessageCapture.accessSettingsIntents(ctx)) {
                    try {
                        ctx.startActivity(intent)
                        break
                    } catch (_: ActivityNotFoundException) {
                        // Try the next screen.
                    }
                }
            }) { Text("Open notification access") }
        }
        for (app in CaptureApps.ALL) {
            val on = app.appPackage in enabled
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(app.label, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
                Switch(
                    checked = on,
                    enabled = access || on,
                    onCheckedChange = { checked ->
                        MessageCapture.setEnabled(ctx, app.appPackage, checked)
                        enabled = MessageCapture.enabledApps(ctx)
                        offOnBrain = MessageCapture.offOnBrain(ctx)
                    },
                )
            }
        }
        if (offOnBrain.isNotEmpty()) {
            Text(
                "Turned off because this channel was turned off on the dashboard: " +
                    CaptureApps.ALL.filter { it.appPackage in offOnBrain }.joinToString { it.label } + ".",
                style = MaterialTheme.typography.labelSmall,
            )
        }
        if (enabled.isNotEmpty() && !access) {
            Text(
                "Notification access is off, so nothing is being read.",
                style = MaterialTheme.typography.labelSmall,
            )
        }
    }
}
