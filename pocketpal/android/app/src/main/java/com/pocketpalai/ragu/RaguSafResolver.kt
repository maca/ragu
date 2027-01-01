package com.pocketpalai.ragu

import android.content.ClipData
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import java.text.Normalizer

data class RaguDocumentFolder(
    val uri: String,
    val name: String,
)

data class RaguResolvedDocument(
    val path: String,
    val relativePath: String,
    val name: String,
    val uri: Uri,
    val mimeType: String,
)

data class RaguDocumentMatch(
    val path: String,
    val relativePath: String?,
    val name: String,
    val uri: Uri?,
    val mimeType: String?,
)

class RaguSafException(
    val code: String,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

class RaguSafResolver(
    private val context: Context,
    databaseFile: () -> File,
) {
    private val resolver: ContentResolver = context.contentResolver
    private val paths = RaguDocumentPaths(databaseFile())
    private val preferences = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    fun currentFolder(): RaguDocumentFolder? {
        val raw = preferences.getString(KEY_TREE_URI, null) ?: return null
        val uri = try {
            Uri.parse(raw)
        } catch (error: Exception) {
            return null
        }
        val permitted = resolver.persistedUriPermissions.any { permission ->
            permission.uri == uri && permission.isReadPermission
        }
        if (!permitted) return null
        return RaguDocumentFolder(raw, folderName(uri))
    }

    fun setFolder(uri: Uri): RaguDocumentFolder {
        if (uri.scheme != ContentResolver.SCHEME_CONTENT || !DocumentsContract.isTreeUri(uri)) {
            throw RaguSafException("RAGU_SAF_TREE_ERROR", "Not a document tree URI: $uri")
        }
        try {
            resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (error: Exception) {
            val already = resolver.persistedUriPermissions.any { permission ->
                permission.uri == uri && permission.isReadPermission
            }
            if (!already) {
                throw RaguSafException(
                    "RAGU_SAF_TREE_ERROR",
                    "Folder access permission was not granted: ${error.message}",
                    error,
                )
            }
        }
        val folder = RaguDocumentFolder(uri.toString(), folderName(uri))
        preferences.edit().putString(KEY_TREE_URI, uri.toString()).apply()
        return folder
    }

    fun clearFolder() {
        val raw = preferences.getString(KEY_TREE_URI, null)
        if (raw != null) {
            val uri = Uri.parse(raw)
            for (flags in listOf(
                Intent.FLAG_GRANT_READ_URI_PERMISSION,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )) {
                try {
                    resolver.releasePersistableUriPermission(uri, flags)
                } catch (_: SecurityException) {
                }
            }
        }
        preferences.edit().remove(KEY_TREE_URI).apply()
    }

    fun resolveDocument(indexedPath: String): RaguResolvedDocument {
        if (!paths.isScanPath(indexedPath)) {
            throw RaguSafException(
                "RAGU_SAF_NOT_A_FILE",
                "Only original filed documents can be opened",
            )
        }
        val folder = currentFolder() ?: throw RaguSafException(
            "RAGU_SAF_NO_FOLDER",
            "Choose the folder containing your documents first",
        )
        val treeUri = Uri.parse(folder.uri)
        for (candidate in paths.candidates(indexedPath)) {
            val resolved = resolveInTree(treeUri, candidate) ?: continue
            val documentUri = resolved.uri ?: continue
            return RaguResolvedDocument(
                path = indexedPath,
                relativePath = resolved.relativePath ?: candidate,
                name = resolved.displayName,
                uri = documentUri,
                mimeType = resolved.mimeType,
            )
        }
        throw RaguSafException(
            "RAGU_SAF_NOT_FOUND",
            "The original document was not found in the selected folder",
        )
    }

    fun findDocuments(query: String, limit: Int): List<RaguDocumentMatch> {
        val matches = paths.find(query, limit)
        val folder = try {
            currentFolder()
        } catch (error: Exception) {
            null
        }
        val treeUri = folder?.uri?.let { Uri.parse(it) }
        return matches.map { match ->
            val resolved = if (treeUri != null) {
                var found: ResolvedTreeEntry? = null
                for (candidate in paths.candidates(match.path)) {
                    found = resolveInTree(treeUri, candidate)
                    if (found != null) break
                }
                found
            } else {
                null
            }
            RaguDocumentMatch(
                path = match.path,
                relativePath = resolved?.relativePath ?: match.relativePath,
                name = resolved?.displayName ?: match.name,
                uri = resolved?.uri,
                mimeType = resolved?.mimeType,
            )
        }
    }

    fun viewIntent(document: RaguResolvedDocument): Intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(document.uri, document.mimeType.ifBlank { "*/*" })
        clipData = ClipData.newRawUri(document.name, document.uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }

    private fun resolveInTree(treeUri: Uri, relativePath: String): ResolvedTreeEntry? {
        val segments = relativePath.split('/').filter { it.isNotBlank() && it != "." }
        if (segments.isEmpty() || segments.any { it == ".." }) return null
        val rootId = try {
            DocumentsContract.getTreeDocumentId(treeUri)
        } catch (error: Exception) {
            throw RaguSafException("RAGU_SAF_TREE_ERROR", "Invalid document folder: ${error.message}", error)
        }
        var parentId = rootId
        var child: ResolvedTreeEntry? = null
        for ((index, segment) in segments.withIndex()) {
            val found = findChild(treeUri, parentId, segment) ?: return null
            parentId = found.documentId
            if (index < segments.lastIndex && !found.isDirectory) return null
            child = found
        }
        val final = child ?: return null
        if (final.isDirectory) return null
        val childUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, final.documentId)
        val mimeType = final.mimeType.takeIf { it.isNotBlank() && it != "*/*" }
            ?: resolver.getType(childUri)
            ?: "application/octet-stream"
        return ResolvedTreeEntry(
            documentId = final.documentId,
            displayName = final.displayName,
            mimeType = mimeType,
            isDirectory = false,
            uri = childUri,
            relativePath = relativePath,
        )
    }

    private fun findChild(treeUri: Uri, parentId: String, name: String): ResolvedTreeEntry? {
        val childrenUri = try {
            DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
        } catch (error: Exception) {
            throw RaguSafException("RAGU_SAF_TREE_ERROR", "Invalid document folder: ${error.message}", error)
        }
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        val wanted = normalizeName(name)
        var fallback: ResolvedTreeEntry? = null
        try {
            resolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
                val idIndex = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
                val nameIndex = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val mimeIndex = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
                while (cursor.moveToNext()) {
                    val documentId = cursor.getString(idIndex) ?: continue
                    val displayName = cursor.getString(nameIndex) ?: continue
                    val mimeType = if (cursor.isNull(mimeIndex)) "" else cursor.getString(mimeIndex) ?: ""
                    val isDirectory = mimeType == DocumentsContract.Document.MIME_TYPE_DIR
                    val entry = ResolvedTreeEntry(documentId, displayName, mimeType, isDirectory)
                    val normalizedDisplay = normalizeName(displayName)
                    if (displayName == name || normalizedDisplay == wanted) return entry
                    if (fallback == null && normalizedDisplay.equals(wanted, ignoreCase = true)) {
                        fallback = entry
                    }
                }
            }
        } catch (error: SecurityException) {
            throw RaguSafException(
                "RAGU_SAF_TREE_ERROR",
                "Cannot read the selected folder: ${error.message}",
                error,
            )
        } catch (error: IllegalArgumentException) {
            throw RaguSafException(
                "RAGU_SAF_TREE_ERROR",
                "Cannot read the selected folder: ${error.message}",
                error,
            )
        }
        return fallback
    }

    private fun normalizeName(name: String): String =
        Normalizer.normalize(name, Normalizer.Form.NFC)

    private fun folderName(uri: Uri): String {
        val treeId = try {
            DocumentsContract.getTreeDocumentId(uri)
        } catch (error: Exception) {
            return uri.lastPathSegment?.substringAfterLast('/') ?: "Documents"
        }
        val documentUri = DocumentsContract.buildDocumentUriUsingTree(uri, treeId)
        try {
            resolver.query(
                documentUri,
                arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val displayName = cursor.getString(0)
                    if (!displayName.isNullOrBlank()) return displayName
                }
            }
        } catch (error: Exception) {
        }
        return Uri.decode(treeId).substringAfterLast('/').substringAfterLast(':').ifBlank { "Documents" }
    }

    private data class ResolvedTreeEntry(
        val documentId: String,
        val displayName: String,
        val mimeType: String,
        val isDirectory: Boolean,
        val uri: Uri? = null,
        val relativePath: String? = null,
    )

    private companion object {
        const val PREFERENCES = "ragu.documents"
        const val KEY_TREE_URI = "tree_uri"
    }
}
