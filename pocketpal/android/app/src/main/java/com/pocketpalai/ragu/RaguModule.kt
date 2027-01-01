package com.pocketpalai.ragu

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.util.Log
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule

@ReactModule(name = RaguModule.NAME)
class RaguModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {
    private val importer = RaguIndexImporter(reactContext)
    private val safResolver = RaguSafResolver(reactContext) { importer.databaseFile }
    private val hashExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private var openIndex: RaguIndex? = null
    private var pendingTreePromise: Promise? = null
    private val treeActivityListener = object : BaseActivityEventListener() {
        override fun onActivityResult(
            activity: Activity,
            requestCode: Int,
            resultCode: Int,
            data: Intent?,
        ) {
            if (requestCode != PICK_DOCUMENT_TREE_REQUEST) return
            val promise = pendingTreePromise ?: return
            pendingTreePromise = null
            when (resultCode) {
                Activity.RESULT_CANCELED -> promise.resolve(null)
                Activity.RESULT_OK -> {
                    val uri = data?.data
                    if (uri == null) {
                        promise.reject("RAGU_SAF_TREE_ERROR", "No folder was selected")
                        return
                    }
                    try {
                        promise.resolve(folderMap(safResolver.setFolder(uri)))
                    } catch (error: Throwable) {
                        rejectSaf(promise, error)
                    }
                }
                else -> promise.reject(
                    "RAGU_SAF_TREE_ERROR",
                    "Folder picker failed with result $resultCode",
                )
            }
        }
    }

    init {
        reactContext.addActivityEventListener(treeActivityListener)
    }

    override fun getName(): String = NAME

    @ReactMethod
    fun importIndex(uri: String, promise: Promise) {
        val started = System.nanoTime()
        try {
            val metadata = synchronized(this) {
                closeLocked()
                importer.import(Uri.parse(uri))
            }
            Log.i(NAME, "import done documents=${metadata.documents} pages=${metadata.pages} ms=${(System.nanoTime() - started) / 1_000_000}")
            promise.resolve(metadataMap(metadata))
        } catch (error: Throwable) {
            Log.e(NAME, "import failed ms=${(System.nanoTime() - started) / 1_000_000} error=${error.message}")
            promise.reject("RAGU_IMPORT_ERROR", error.message, error)
        }
    }

    @ReactMethod
    fun metadata(promise: Promise) {
        try {
            val metadata = synchronized(this) { openLocked().metadata() }
            promise.resolve(metadataMap(metadata))
        } catch (error: Throwable) {
            promise.reject("RAGU_INDEX_ERROR", error.message, error)
        }
    }

    @ReactMethod
    fun search(vector: ReadableArray, options: ReadableMap?, promise: Promise) {
        try {
            val values = FloatArray(vector.size()) { index -> vector.getDouble(index).toFloat() }
            val scope = if (options != null && options.hasKey("scope")) options.getString("scope") else null
            val documents = if (options != null && options.hasKey("documents")) {
                options.getInt("documents")
            } else {
                20
            }
            val pages = if (options != null && options.hasKey("pages")) options.getInt("pages") else 80
            val started = System.nanoTime()
            val sources = synchronized(this) {
                openLocked().search(values, scope ?: "all", documents, pages)
            }
            Log.i(NAME, "search done sources=${sources.size} scope=${scope ?: "all"} documents=$documents pages=$pages ms=${(System.nanoTime() - started) / 1_000_000}")
            promise.resolve(sourcesArray(sources))
        } catch (error: Throwable) {
            Log.e(NAME, "search failed error=${error.message}")
            promise.reject("RAGU_SEARCH_ERROR", error.message, error)
        }
    }

    @ReactMethod
    fun find(query: String, options: ReadableMap?, promise: Promise) {
        try {
            val limit = if (options != null && options.hasKey("limit")) options.getInt("limit") else 20
            val started = System.nanoTime()
            val sources = synchronized(this) { openLocked().find(query, limit) }
            Log.i(NAME, "find done sources=${sources.size} limit=$limit ms=${(System.nanoTime() - started) / 1_000_000}")
            promise.resolve(sourcesArray(sources))
        } catch (error: Throwable) {
            Log.e(NAME, "find failed error=${error.message}")
            promise.reject("RAGU_FIND_ERROR", error.message, error)
        }
    }

