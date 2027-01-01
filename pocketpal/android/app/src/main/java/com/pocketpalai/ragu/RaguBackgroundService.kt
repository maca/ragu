package com.pocketpalai.ragu

import android.annotation.SuppressLint
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps the process in the foreground while a document answer runs: a
 * non-sticky data-sync service with an ongoing progress notification, a Stop
 * action and a partial wake lock. The answer itself stays in the JS runtime;
 * this service only keeps that work alive when the app is off screen.
 */
class RaguBackgroundService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val power = getSystemService(PowerManager::class.java)
        wakeLock = power?.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            WAKE_LOCK_TAG,
        )?.apply { setReferenceCounted(false) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopForegroundAndRelease()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                val title = intent.getStringExtra(EXTRA_TITLE).orEmpty()
                val text = intent.getStringExtra(EXTRA_TEXT).orEmpty()
                val sessionId = intent.getStringExtra(RaguBackgroundNotifications.EXTRA_SESSION_ID)
                val stopLabel = intent.getStringExtra(EXTRA_STOP_LABEL).orEmpty()
                val percent = if (intent.hasExtra(EXTRA_PERCENT)) intent.getIntExtra(EXTRA_PERCENT, 0) else null
                val notification = RaguBackgroundNotifications.progress(
                    this,
                    title,
                    text,
                    percent,
                    sessionId,
                    stopLabel,
                )
                try {
                    ServiceCompat.startForeground(
                        this,
                        RaguBackgroundNotifications.PROGRESS_NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    )
                    foreground = true
                } catch (error: Exception) {
                    Log.w(TAG, "startForeground refused: ${error.javaClass.simpleName}")
                    RaguBackgroundModule.onServiceFailure(applicationContext, "Unable to start foreground service")
                    releaseWakeLock()
                    stopSelf()
                    return START_NOT_STICKY
                }
                holdWakeLock()
                return START_NOT_STICKY
            }
            else -> {
                return START_NOT_STICKY
            }
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Foreground service time limit reached")
        RaguBackgroundModule.onServiceTimeout(applicationContext)
        stopForegroundAndRelease()
        stopSelf()
    }

    override fun onDestroy() {
        foreground = false
        releaseWakeLock()
        RaguBackgroundNotifications.cancelProgress(this)
        super.onDestroy()
    }

    @SuppressLint("WakelockTimeout")
    private fun holdWakeLock() {
        val lock = wakeLock ?: return
        try {
            if (!lock.isHeld) {
                lock.acquire()
            }
        } catch (error: Throwable) {
            Log.w(TAG, "wake lock acquire failed: ${error.message}")
        }
    }

    private fun releaseWakeLock() {
        val lock = wakeLock ?: return
        try {
            if (lock.isHeld) {
                lock.release()
            }
        } catch (error: Throwable) {
            Log.w(TAG, "wake lock release failed: ${error.message}")
        }
    }

    private fun stopForegroundAndRelease() {
        if (foreground) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            foreground = false
        }
        releaseWakeLock()
        RaguBackgroundNotifications.cancelProgress(this)
    }

    companion object {
        private const val TAG = "RaguBackgroundService"
        private const val WAKE_LOCK_TAG = "PocketPal:ragu-background"
        const val ACTION_START = "com.pocketpalai.ragu.action.START_BACKGROUND"
        const val ACTION_STOP = "com.pocketpalai.ragu.action.STOP_BACKGROUND"
        const val EXTRA_TITLE = "title"
        const val EXTRA_TEXT = "text"
        const val EXTRA_STOP_LABEL = "stop_label"
        const val EXTRA_PERCENT = "percent"

        fun start(
            context: Context,
            jobId: String,
            sessionId: String?,
            title: String,
            text: String,
            percent: Int?,
            stopLabel: String,
        ) {
            val intent = Intent(context, RaguBackgroundService::class.java).apply {
                action = ACTION_START
                putExtra("job_id", jobId)
                if (!sessionId.isNullOrBlank()) {
                    putExtra(RaguBackgroundNotifications.EXTRA_SESSION_ID, sessionId)
                }
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_TEXT, text)
                putExtra(EXTRA_STOP_LABEL, stopLabel)
                if (percent != null) {
                    putExtra(EXTRA_PERCENT, percent)
                }
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, RaguBackgroundService::class.java))
        }
    }
}
