package com.pocketpalai.ragu

import android.content.Context
import android.net.Uri
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class RaguImporterTest {
    private lateinit var context: Context
    private lateinit var directory: File
    private lateinit var importer: RaguIndexImporter

    @Before
    fun setUp() {
        context = RuntimeEnvironment.getApplication()
        directory = File(context.cacheDir, "ragu-import-${System.nanoTime()}")
        importer = RaguIndexImporter(context, directory)
    }

    @After
    fun tearDown() {
        directory.deleteRecursively()
    }

    @Test
    fun importCopiesFixtureIntoPrivateDirectoryAndOpens() {
        val metadata = resource("ragu-fixture-host.db").use { importer.import(it) }

        assertEquals("Qwen3-VL-Embedding-8B-8bit-mlx", metadata.embedder)
        assertEquals("android-1", metadata.layout)
        assertEquals(4096, metadata.vectorDimensions)
        assertEquals(4, metadata.documents)
        assertEquals(5, metadata.pages)
        assertTrue(importer.exists())
        assertEquals(directory, importer.databaseFile.parentFile)
        assertTrue(importer.databaseFile.isFile)
        assertEquals(
            listOf(RaguIndexImporter.databaseName),
            directory.listFiles()!!.map { it.name },
        )

        importer.open().use { index ->
            assertEquals(metadata, index.metadata())
            val sources = index.search(FloatArray(RAGU_VECTOR_DIMENSIONS).also { it[0] = 1f })
            assertEquals("/fixture/documents/Impuestos/Renta-2024.pdf", sources.first().path)
        }
    }

    @Test
    fun importUriReadsThroughContentResolver() {
        val uri = Uri.parse("content://com.pocketpalai.ragu.test/fixture.db")
        val bytes = resource("ragu-fixture-host.db").use { it.readBytes() }
        shadowOf(context.contentResolver).registerInputStream(uri, ByteArrayInputStream(bytes))

        val metadata = importer.import(uri)

        assertEquals(4, metadata.documents)
        assertEquals(5, metadata.pages)
        assertTrue(importer.exists())
    }

    @Test
    fun failedImportKeepsThePreviousIndexAndLeavesNoTempFile() {
        resource("ragu-fixture-host.db").use { importer.import(it) }
        val before = importer.databaseFile.readBytes()

        assertThrows(RaguIndexFormatException::class.java) {
            importer.import(ByteArrayInputStream("not a sqlite database".toByteArray()))
        }

        assertArrayEquals(before, importer.databaseFile.readBytes())
        importer.open().use { index ->
            assertEquals(4, index.metadata().documents)
        }
        assertFalse(directory.listFiles()!!.any { it.name.endsWith(".tmp") })
    }

    @Test
    fun invalidMetadataIsRejectedWithoutReplacingTheIndex() {
        val wrongLayout = File(directory.apply { mkdirs() }, "wrong-layout.db")
        resource("ragu-fixture-host.db").use { input ->
            wrongLayout.outputStream().use { output -> input.copyTo(output) }
        }
        val database = android.database.sqlite.SQLiteDatabase.openDatabase(
            wrongLayout.absolutePath,
            null,
            android.database.sqlite.SQLiteDatabase.OPEN_READWRITE,
        )
        try {
            database.execSQL("UPDATE meta SET value = 'android-2' WHERE key = 'layout'")
        } finally {
            database.close()
        }
        resource("ragu-fixture-host.db").use { importer.import(it) }
        val before = importer.databaseFile.readBytes()

        wrongLayout.inputStream().use { stream ->
            val error = assertThrows(RaguIndexFormatException::class.java) {
                importer.import(stream)
            }
            assertTrue(error.message!!.contains("layout"))
        }

        assertArrayEquals(before, importer.databaseFile.readBytes())
        wrongLayout.delete()
    }

    @Test
    fun deleteAndMissingIndexBehavior() {
        assertFalse(importer.exists())
        assertThrows(RaguIndexFormatException::class.java) { importer.open() }
        assertTrue(importer.delete())

        resource("ragu-fixture-host.db").use { importer.import(it) }
        assertTrue(importer.exists())
        assertTrue(importer.delete())
        assertFalse(importer.exists())
    }

    private fun resource(name: String): InputStream =
        RaguImporterTest::class.java.classLoader!!.getResourceAsStream(name)
            ?: error("missing test resource: $name")
}
