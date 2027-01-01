package com.pocketpalai.ragu

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** The background notification's Stop action. */
class RaguBackgroundStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != RaguBackgroundNotifications.ACTION_STOP) {
            return
        }
        RaguBackgroundModule.notifyStopRequested(context.applicationContext)
        RaguBackgroundService.stop(context.applicationContext)
        RaguBackgroundNotifications.cancelProgress(context.applicationContext)
    }
}
