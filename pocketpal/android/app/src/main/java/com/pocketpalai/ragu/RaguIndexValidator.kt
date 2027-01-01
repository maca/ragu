package com.pocketpalai.ragu

import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import java.io.File

class RaguIndexFormatException(message: String, cause: Throwable? = null) : IllegalStateException(message, cause)

object RaguIndexValidator {
    private val requiredMeta = setOf("embedder", "layout", "vectors")

    fun validate(file: File): RaguIndexMetadata {
        if (!file.isFile) throw RaguIndexFormatException("index file does not exist: ${file.path}")
        val database = try {
            SQLiteDatabase.openDatabase(file.absolutePath, null, SQLiteDatabase.OPEN_READONLY)
        } catch (error: SQLiteException) {
            throw RaguIndexFormatException("not a readable SQLite index: ${error.message}", error)
        }
        return try {
            validate(database)
        } catch (error: RaguIndexFormatException) {
            throw error
        } catch (error: SQLiteException) {
            throw RaguIndexFormatException("invalid Ragu index: ${error.message}", error)
        } finally {
            database.close()
        }
    }

    fun validate(database: SQLiteDatabase): RaguIndexMetadata {
        val meta = HashMap<String, String>()
        database.rawQuery("SELECT key, value FROM meta", null).use { cursor ->
            val keyIndex = cursor.getColumnIndexOrThrow("key")
            val valueIndex = cursor.getColumnIndexOrThrow("value")
            while (cursor.moveToNext()) {
                val key = cursor.getString(keyIndex) ?: continue
                if (key !in requiredMeta || cursor.isNull(valueIndex)) continue
                meta[key] = cursor.getString(valueIndex)
            }
        }
        val embedder = meta["embedder"]
        if (embedder.isNullOrBlank()) throw RaguIndexFormatException("index metadata has no embedder")
        val layout = meta["layout"] ?: throw RaguIndexFormatException("index has no layout")
        if (layout != RAGU_INDEX_LAYOUT) {
            throw RaguIndexFormatException(
                "unsupported index layout: $layout (expected $RAGU_INDEX_LAYOUT)"
            )
        }
        val vectors = meta["vectors"] ?: throw RaguIndexFormatException("index has no vector encoding")
        if (vectors != "int8") {
            throw RaguIndexFormatException("unsupported vector encoding: $vectors (expected int8)")
        }
        val badVectors = scalar(
            database,
            "SELECT count(*) FROM page_vectors WHERE length(embedding) != $RAGU_VECTOR_DIMENSIONS",
        )
        if (badVectors > 0) {
            throw RaguIndexFormatException(
                "$badVectors page vectors do not have $RAGU_VECTOR_DIMENSIONS dimensions"
            )
        }
        val vectorCount = scalar(database, "SELECT count(*) FROM page_vectors")
        val pageCount = scalar(database, "SELECT count(*) FROM pages")
        if (vectorCount != pageCount) {
            throw RaguIndexFormatException(
                "index has $vectorCount page vectors for $pageCount pages"
            )
        }
        val documentCount = scalar(database, "SELECT count(*) FROM documents")
        return RaguIndexMetadata(
            embedder = embedder,
            layout = layout,
            vectorDimensions = RAGU_VECTOR_DIMENSIONS,
            documents = documentCount.toInt(),
            pages = pageCount.toInt(),
        )
    }

    private fun scalar(database: SQLiteDatabase, sql: String): Long =
        database.rawQuery(sql, null).use { cursor ->
            if (!cursor.moveToFirst()) return 0L
            cursor.getLong(0)
        }
}
