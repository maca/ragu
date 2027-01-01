package com.pocketpalai.ragu

import android.content.Context
import android.content.Intent
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * JS bridge for the document-answer foreground service and its notifications.
 * The JS job owns the work; this module drives the native service, partial
 * wake lock, progress/completion notifications and notification-tap session
 * handoff.
 */
@ReactModule(name = RaguBackgroundModule.NAME)
class RaguBackgroundModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    private var pendingOpenSessionId: String? = null

    private val activityListener = object : BaseActivityEventListener() {
        override fun onNewIntent(intent: Intent) {
            captureOpenIntent(intent)
        }
    }

    private val lifecycleListener = object : LifecycleEventListener {
        override fun onHostResume() {
            captureOpenIntent(reactApplicationContext.currentActivity?.intent)
        }

        override fun onHostPause() {}

        override fun onHostDestroy() {}
    }

    init {
        instance = this
        reactApplicationContext.addActivityEventListener(activityListener)
        reactApplicationContext.addLifecycleEventListener(lifecycleListener)
        captureOpenIntent(reactApplicationContext.currentActivity?.intent)
    }

    override fun getName(): String = NAME

    @ReactMethod
    fun start(options: ReadableMap, promise: Promise) {
        try {
            val context = reactApplicationContext.applicationContext
            val jobId = options.optString("jobId")
            val sessionId = options.optNullableString("sessionId")
            val question = options.optString("question")
            val title = options.optString("title")
            val text = options.optString("text")
            val stopLabel = options.optString("stopLabel")
            val percent = if (options.hasKey("percent") && !options.isNull("percent")) {
                options.getDouble("percent").toInt()
            } else {
                null
            }
            saveActiveJob(context, jobId, sessionId, question, "", System.currentTimeMillis(), false)
            RaguBackgroundNotifications.cancelResult(context)
            RaguBackgroundService.start(
                context,
                jobId,
                sessionId,
                title,
                text,
                percent,
                stopLabel,
            )
            Log.i(TAG, "background start job=$jobId session=$sessionId")
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.e(TAG, "background start failed: ${error.message}")
            promise.reject("RAGU_BACKGROUND_START_ERROR", error.message, error)
        }
    }

    @ReactMethod
    fun updateProgress(options: ReadableMap, promise: Promise) {
        try {
            val context = reactApplicationContext.applicationContext
            val jobId = options.optString("jobId")
            val sessionId = options.optNullableString("sessionId")
            val title = options.optString("title")
            val text = options.optString("text")
            val stopLabel = options.optString("stopLabel")
            val stage = options.optString("stage")
            val percent = if (options.hasKey("percent") && !options.isNull("percent")) {
                options.getDouble("percent").toInt()
            } else {
                null
            }
            val prefs = prefs(context)
            if (prefs.getBoolean(KEY_ACTIVE, false) && prefs.getString(KEY_JOB_ID, "") == jobId) {
                prefs.edit().putString(KEY_STAGE, stage).apply()
            }
            RaguBackgroundNotifications.showProgress(
                context,
                title,
                text,
                percent,
                sessionId,
                stopLabel,
            )
            Log.d(TAG, "background progress job=$jobId stage=$stage percent=$percent")
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.w(TAG, "background progress failed: ${error.message}")
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun complete(options: ReadableMap, promise: Promise) {
        try {
            val context = reactApplicationContext.applicationContext
            val jobId = options.optString("jobId")
            val sessionId = options.optNullableString("sessionId")
            val title = options.optString("title")
            val snippet = options.optString("snippet")
            val sourceSummary = options.optString("sourceSummary")
            val openLabel = options.optNullableString("openLabel")
            clearActiveJob(context)
            RaguBackgroundService.stop(context)
            RaguBackgroundNotifications.cancelProgress(context)
            RaguBackgroundNotifications.showResult(
                context,
                RaguBackgroundNotifications.RESULT_NOTIFICATION_ID,
                RaguBackgroundNotifications.complete(
                    context,
                    title,
                    snippet,
                    sourceSummary,
                    sessionId,
                    openLabel,
                ),
            )
            Log.i(TAG, "background complete job=$jobId session=$sessionId")
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.w(TAG, "background complete failed: ${error.message}")
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun fail(options: ReadableMap, promise: Promise) {
        try {
            val context = reactApplicationContext.applicationContext
            val jobId = options.optString("jobId")
            val sessionId = options.optNullableString("sessionId")
            val title = options.optString("title")
            val error = options.optString("error")
            val openLabel = options.optNullableString("openLabel")
            clearActiveJob(context)
            RaguBackgroundService.stop(context)
            RaguBackgroundNotifications.cancelProgress(context)
            RaguBackgroundNotifications.showResult(
                context,
                RaguBackgroundNotifications.RESULT_NOTIFICATION_ID,
                RaguBackgroundNotifications.failed(
                    context,
                    title,
                    error,
                    sessionId,
                    openLabel,
                ),
            )
            Log.i(TAG, "background failed job=$jobId session=$sessionId")
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.w(TAG, "background fail notification failed: ${error.message}")
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun stop(promise: Promise) {
        try {
            val context = reactApplicationContext.applicationContext
            clearActiveJob(context)
            RaguBackgroundService.stop(context)
            RaguBackgroundNotifications.cancelProgress(context)
            promise.resolve(true)
        } catch (error: Throwable) {
            Log.w(TAG, "background stop failed: ${error.message}")
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun getActiveJob(promise: Promise) {
        try {
            val context = reactApplicationContext.applicationContext
            promise.resolve(activeJobMap(context))
        } catch (error: Throwable) {
            Log.w(TAG, "getActiveJob failed: ${error.message}")
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun getInitialOpenSession(promise: Promise) {
        captureOpenIntent(reactApplicationContext.currentActivity?.intent)
        val sessionId = pendingOpenSessionId
        pendingOpenSessionId = null
        promise.resolve(sessionId)
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Required by NativeEventEmitter's legacy contract; events also reach DeviceEventEmitter.
    }

    @ReactMethod
    fun removeListeners(count: Double) {
        // Required by NativeEventEmitter's legacy contract.
    }

    override fun invalidate() {
        reactApplicationContext.removeActivityEventListener(activityListener)
        reactApplicationContext.removeLifecycleEventListener(lifecycleListener)
        if (instance === this) {
            instance = null
        }
        super.invalidate()
    }

    private fun captureOpenIntent(intent: Intent?) {
        if (intent == null) {
            return
        }
        val sessionId = intent.getStringExtra(RaguBackgroundNotifications.EXTRA_SESSION_ID)
        if (sessionId.isNullOrBlank()) {
            return
        }
        intent.removeExtra(RaguBackgroundNotifications.EXTRA_SESSION_ID)
        pendingOpenSessionId = sessionId
        sendEvent(
            EVENT_OPEN_SESSION,
            Arguments.createMap().apply {
                putString("sessionId", sessionId)
            },
        )
    }

    private fun sendEvent(eventName: String, params: WritableMap) {
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(eventName, params)
        } catch (error: Throwable) {
            Log.d(TAG, "event $eventName deferred: ${error.message}")
        }
    }

    private fun activeJobMap(context: Context): WritableMap? {
        val prefs = prefs(context)
        if (!prefs.getBoolean(KEY_ACTIVE, false)) {
            return null
        }
        return Arguments.createMap().apply {
            putString("jobId", prefs.getString(KEY_JOB_ID, ""))
            putString("sessionId", prefs.getString(KEY_SESSION_ID, ""))
            putString("question", prefs.getString(KEY_QUESTION, ""))
            putString("stage", prefs.getString(KEY_STAGE, ""))
            putDouble("startedAt", prefs.getLong(KEY_STARTED_AT, 0L).toDouble())
            putBoolean("stopRequested", prefs.getBoolean(KEY_STOP_REQUESTED, false))
        }
    }

    companion object {
        const val NAME = "RaguBackgroundModule"
        private const val TAG = "RaguBackgroundModule"
        const val EVENT_OPEN_SESSION = "RaguBackgroundOpenSession"
        const val EVENT_STOP_REQUESTED = "RaguBackgroundStopRequested"
        const val EVENT_SERVICE_TIMEOUT = "RaguBackgroundServiceTimeout"
        const val EVENT_SERVICE_FAILURE = "RaguBackgroundServiceFailure"

        private const val PREFS = "ragu_background"
        private const val KEY_ACTIVE = "active"
        private const val KEY_JOB_ID = "job_id"
        private const val KEY_SESSION_ID = "session_id"
        private const val KEY_QUESTION = "question"
        private const val KEY_STAGE = "stage"
        private const val KEY_STARTED_AT = "started_at"
        private const val KEY_STOP_REQUESTED = "stop_requested"

        @Volatile
        private var instance: RaguBackgroundModule? = null

        fun onServiceTimeout(context: Context) {
            clearActiveJob(context)
            val module = instance ?: return
            module.sendEvent(EVENT_SERVICE_TIMEOUT, Arguments.createMap())
        }

        fun onServiceFailure(context: Context, message: String) {
            clearActiveJob(context)
            val module = instance ?: return
            module.sendEvent(
                EVENT_SERVICE_FAILURE,
                Arguments.createMap().apply {
                    putString("message", message)
                },
            )
        }

        fun notifyStopRequested(context: Context) {
            val prefs = prefs(context)
            val jobId = prefs.getString(KEY_JOB_ID, "").orEmpty()
            if (prefs.getBoolean(KEY_ACTIVE, false)) {
                prefs.edit().putBoolean(KEY_STOP_REQUESTED, true).apply()
            }
            val module = instance
            if (module != null) {
                module.sendEvent(
                    EVENT_STOP_REQUESTED,
                    Arguments.createMap().apply {
                        putString("jobId", jobId)
                    },
                )
            }
        }

        private fun prefs(context: Context) =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        private fun saveActiveJob(
            context: Context,
            jobId: String,
            sessionId: String?,
            question: String,
            stage: String,
            startedAt: Long,
            stopRequested: Boolean,
        ) {
            prefs(context).edit()
                .putBoolean(KEY_ACTIVE, true)
                .putString(KEY_JOB_ID, jobId)
                .putString(KEY_SESSION_ID, sessionId ?: "")
                .putString(KEY_QUESTION, question)
                .putString(KEY_STAGE, stage)
                .putLong(KEY_STARTED_AT, startedAt)
                .putBoolean(KEY_STOP_REQUESTED, stopRequested)
                .apply()
        }

        private fun clearActiveJob(context: Context) {
            prefs(context).edit()
                .putBoolean(KEY_ACTIVE, false)
                .putBoolean(KEY_STOP_REQUESTED, false)
                .remove(KEY_JOB_ID)
                .remove(KEY_SESSION_ID)
                .remove(KEY_QUESTION)
                .remove(KEY_STAGE)
                .remove(KEY_STARTED_AT)
                .apply()
        }

    }
}

private fun ReadableMap.optString(key: String): String {
    if (!hasKey(key) || isNull(key)) {
        return ""
    }
    return getString(key) ?: ""
}

private fun ReadableMap.optNullableString(key: String): String? {
    if (!hasKey(key) || isNull(key)) {
        return null
    }
    val value = getString(key)
    return if (value.isNullOrBlank()) null else value
}
