package com.chronoflow.app

import android.app.AppOpsManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Process
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

class FocusShieldService : Service() {

    private val handler = Handler(Looper.getMainLooper())
    private var blockedKeywords: Set<String> = emptySet()
    private var strictMode: Boolean = false
    private var running: Boolean = false
    private var lastForegroundPkg: String? = null
    private var overlayView: View? = null
    private var currentOverlayPkg: String? = null

    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!running) return
            if (hasUsageAccess(this@FocusShieldService)) {
                val fgPkg = getForegroundPackage()
                if (fgPkg == null || fgPkg == packageName || isProtectedSystemPackage(fgPkg)) {
                    hideOverlay()
                } else if (isBlockedPackage(fgPkg)) {
                    if (Settings.canDrawOverlays(this@FocusShieldService)) {
                        showOverlay(fgPkg)
                    } else {
                        hideOverlay()
                        postBlockedNotification(fgPkg)
                    }
                } else {
                    hideOverlay()
                }
            }
            handler.postDelayed(this, 500L)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val jsonStr = intent?.getStringExtra("blocker_json")
            ?: getSharedPreferences("chronoflow", MODE_PRIVATE).getString("blocker_json", null)
        if (jsonStr != null) {
            try {
                val obj = JSONObject(jsonStr)
                strictMode = obj.optBoolean("strictMode", false)
                val arr = obj.optJSONArray("items")
                val set = mutableSetOf<String>()
                if (arr != null) {
                    for (i in 0 until arr.length()) {
                        val item = arr.optJSONObject(i) ?: continue
                        if (!item.optBoolean("enabled", true)) continue
                        val target = item.optString("target", "").lowercase()
                            .removePrefix("https://")
                            .removePrefix("http://")
                            .removePrefix("www.")
                            .substringBefore("/")
                            .removeSuffix(".com")
                            .removeSuffix(".org")
                            .removeSuffix(".net")
                            .removeSuffix(".exe")
                            .trim()
                        if (target.isNotEmpty()) set.add(target)
                    }
                }
                blockedKeywords = set
            } catch (_: Exception) {
                // Keep existing config if malformed JSON
            }
        }

        startForegroundShieldNotification()
        if (!running) {
            running = true
            handler.post(pollRunnable)
        }
        return START_STICKY
    }

    private fun showOverlay(pkg: String) {
        if (overlayView != null && currentOverlayPkg == pkg) return
        handler.post {
            try {
                if (overlayView != null && currentOverlayPkg == pkg) return@post
                removeOverlayImmediate()

                val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
                val root = LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    gravity = Gravity.CENTER
                    setBackgroundColor(Color.parseColor("#F70b1120"))
                    setPadding(72, 72, 72, 72)
                    isClickable = true
                    isFocusable = true
                }

                root.addView(TextView(this).apply {
                    text = "FOCUS SHIELD ACTIVE"
                    textSize = 13f
                    setTextColor(Color.parseColor("#fda4af"))
                    gravity = Gravity.CENTER
                })

                root.addView(TextView(this).apply {
                    text = "App Blocked"
                    textSize = 36f
                    setTextColor(Color.WHITE)
                    gravity = Gravity.CENTER
                    setPadding(0, 22, 0, 12)
                })

                root.addView(TextView(this).apply {
                    text = if (strictMode) {
                        "$pkg is locked during your Strict Mode focus session. Stay locked in!"
                    } else {
                        "$pkg is on your ChronoFlow blocklist."
                    }
                    textSize = 16f
                    setTextColor(Color.parseColor("#cbd5e1"))
                    gravity = Gravity.CENTER
                    setPadding(0, 0, 0, 56)
                })

                root.addView(Button(this).apply {
                    text = "Return to ChronoFlow Focus"
                    setBackgroundColor(Color.parseColor("#14b8a6"))
                    setTextColor(Color.parseColor("#0b1120"))
                    setPadding(48, 28, 48, 28)
                    setOnClickListener {
                        removeOverlayImmediate()
                        val main = Intent(this@FocusShieldService, MainActivity::class.java).apply {
                            putExtra("view", "focus")
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        }
                        startActivity(main)
                    }
                })

                val overlayType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                } else {
                    @Suppress("DEPRECATION")
                    WindowManager.LayoutParams.TYPE_PHONE
                }

                val params = WindowManager.LayoutParams(
                    WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.MATCH_PARENT,
                    overlayType,
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                    PixelFormat.TRANSLUCENT
                )

                wm.addView(root, params)
                overlayView = root
                currentOverlayPkg = pkg
            } catch (_: Exception) {
                // Fall back to high-priority notification if WindowManager refuses
                postBlockedNotification(pkg)
            }
        }
    }

    private fun hideOverlay() {
        if (overlayView == null) return
        handler.post { removeOverlayImmediate() }
    }

    private fun removeOverlayImmediate() {
        val v = overlayView ?: return
        overlayView = null
        currentOverlayPkg = null
        try {
            val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
            wm.removeView(v)
        } catch (_: Exception) {
            // Already removed
        }
    }

    private fun startForegroundShieldNotification() {
        val channelId = "chronoflow_shield_channel"
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(
            NotificationChannel(channelId, "Focus Shield", NotificationManager.IMPORTANCE_LOW)
        )
        val notif = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentTitle("Focus Shield Active")
            .setContentText("Blocking ${blockedKeywords.size} distracting items")
            .setOngoing(true)
            .build()
        startForeground(3001, notif)
    }

    private fun postBlockedNotification(pkg: String) {
        val channelId = "chronoflow_shield_alert_channel"
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(
            NotificationChannel(channelId, "Focus Shield Alerts", NotificationManager.IMPORTANCE_HIGH)
        )
        val notif = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentTitle("Distraction Blocked")
            .setContentText("Close $pkg and return to ChronoFlow!")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .build()
        nm.notify(3002, notif)
    }

    private fun getForegroundPackage(): String? {
        return try {
            val usm = getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
            val end = System.currentTimeMillis()
            val start = end - 60_000L
            val events = usm.queryEvents(start, end)
            val event = UsageEvents.Event()
            var latestPkg: String? = null
            var latestTime = 0L
            while (events.hasNextEvent()) {
                events.getNextEvent(event)
                val isResumed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    event.eventType == UsageEvents.Event.ACTIVITY_RESUMED
                } else {
                    @Suppress("DEPRECATION")
                    event.eventType == UsageEvents.Event.MOVE_TO_FOREGROUND
                }
                if (isResumed && event.timeStamp >= latestTime && !event.packageName.isNullOrEmpty()) {
                    latestTime = event.timeStamp
                    latestPkg = event.packageName
                }
            }
            if (latestPkg != null) {
                lastForegroundPkg = latestPkg
                return latestPkg
            }
            // Fallback for OEM ROMs where queryEvents may return empty
            val stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, end - 30_000L, end)
            val recent = stats?.maxByOrNull { it.lastTimeUsed }
            if (recent != null && recent.lastTimeUsed > 0L) {
                lastForegroundPkg = recent.packageName
            }
            lastForegroundPkg
        } catch (_: SecurityException) {
            null
        }
    }

    private fun isProtectedSystemPackage(pkg: String): Boolean {
        val lower = pkg.lowercase()
        return lower == "com.android.settings" ||
            lower == "com.android.systemui" ||
            lower == "com.android.dialer" ||
            lower == "com.google.android.dialer" ||
            lower.contains("launcher")
    }

    private fun isBlockedPackage(pkg: String): Boolean {
        val lower = pkg.lowercase()
        val mapped = KNOWN_PACKAGES[lower]
        if (mapped != null && blockedKeywords.contains(mapped)) return true
        if (blockedKeywords.contains(lower)) return true
        return blockedKeywords.any { kw -> kw.length >= 4 && lower.contains(kw) }
    }

    override fun onDestroy() {
        running = false
        handler.removeCallbacks(pollRunnable)
        removeOverlayImmediate()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private val KNOWN_PACKAGES = mapOf(
            "com.google.android.youtube" to "youtube",
            "com.instagram.android" to "instagram",
            "com.zhiliaoapp.musically" to "tiktok",
            "com.ss.android.ugc.trill" to "tiktok",
            "com.twitter.android" to "x",
            "com.reddit.frontpage" to "reddit",
            "com.netflix.mediaclient" to "netflix",
            "com.discord" to "discord",
            "com.valvesoftware.android.steam.community" to "steam",
            "org.telegram.messenger" to "telegram",
            "com.facebook.katana" to "facebook",
            "com.whatsapp" to "whatsapp",
            "com.snapchat.android" to "snapchat",
            "tv.twitch.android.app" to "twitch",
            "com.spotify.music" to "spotify"
        )

        fun hasUsageAccess(ctx: Context): Boolean {
            val appOps = ctx.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                appOps.unsafeCheckOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    ctx.packageName
                )
            } else {
                @Suppress("DEPRECATION")
                appOps.checkOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    ctx.packageName
                )
            }
            return mode == AppOpsManager.MODE_ALLOWED
        }

        fun applyConfig(ctx: Context, blockerJson: String) {
            val enabled = try {
                JSONObject(blockerJson).optBoolean("enabled", false)
            } catch (_: Exception) {
                false
            }
            val intent = Intent(ctx, FocusShieldService::class.java).apply {
                putExtra("blocker_json", blockerJson)
            }
            if (enabled) {
                ContextCompat.startForegroundService(ctx, intent)
                Handler(Looper.getMainLooper()).post {
                    if (!hasUsageAccess(ctx)) {
                        Toast.makeText(ctx, "Grant Usage Access in ChronoFlow to block Android apps.", Toast.LENGTH_LONG).show()
                    } else if (!Settings.canDrawOverlays(ctx)) {
                        Toast.makeText(ctx, "Grant 'Display over other apps' for the full lock screen.", Toast.LENGTH_LONG).show()
                    }
                }
            } else {
                ctx.stopService(intent)
            }
        }
    }
}
