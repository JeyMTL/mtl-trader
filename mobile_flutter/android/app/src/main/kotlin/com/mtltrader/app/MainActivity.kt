package com.mtltrader.app

import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "mtl/freezer")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    // Only a nudge: the lock itself is written by the app to
                    // `shared_preferences`, which is where the service reads it,
                    // and whose listener already reacts. Keeping the call costs
                    // one round trip and covers a service that was connected
                    // after the write.
                    "sync" -> {
                        Mt5FreezeService.instance?.refresh()
                        result.success(true)
                    }

                    "isEnabled" -> result.success(
                        isServiceEnabled() && Settings.canDrawOverlays(this)
                    )

                    // Which of the two permissions is still missing. The screen
                    // shows this as one line, so the trader knows whether the
                    // cover would actually work before a stop ever fires.
                    "accessStatus" -> result.success(
                        when {
                            !isServiceEnabled() -> "accessibility"
                            !Settings.canDrawOverlays(this) -> "overlay"
                            else -> "granted"
                        }
                    )

                    // Opens the settings screen for the first missing permission.
                    // Called once when the toggle goes on and again when the app
                    // comes back, so the accessibility step hands over to the
                    // overlay step without the trader hunting for it.
                    "openSettings" -> {
                        val step = when {
                            !isServiceEnabled() -> "accessibility"
                            !Settings.canDrawOverlays(this) -> "overlay"
                            else -> "granted"
                        }
                        when (step) {
                            "accessibility" -> startActivity(
                                Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                            )
                            "overlay" -> startActivity(
                                Intent(
                                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                                    Uri.parse("package:$packageName")
                                )
                            )
                            // Nothing left to grant: stay put instead of
                            // reopening a list that already says yes.
                        }
                        result.success(step)
                    }

                    else -> result.notImplemented()
                }
            }
    }

    override fun onResume() {
        super.onResume()
        // The journal is where the stop is lifted, so the cover must never sit
        // over it. The service cannot see this on its own; see `journalVisible`.
        Mt5FreezeService.journalVisible = true
        Mt5FreezeService.instance?.refresh()
    }

    override fun onPause() {
        // Not refreshed here: the trader may be on their way to any app, and the
        // next window event is what decides whether the cover belongs.
        Mt5FreezeService.journalVisible = false
        super.onPause()
    }

    private fun isServiceEnabled(): Boolean {
        val expected = ComponentName(this, Mt5FreezeService::class.java)
        val enabled = Settings.Secure.getString(
            contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        return enabled.split(':').any { ComponentName.unflattenFromString(it) == expected }
    }
}
