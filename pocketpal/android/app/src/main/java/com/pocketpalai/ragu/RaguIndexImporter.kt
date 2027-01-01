package com.pocketpalai.ragu

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

class RaguIndexImporter(
    private val resolver: ContentResolver,
    private val directory: File,
) {
    constructor(context: Context, directory: File = File(context.filesDir, "ragu")) :
        this(context.contentResolver, directory)

    val databaseFile: File get() = File(directory, databaseName)

    fun exists(): Boolean = databaseFile.isFile

    @Synchronized
    fun import(uri: Uri): RaguIndexMetadata {
        val input = resolver.openInputStream(uri) ?: throw IOException("cannot open index at $uri")
        return input.use { import(it) }
    }

    @Synchronized
    fun import(input: InputStream): RaguIndexMetadata {
        if (!directory.exists() && !directory.mkdirs()) {
            throw IOException("cannot create index directory: $directory")
        }
        if (!directory.isDirectory) throw IOException("not a directory: $directory")
        val temporary = File.createTempFile("ragu-import-", ".tmp", directory)
        try {
            FileOutputStream(temporary).use { output ->
                input.copyTo(output, bufferSize)
                output.flush()
                output.fd.sync()
            }
            val metadata = RaguIndexValidator.validate(temporary)
            if (!temporary.renameTo(databaseFile)) {
                throw IOException("cannot replace index at $databaseFile")
            }
            return metadata
        } catch (error: Throwable) {
            temporary.delete()
            throw error
        }
    }

    fun open(): RaguIndex = RaguIndex.open(databaseFile)

    fun delete(): Boolean {
        if (!exists()) return true
        return databaseFile.delete()
    }

    companion object {
        const val databaseName = "ragu.db"
        private const val bufferSize = 1 shl 16
    }
}
