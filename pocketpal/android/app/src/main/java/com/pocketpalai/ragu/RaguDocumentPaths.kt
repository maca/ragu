package com.pocketpalai.ragu

import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import java.io.File
import java.util.Locale
import org.json.JSONArray

data class RaguIndexedDocument(
    val path: String,
    val relativePath: String?,
    val name: String,
)

internal class RaguDocumentPaths(private val databaseFile: File) {
    fun exists(): Boolean = databaseFile.isFile

    fun roots(): List<String> = withDatabase { database -> roots(database) }

    fun candidates(path: String): List<String> = withDatabase { database ->
        val configured = roots(database)
        val mapped = mappedMatch(database, path)
        val match = mapped ?: matchingRoot(path, configured)
        val candidates = LinkedHashSet<String>()
        if (match != null) {
            val relative = normalizeRelative(match.relative)
            if (relative != null) {
                candidates.add(relative)
                val rootName = match.root?.replace('\\', '/')?.trimEnd('/')?.substringAfterLast('/')
                if (!rootName.isNullOrEmpty()) {
                    candidates.add("$rootName/$relative")
                }
            }
        }
        val basename = path.replace('\\', '/').trimEnd('/').substringAfterLast('/')
        if (basename.isNotEmpty()) candidates.add(basename)
        candidates.filter { candidate ->
            candidate.isNotBlank() && candidate.split('/').none {
                it.isEmpty() || it == "." || it == ".."
            }
        }
    }

    fun isScanPath(path: String): Boolean = withDatabase { database ->
        database.rawQuery(
            "SELECT 1 FROM paths WHERE path = ? AND origin = 'scan' AND gone IS NULL LIMIT 1",
            arrayOf(path),
        ).use { cursor -> cursor.moveToFirst() }
    }

    fun find(query: String, limit: Int): List<RaguIndexedDocument> = withDatabase { database ->
        if (limit <= 0) return@withDatabase emptyList()
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return@withDatabase emptyList()
        val lowerQuery = trimmed.lowercase(Locale.ROOT)
        val escaped = lowerQuery
            .replace("\\", "\\\\")
            .replace("%", "\\%")
            .replace("_", "\\_")
        val pattern = "%$escaped%"
        val configured = roots(database)
        val hasMap = tableExists(database, "document_paths")
        val joinSql = if (hasMap) "LEFT JOIN document_paths d ON d.path = p.path" else ""
        val relativeSql = if (hasMap) "COALESCE(d.relative, p.path)" else "p.path"
        val selectRelative = if (hasMap) "d.relative" else "NULL"
        val sql = """
            SELECT p.path, $selectRelative AS relative
            FROM paths p
            $joinSql
            WHERE p.origin = 'scan' AND p.gone IS NULL
              AND (lower(p.path) LIKE ? ESCAPE '\' OR lower($relativeSql) LIKE ? ESCAPE '\')
            ORDER BY
              CASE
                WHEN lower(p.path) = ? OR lower($relativeSql) = ? THEN 0
                WHEN lower($relativeSql) LIKE ? ESCAPE '\' THEN 1
                ELSE 2
              END,
              p.path
            LIMIT ?
        """.trimIndent()
        database.rawQuery(
            sql,
            arrayOf(pattern, pattern, lowerQuery, lowerQuery, pattern, limit.toString()),
        ).use { cursor ->
            val results = ArrayList<RaguIndexedDocument>()
            val pathIndex = cursor.getColumnIndexOrThrow("path")
            val relativeIndex = cursor.getColumnIndexOrThrow("relative")
            while (cursor.moveToNext()) {
                val path = cursor.getString(pathIndex) ?: continue
                val relative = cursor.nullableString(relativeIndex)
                    ?: matchingRoot(path, configured)?.relative
                val name = relative?.substringAfterLast('/') ?: path.substringAfterLast('/')
                results += RaguIndexedDocument(path, normalizeRelative(relative), name)
            }
            results
        }
    }

    private fun mappedMatch(database: SQLiteDatabase, path: String): PathMatch? {
        if (!tableExists(database, "document_paths")) return null
        return database.rawQuery(
            "SELECT root, relative FROM document_paths WHERE path = ? LIMIT 1",
            arrayOf(path),
        ).use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            val root = cursor.nullableString(0)
            val relative = cursor.nullableString(1) ?: return@use null
            PathMatch(root, relative)
        }
    }

    private fun roots(database: SQLiteDatabase): List<String> {
        val raw = database.rawQuery(
            "SELECT value FROM meta WHERE key = 'document_roots' LIMIT 1",
            null,
        ).use { cursor ->
            if (!cursor.moveToFirst()) null else cursor.getString(0)
        } ?: return emptyList()
        return try {
            val array = JSONArray(raw)
            (0 until array.length()).mapNotNull { index ->
                array.optString(index).takeIf { it.isNotBlank() }
            }
        } catch (error: Exception) {
            emptyList()
        }
    }

    private fun matchingRoot(path: String, roots: List<String>): PathMatch? {
        val normalizedPath = path.replace('\\', '/')
        for (root in roots.sortedByDescending { it.length }) {
            val normalizedRoot = root.replace('\\', '/').trimEnd('/')
            if (normalizedRoot.isEmpty()) continue
            if (normalizedPath.startsWith("$normalizedRoot/")) {
                return PathMatch(root, normalizedPath.substring(normalizedRoot.length + 1))
            }
        }
        return null
    }

    private fun normalizeRelative(relative: String?): String? {
        if (relative.isNullOrBlank()) return null
        return relative.replace('\\', '/').trimStart('/').ifEmpty { null }
    }

    private fun tableExists(database: SQLiteDatabase, name: String): Boolean =
        database.rawQuery(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
            arrayOf(name),
        ).use { cursor -> cursor.moveToFirst() }

    private fun <T> withDatabase(block: (SQLiteDatabase) -> T): T {
        if (!databaseFile.isFile) {
            throw RaguSafException("RAGU_SAF_NO_INDEX", "No document index is imported")
        }
        val database = try {
            SQLiteDatabase.openDatabase(databaseFile.absolutePath, null, SQLiteDatabase.OPEN_READONLY)
        } catch (error: SQLiteException) {
            throw RaguSafException("RAGU_SAF_NO_INDEX", "Cannot read document index: ${error.message}", error)
        }
        return try {
            block(database)
        } catch (error: SQLiteException) {
            throw RaguSafException("RAGU_SAF_NO_INDEX", "Cannot read document index: ${error.message}", error)
        } finally {
            database.close()
        }
    }

    private fun Cursor.nullableString(index: Int): String? =
        if (isNull(index)) null else getString(index)

    private data class PathMatch(val root: String?, val relative: String)
}
