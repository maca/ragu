package com.pocketpalai.ragu

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat

internal object RaguBackgroundNotifications {
    const val PROGRESS_CHANNEL_ID = "ragu_background_progress"
    const val RESULT_CHANNEL_ID = "ragu_background_results"
    const val PROGRESS_NOTIFICATION_ID = 7201
    const val RESULT_NOTIFICATION_ID = 7202
    const val ACTION_STOP = "com.pocketpalai.ragu.action.STOP_BACKGROUND"
    const val EXTRA_SESSION_ID = "com.pocketpalai.ragu.SESSION_ID"
    const val EXTRA_OPEN_LABEL = "com.pocketpalai.ragu.OPEN_LABEL"

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return
        }
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(PROGRESS_CHANNEL_ID) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    PROGRESS_CHANNEL_ID,
                    "Document answers",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "Progress while PocketPal answers from documents"
                    setShowBadge(false)
                }
            )
        }
        if (manager.getNotificationChannel(RESULT_CHANNEL_ID) == null) {
            manager.createNotificationChannel(
                NotificationChannel(
                    RESULT_CHANNEL_ID,
                    "Document answers ready",
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply {
                    description = "Answers finished while PocketPal was in the background"
                }
            )
        }
    }

    fun progress(
        context: Context,
        title: String,
        text: String,
        percent: Int?,
        sessionId: String?,
        stopLabel: String,
    ): Notification {
        ensureChannels(context)
        val appName = context.applicationInfo.loadLabel(context.packageManager).toString()
        val safeTitle = title.ifBlank { appName }
        val builder = NotificationCompat.Builder(context, PROGRESS_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(safeTitle)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openChatIntent(context, sessionId))
        if (percent != null) {
            builder.setProgress(100, percent.coerceIn(0, 100), false)
        } else {
            builder.setProgress(0, 0, true)
        }
        val stop = Intent(context, RaguBackgroundStopReceiver::class.java).setAction(ACTION_STOP)
        val stopPending = PendingIntent.getBroadcast(
            context,
            PROGRESS_NOTIFICATION_ID + 1,
            stop,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        builder.addAction(
            android.R.drawable.ic_menu_close_clear_cancel,
            stopLabel.ifBlank { "Stop" },
            stopPending,
        )
        return builder.build()
    }

    fun complete(
        context: Context,
        title: String,
        answerSnippet: String,
        sourceSummary: String,
        sessionId: String?,
        openLabel: String?,
    ): Notification {
        ensureChannels(context)
        val appName = context.applicationInfo.loadLabel(context.packageManager).toString()
        val safeTitle = title.ifBlank { "Answer ready" }
        val snippet = answerSnippet.ifBlank { appName }
        val bigText = listOf(snippet, sourceSummary)
            .filter { it.isNotBlank() }
            .joinToString("\n\n")
        val contentText = if (sourceSummary.isNotBlank()) {
            "$snippet · $sourceSummary"
        } else {
            snippet
        }
        val intent = openChatIntent(context, sessionId, openLabel)
        return NotificationCompat.Builder(context, RESULT_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(safeTitle)
            .setContentText(contentText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(bigText))
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(intent)
            .build()
    }

    fun failed(
        context: Context,
        title: String,
        error: String,
        sessionId: String?,
        openLabel: String?,
    ): Notification {
        ensureChannels(context)
        val safeTitle = title.ifBlank { "Document answer failed" }
        val safeError = error.ifBlank { "The answer could not be completed." }
        return NotificationCompat.Builder(context, RESULT_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle(safeTitle)
            .setContentText(safeError)
            .setStyle(NotificationCompat.BigTextStyle().bigText(safeError))
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openChatIntent(context, sessionId, openLabel))
            .build()
    }

    fun showProgress(
        context: Context,
        title: String,
        text: String,
        percent: Int?,
        sessionId: String?,
        stopLabel: String,
    ) {
        notifySafely(
            context,
            PROGRESS_NOTIFICATION_ID,
            progress(context, title, text, percent, sessionId, stopLabel),
        )
    }

    fun showResult(context: Context, id: Int, notification: Notification) {
        notifySafely(context, id, notification)
    }

    fun cancelProgress(context: Context) {
        try {
            context.getSystemService(NotificationManager::class.java)?.cancel(PROGRESS_NOTIFICATION_ID)
        } catch (error: Throwable) {
            // Notification permission or channel state changed; nothing to clear.
        }
    }

    fun cancelResult(context: Context) {
        try {
            context.getSystemService(NotificationManager::class.java)?.cancel(RESULT_NOTIFICATION_ID)
        } catch (error: Throwable) {
            // Notification permission or channel state changed; nothing to clear.
        }
    }

    private fun notifySafely(context: Context, id: Int, notification: Notification) {
        try {
            context.getSystemService(NotificationManager::class.java)?.notify(id, notification)
        } catch (error: Throwable) {
            // POST_NOTIFICATIONS may be denied; the job itself must keep running.
        }
    }

    private fun openChatIntent(
        context: Context,
        sessionId: String?,
        openLabel: String? = null,
    ): PendingIntent {
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?: Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(context.packageName)
        val intent = Intent(launch).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            if (!sessionId.isNullOrBlank()) {
                putExtra(EXTRA_SESSION_ID, sessionId)
            }
            if (!openLabel.isNullOrBlank()) {
                putExtra(EXTRA_OPEN_LABEL, openLabel)
            }
        }
        val requestCode = if (sessionId.isNullOrBlank()) PROGRESS_NOTIFICATION_ID else sessionId.hashCode()
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