    @ReactMethod
    fun sha256File(path: String, promise: Promise) {
        hashExecutor.execute {
            try {
                val digest = MessageDigest.getInstance("SHA-256")
                FileInputStream(path).use { input ->
                    val buffer = ByteArray(1 shl 20)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        digest.update(buffer, 0, read)
                    }
                }
                val hex = digest.digest().joinToString("") { "%02x".format(it) }
                promise.resolve(hex)
            } catch (error: Throwable) {
                promise.reject("RAGU_HASH_ERROR", error.message, error)
            }
        }
    }

    @ReactMethod
    fun getDocumentTree(promise: Promise) {
        try {
            promise.resolve(folderMap(safResolver.currentFolder()))
        } catch (error: Throwable) {
            rejectSaf(promise, error)
        }
    }

    @ReactMethod
    fun setDocumentTree(uri: String, promise: Promise) {
        try {
            promise.resolve(folderMap(safResolver.setFolder(Uri.parse(uri))))
        } catch (error: Throwable) {
            rejectSaf(promise, error)
        }
    }

    @ReactMethod
    fun clearDocumentTree(promise: Promise) {
        try {
            safResolver.clearFolder()
            promise.resolve(true)
        } catch (error: Throwable) {
            rejectSaf(promise, error)
        }
    }

    @ReactMethod
    fun pickDocumentTree(promise: Promise) {
        try {
            if (pendingTreePromise != null) {
                promise.reject("RAGU_SAF_TREE_ERROR", "A folder picker is already open")
                return
            }
            val activity = reactApplicationContext.currentActivity
            if (activity == null) {
                promise.reject(
                    "RAGU_SAF_TREE_ERROR",
                    "No active screen to open the folder picker",
                )
                return
            }
            pendingTreePromise = promise
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
                addFlags(Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
            }
            activity.startActivityForResult(intent, PICK_DOCUMENT_TREE_REQUEST)
        } catch (error: ActivityNotFoundException) {
            pendingTreePromise = null
            promise.reject("RAGU_SAF_TREE_ERROR", "No folder picker is available", error)
        } catch (error: Throwable) {
            pendingTreePromise = null
            rejectSaf(promise, error)
        }
    }

    @ReactMethod
    fun resolveDocument(path: String, promise: Promise) {
        try {
            promise.resolve(resolvedMap(safResolver.resolveDocument(path)))
        } catch (error: Throwable) {
            rejectSaf(promise, error)
        }
    }

    @ReactMethod
    fun openDocument(path: String, promise: Promise) {
        try {
            val document = safResolver.resolveDocument(path)
            val intent = safResolver.viewIntent(document)
            val activity = reactApplicationContext.currentActivity
            if (activity != null) {
                activity.startActivity(intent)
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactApplicationContext.startActivity(intent)
            }
            promise.resolve(resolvedMap(document))
        } catch (error: ActivityNotFoundException) {
            promise.reject("RAGU_SAF_OPEN_FAILED", "No app can open this document", error)
        } catch (error: Throwable) {
            rejectSaf(promise, error)
        }
    }

    @ReactMethod
    fun findDocuments(query: String, options: ReadableMap?, promise: Promise) {
        try {
            val limit = if (options != null && options.hasKey("limit")) {
                options.getInt("limit")
            } else {
                20
            }
            promise.resolve(matchesArray(safResolver.findDocuments(query, limit)))
        } catch (error: Throwable) {
            rejectSaf(promise, error)
        }
    }

    @ReactMethod
    fun close(promise: Promise) {
        synchronized(this) { closeLocked() }
        promise.resolve(true)
    }

    override fun invalidate() {
        reactApplicationContext.removeActivityEventListener(treeActivityListener)
        pendingTreePromise?.reject("RAGU_SAF_TREE_ERROR", "Document module closed")
        pendingTreePromise = null
        hashExecutor.shutdown()
        synchronized(this) { closeLocked() }
        super.invalidate()
    }

    private fun openLocked(): RaguIndex = openIndex ?: importer.open().also { openIndex = it }

    private fun closeLocked() {
        openIndex?.close()
        openIndex = null
    }

    private fun metadataMap(metadata: RaguIndexMetadata): WritableMap =
        Arguments.createMap().apply {
            putString("embedder", metadata.embedder)
            putString("layout", metadata.layout)
            putInt("vectorDimensions", metadata.vectorDimensions)
            putInt("documents", metadata.documents)
            putInt("pages", metadata.pages)
        }

    private fun sourcesArray(sources: List<RaguSource>): WritableArray =
        Arguments.createArray().apply {
            for (source in sources) pushMap(sourceMap(source))
        }

    private fun folderMap(folder: RaguDocumentFolder?): WritableMap? = folder?.let {
        Arguments.createMap().apply {
            putString("uri", it.uri)
            putString("name", it.name)
        }
    }

    private fun resolvedMap(document: RaguResolvedDocument): WritableMap =
        Arguments.createMap().apply {
            putString("path", document.path)
            putString("relativePath", document.relativePath)
            putString("name", document.name)
            putString("uri", document.uri.toString())
            putString("mimeType", document.mimeType)
        }

    private fun matchesArray(matches: List<RaguDocumentMatch>): WritableArray =
        Arguments.createArray().apply {
            for (match in matches) {
                pushMap(Arguments.createMap().apply {
                    putString("path", match.path)
                    match.relativePath?.let { putString("relativePath", it) }
                    putString("name", match.name)
                    putBoolean("resolved", match.uri != null)
                    match.uri?.let { putString("uri", it.toString()) }
                    match.mimeType?.let { putString("mimeType", it) }
                })
            }
        }

    private fun rejectSaf(promise: Promise, error: Throwable) {
        if (error is RaguSafException) {
            promise.reject(error.code, error.message, error)
        } else {
            promise.reject("RAGU_SAF_ERROR", error.message, error)
        }
    }

    private fun sourceMap(source: RaguSource): WritableMap =
        Arguments.createMap().apply {
            putString("hash", source.hash)
            putString("path", source.path)
            putString("kind", source.kind)
            putInt("page", source.page)
            putDouble("score", source.score)
            putString("route", source.route)
            putString("text", source.text)
            val subject = source.mailSubject
            val from = source.mailFrom
            val date = source.mailDate
            val thread = source.mailThread
            if (subject != null || from != null || date != null || thread != null) {
                putMap("mail", Arguments.createMap().apply {
                    if (subject != null) putString("subject", subject)
                    if (from != null) putString("from", from)
                    if (date != null) putString("date", date)
                    if (thread != null) putString("thread", thread)
                })
            }
        }

    companion object {
        const val NAME = "RaguModule"
        private const val PICK_DOCUMENT_TREE_REQUEST = 0x5241
    }
}
