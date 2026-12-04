package com.mtltrader.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.app.PendingIntent
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Freezes MetaTrader 5 on this phone while the daily stop is active — soft or
 * hard. Hard differs only in that the journal offers no override.
 *
 * The service never reads screen content: it only looks at which package is in
 * front and, if it is MT5, covers it with an overlay that offers a way back to
 * the journal. Whether the day is over is still decided by the server; this
 * service only carries out the answer written by the app.
 */
class Mt5FreezeService : AccessibilityService() {

    private var overlay: View? = null
    private lateinit var windowManager: WindowManager

    /**
     * The package in the last window event, which is the only thing this service
     * looks at. Kept so a lock that engages while MT5 is already open can be
     * covered at once instead of waiting for a window it will never get.
     */
    private var lastForeground: String? = null

    /**
     * Watches the lock the app writes, so a change made with no journal in front
     * still reaches this service.
     *
     * The lock used to arrive as a method call on the app's activity channel,
     * which only exists while the journal is running. A data-only push is handled
     * in a background isolate, where that channel has no ladder to reach this
     * service at all; it writes the preference instead, and this listener is what
     * turns that write into a cover. Posted to the main thread because the
     * listener fires on whichever thread made the write and adding a window must
     * not happen there.
     */
    private val lockListener =
        SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
            if (key == null || key.startsWith("$LOCK_PREFIX")) {
                Handler(Looper.getMainLooper()).post { refresh() }
            }
        }

    override fun onServiceConnected() {
        super.onServiceConnected()
        windowManager = getSystemService(WINDOW_SERVICE) as WindowManager
        instance = this
        lockPrefs().registerOnSharedPreferenceChangeListener(lockListener)
        serviceInfo = serviceInfo?.apply {
            eventTypes = AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or
                AccessibilityEvent.TYPE_WINDOWS_CHANGED
            feedbackType = AccessibilityServiceInfo.FEEDBACK_GENERIC
            notificationTimeout = 50
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val pkg = event?.packageName?.toString() ?: return
        val className = event.className?.toString() ?: ""
        // The overlay itself is owned by this package, so a plain package match
        // would hide the cover the instant it was added. Whether the journal is
        // really in front comes from its activity lifecycle, not from here.
        if (pkg == packageName) {
            if (journalVisible) hideOverlay()
            return
        }
        if (pkg == MT5_PACKAGE) {
            // Any event from MetaTrader means MetaTrader is what the trader is
            // looking at, and it is the only package with a verdict to carry
            // out. `TYPE_WINDOW_STATE_CHANGED` is not delivered to this service
            // on Android 17 — only `TYPE_WINDOWS_CHANGED` — so the event type
            // cannot be the test here.
            lastForeground = pkg
            if (shouldFreeze()) showOverlay() else hideOverlay()
            return
        }
        // Another app's window: only an activity window means it took the
        // foreground. A keyboard or the shade opening over MetaTrader is a
        // window change too, and must not count as leaving it.
        if (className.contains("Activity")) lastForeground = pkg
        hideOverlay()
    }

    override fun onInterrupt() {
        hideOverlay()
    }

    override fun onDestroy() {
        hideOverlay()
        lockPrefs().unregisterOnSharedPreferenceChangeListener(lockListener)
        if (instance === this) instance = null
        super.onDestroy()
    }

    /**
     * Called by the app on every day-state read: the lock went on, or went off.
     *
     * Lifting the cover has to be immediate. Putting it up has to be too, and
     * that was the half missing: the cover was only ever added from a window
     * event, so a stop that engaged while the trader sat in MT5 produced no
     * event and no cover until the next tab or app switch. The trade was already
     * journaled, the server already said the day was over, and MT5 still looked
     * live — which reads as a freezer that is broken, not one that is late.
     *
     * `lastForeground` is a package name from an event the service already
     * received; no screen content is read, which is what the Play declaration
     * promises. A refusal to add the window retries on the next call, and these
     * calls arrive with every day-state read.
     */
    fun refresh() {
        // The journal is where the stop is lifted, so it is never covered, even
        // if MetaTrader was the last app in front.
        if (journalVisible || !shouldFreeze()) {
            hideOverlay()
            return
        }
        if (lastForeground == MT5_PACKAGE) showOverlay()
    }

    /**
     * The store the Flutter app writes.
     *
     * `shared_preferences` keeps a boolean as a Boolean and a number as an
     * Integer or a Long depending on its size, so the values are read through
     * `all` and matched by type: a blind `getLong` threw on the 0 that means
     * "off" and would have left the last lock in place.
     */
    private fun lockPrefs(): SharedPreferences =
        getSharedPreferences(PREFS, MODE_PRIVATE)

    /**
     * Whether MT5 is covered right now.
     *
     * The cover is anchored to uptime, not to the wall clock. A trader who is
     * tilted enough to bypass their own loss limit can open Android Settings,
     * turn off automatic time and move the date forward a day — comparing `until`
     * against `currentTimeMillis()` lifted the cover instantly. The anchor is
     * taken when the lock first arrives and counts down on `elapsedRealtime()`,
     * which no user-facing setting can move.
     *
     * A reboot resets that clock, so an anchor from before a restart cannot be
     * trusted: uptime is then lower than the anchor's own timestamp, and the
     * remaining time is recomputed from the wall clock once. Reboot *and* a clock
     * change together can therefore still shorten a cover, which is the limit of
     * what a client-side guard can promise.
     */
    private fun shouldFreeze(): Boolean {
        val prefs = lockPrefs()
        val values = prefs.all
        if (values[KEY_ACTIVE] as? Boolean != true) {
            clearAnchor(prefs)
            return false
        }

        val until = number(values, KEY_UNTIL)
        // An open-ended value is treated as active; the app rewrites it on the
        // next day-state read anyway, and a reset must never leave MT5 frozen.
        if (until <= 0L) return true

        val nowWall = System.currentTimeMillis()
        val nowElapsed = SystemClock.elapsedRealtime()
        val anchorUntil = number(values, KEY_ANCHOR_UNTIL)
        val anchorAt = number(values, KEY_ANCHOR_AT)
        val deadline = number(values, KEY_ANCHOR_DEADLINE)

        // The same lock, and uptime has not restarted since the anchor was taken.
        if (anchorUntil == until && deadline > 0L && nowElapsed >= anchorAt) {
            return nowElapsed < deadline
        }

        val remaining = until - nowWall
        if (remaining <= 0L) {
            clearAnchor(prefs)
            return false
        }
        prefs.edit()
            .putLong(KEY_ANCHOR_UNTIL, until)
            .putLong(KEY_ANCHOR_AT, nowElapsed)
            .putLong(KEY_ANCHOR_DEADLINE, nowElapsed + remaining)
            .apply()
        return true
    }

    /** `shared_preferences` stores a number as Int or Long depending on size. */
    private fun number(values: Map<String, *>, key: String): Long = when (val raw = values[key]) {
        is Long -> raw
        is Int -> raw.toLong()
        is String -> raw.toLongOrNull() ?: 0L
        else -> 0L
    }

    private fun clearAnchor(prefs: SharedPreferences) {
        if (!prefs.contains(KEY_ANCHOR_DEADLINE)) return
        prefs.edit()
            .remove(KEY_ANCHOR_UNTIL)
            .remove(KEY_ANCHOR_AT)
            .remove(KEY_ANCHOR_DEADLINE)
            .apply()
    }

    private fun message(): String = lockPrefs().all[KEY_MESSAGE] as? String ?: ""

    private fun showOverlay() {
        if (overlay != null) return
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#F20B0B0B"))
            isClickable = true
            isFocusable = true
            setPadding(dp(28), dp(28), dp(28), dp(28))
        }
        val icon = TextView(this).apply {
            text = "\uD83D\uDD12"
            textSize = 34f
            gravity = Gravity.CENTER
        }
        val title = TextView(this).apply {
            text = "MT5 is covered"
            textSize = 24f
            setTextColor(Color.parseColor("#E8C36A"))
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPadding(0, dp(12), 0, 0)
        }
        val body = TextView(this).apply {
            text = message().ifBlank { "Your daily loss limit is reached." } +
                "\n\nMetaTrader 5 stays covered until you lift the stop in MTL Ledger."
            textSize = 15f
            setTextColor(Color.parseColor("#C9C9C9"))
            gravity = Gravity.CENTER
            setPadding(0, dp(12), 0, 0)
            setLineSpacing(0f, 1.25f)
        }
        val unlock = Button(this).apply {
            text = "Open MTL Ledger to lift the stop"
            setOnClickListener { openJournal() }
        }
        root.addView(icon)
        root.addView(title)
        root.addView(body)
        root.addView(
            unlock,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(52)
            ).apply { topMargin = dp(24) }
        )

        // An accessibility overlay is display-only on Android and cannot take
        // the tap on the button. The app overlay type is interactive, which is
        // why the app also asks for "Display over other apps".
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            type,
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.CENTER
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        try {
            windowManager.addView(root, params)
            overlay = root
            android.util.Log.d("Mt5Freeze", "cover shown")
        } catch (error: Exception) {
            // The window can be refused while the service is shutting down or
            // before "Display over other apps" is granted; the next window
            // event tries again.
            android.util.Log.w("Mt5Freeze", "could not add the MT5 cover", error)
        }
    }

    private fun hideOverlay() {
        overlay?.let {
            try {
                windowManager.removeView(it)
            } catch (_: Exception) {
                // Already detached.
            }
        }
        overlay = null
    }

    private fun openJournal() {
        android.util.Log.d("Mt5Freeze", "unfreeze button tapped")
        val intent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
            )
            putExtra("mt5_freezer", true)
        } ?: return
        // A direct startActivity from a service is refused as a background
        // launch on recent Android. A PendingIntent carries the app's identity
        // and is the supported way to bring the journal forward from here.
        try {
            val pending = PendingIntent.getActivity(
                this,
                0,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            pending.send()
        } catch (error: Exception) {
            android.util.Log.w("Mt5Freeze", "pending launch failed", error)
            try {
                startActivity(intent)
            } catch (_: Exception) {
                // The cover stays; the trader can also open the journal from
                // the launcher, and the cover lifts when it is in front.
            }
        }
        // Not hidden here: the MainActivity window event hides it once the
        // journal is actually in front, so a failed launch cannot open MT5.
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        const val MT5_PACKAGE = "net.metaquotes.metatrader5"

        /**
         * Whether the journal's activity is in front, reported by `MainActivity`.
         *
         * The service cannot tell on its own: `TYPE_WINDOW_STATE_CHANGED` never
         * reaches it on Android 17, and the journal's own windows are Flutter
         * views with no activity name in the event.
         */
        @Volatile
        var journalVisible = false

        /** `shared_preferences` on Android; its keys carry a `flutter.` prefix. */
        const val PREFS = "FlutterSharedPreferences"
        private const val LOCK_PREFIX = "flutter.mt5.freeze"
        const val KEY_ACTIVE = "${LOCK_PREFIX}.active"
        const val KEY_UNTIL = "${LOCK_PREFIX}.until"
        const val KEY_MESSAGE = "${LOCK_PREFIX}.message"

        // Written by this service, not by the app: the uptime anchor that makes
        // the cover survive a wall-clock change (S-7).
        const val KEY_ANCHOR_UNTIL = "${LOCK_PREFIX}.anchorUntil"
        const val KEY_ANCHOR_AT = "${LOCK_PREFIX}.anchorAt"
        const val KEY_ANCHOR_DEADLINE = "${LOCK_PREFIX}.anchorDeadline"

        @Volatile
        var instance: Mt5FreezeService? = null
            private set
    }
}
