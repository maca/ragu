package com.pocketpalai.ragu

import java.io.File

const val RAGU_INDEX_LAYOUT = "android-1"
const val RAGU_VECTOR_DIMENSIONS = 4096

data class RaguIndexMetadata(
    val embedder: String,
    val layout: String,
    val vectorDimensions: Int,
    val documents: Int,
    val pages: Int,
)

data class RaguSource(
    val hash: String,
    val path: String,
    val kind: String,
    val page: Int,
    val score: Double,
    val route: String,
    val text: String,
    val mailSubject: String? = null,
    val mailFrom: String? = null,
    val mailDate: String? = null,
    val mailThread: String? = null,
)

interface RaguIndex : AutoCloseable {
    fun metadata(): RaguIndexMetadata
    fun search(vector: FloatArray, scope: String = "all", documents: Int = 20, pages: Int = 80): List<RaguSource>
    fun find(query: String, limit: Int = 20): List<RaguSource>

    companion object {
        fun open(file: File): RaguIndex = SqliteRaguIndex.open(file)
        fun open(path: String): RaguIndex = open(File(path))
    }
}
