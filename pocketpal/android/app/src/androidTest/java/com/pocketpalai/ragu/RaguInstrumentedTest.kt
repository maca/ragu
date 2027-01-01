package com.pocketpalai.ragu

import android.content.Context
import android.net.Uri
import androidx.test.platform.app.InstrumentationRegistry
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import kotlin.math.sqrt
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class RaguInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context: Context get() = instrumentation.targetContext
    private lateinit var directory: File
    private lateinit var importer: RaguIndexImporter
    private val fixture: JSONObject by lazy {
        asset("fixture.json").bufferedReader().use { JSONObject(it.readText()) }
    }

    @Before
    fun setUp() {
        directory = File(context.cacheDir, "ragu-instrumented-${System.nanoTime()}")
        importer = RaguIndexImporter(context, directory)
    }

    @After
    fun tearDown() {
        directory.deleteRecursively()
    }

    @Test
    fun importsThroughContentResolverAndSearchesOnDevice() {
        val source = File(context.cacheDir, "ragu-fixture-${System.nanoTime()}.db")
        asset("ragu-fixture.db").use { input ->
            source.outputStream().use { output -> input.copyTo(output) }
        }
        try {
            val metadata = importer.import(Uri.fromFile(source))
            assertEquals("Qwen3-VL-Embedding-8B-8bit-mlx", metadata.embedder)
            assertEquals("android-1", metadata.layout)
            assertEquals(4096, metadata.vectorDimensions)
            assertEquals(4, metadata.documents)
            assertEquals(5, metadata.pages)
            assertTrue(importer.databaseFile.isFile)
            assertEquals(directory.canonicalPath, importer.databaseFile.parentFile!!.canonicalPath)

            importer.open().use { index ->
                assertEquals(metadata, index.metadata())
                val queries = fixture.getJSONArray("queries")
                for (position in 0 until queries.length()) {
                    val query = queries.getJSONObject(position)
                    val sources = index.search(vector(query.getString("vector")))
                    assertTrue(query.getString("id"), sources.isNotEmpty())
                    assertEquals(
                        query.getString("id"),
                        query.getString("expected_path"),
                        sources.first().path,
                    )
                }
            }
        } finally {
            source.delete()
        }
    }

    @Test
    fun groupedSearchScopesAndFindMatchHostSemantics() {
        asset("ragu-fixture.db").use { importer.import(it) }
        importer.open().use { index ->
            val sources = index.search(vector("tax"))
            assertEquals(5, sources.size)
            assertEquals("/fixture/documents/Impuestos/Renta-2024.pdf", sources[0].path)
            assertEquals(1, sources[0].page)
            assertEquals("/fixture/documents/Impuestos/Renta-2024.pdf", sources[1].path)
            assertEquals(2, sources[1].page)
            val expectedSecond = 127.0 / sqrt(127.0 * 127.0 + 7.0 * 7.0)
            assertEquals(expectedSecond, sources[1].score, 1e-12)
            val mail = sources.single { it.kind == "mail" }
            assertEquals("Consulting invoice", mail.mailSubject)
            assertEquals("billing@example.test", mail.mailFrom)
            assertEquals("2026-01-04T10:00:00+00:00", mail.mailDate)
            assertEquals("thread-invoice", mail.mailThread)

            val mailOnly = index.search(vector("invoice"), scope = "mail")
            assertEquals(1, mailOnly.size)
            assertEquals("/fixture/Mail/invoice.eml", mailOnly[0].path)
            val documentsOnly = index.search(vector("invoice"), scope = "document")
            assertEquals(4, documentsOnly.size)
            assertTrue(documentsOnly.none { it.kind == "mail" })

            val lease = index.find("Kaution")
            assertEquals(1, lease.size)
            assertEquals("/fixture/documents/Wohnung/Mietvertrag.pdf", lease[0].path)
            assertEquals("L", lease[0].route)
            assertTrue(lease[0].text.contains("Kaution"))
            assertNull(lease[0].mailSubject)

            val invoice = index.find("INV-2026-042")
            assertEquals(1, invoice.size)
            assertEquals("mail", invoice[0].kind)
            assertEquals("M", invoice[0].route)
            assertEquals("billing@example.test", invoice[0].mailFrom)

            val amount = index.find("1.234,56")
            assertEquals(1, amount.size)
            assertEquals(2, amount[0].page)
            assertThrows(IllegalArgumentException::class.java) { index.find("AND") }
        }
    }

    @Test
    fun invalidImportLeavesExistingPrivateIndexIntact() {
        asset("ragu-fixture.db").use { importer.import(it) }
        val before = importer.databaseFile.readBytes()

        assertThrows(RaguIndexFormatException::class.java) {
            importer.import(ByteArrayInputStream("broken index".toByteArray()))
        }

        assertTrue(importer.databaseFile.readBytes().contentEquals(before))
        assertFalse(directory.listFiles()!!.any { it.name.endsWith(".tmp") })
        importer.open().use { index ->
            assertEquals(4, index.metadata().documents)
        }
        assertTrue(importer.delete())
        assertTrue(importer.delete())
    }

    private fun vector(name: String): FloatArray {
        val values = fixture.getJSONObject("vectors").getJSONObject(name)
        val vector = FloatArray(fixture.getInt("dimensions"))
        val keys = values.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            vector[key.toInt()] = values.getDouble(key).toFloat()
        }
        return vector
    }

    private fun asset(name: String): InputStream =
        instrumentation.context.assets.open(name)
}
