package com.pocketpalai.ragu

import android.database.sqlite.SQLiteDatabase
import java.io.File
import java.io.InputStream
import kotlin.math.sqrt
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class RaguIndexTest {
    private lateinit var fixtureFile: File
    private lateinit var index: RaguIndex
    private val fixture: JSONObject by lazy { fixtureJson() }

    @Before
    fun setUp() {
        fixtureFile = copyFixture()
        index = RaguIndex.open(fixtureFile)
    }

    @After
    fun tearDown() {
        index.close()
        fixtureFile.delete()
    }

    @Test
    fun metadataMatchesFixture() {
        val metadata = index.metadata()
        assertEquals("Qwen3-VL-Embedding-8B-8bit-mlx", metadata.embedder)
        assertEquals("android-1", metadata.layout)
        assertEquals(4096, metadata.vectorDimensions)
        assertEquals(4, metadata.documents)
        assertEquals(5, metadata.pages)
    }

    @Test
    fun fixtureQuestionsReturnTheirDocumentFirst() {
        val queries = fixture.getJSONArray("queries")
        for (position in 0 until queries.length()) {
            val query = queries.getJSONObject(position)
            val sources = index.search(vector(query.getString("vector")))
            assertTrue(query.getString("id"), sources.isNotEmpty())
            assertEquals(query.getString("id"), query.getString("expected_path"), sources.first().path)
            assertEquals(1.0, sources.first().score, 1e-9)
        }
    }

    @Test
    fun searchGroupsPagesByDocumentAndReportsStructuredFields() {
        val sources = index.search(vector("tax"))
        assertEquals(5, sources.size)

        val first = sources[0]
        assertEquals(RENTA_HASH, first.hash)
        assertEquals(RENTA_PATH, first.path)
        assertEquals("document", first.kind)
        assertEquals(1, first.page)
        assertEquals("L", first.route)
        assertEquals(1.0, first.score, 0.0)
        assertTrue(first.text.contains("Impuesto sobre la Renta"))
        assertNull(first.mailSubject)
        assertNull(first.mailFrom)
        assertNull(first.mailDate)
        assertNull(first.mailThread)

        val second = sources[1]
        assertEquals(RENTA_HASH, second.hash)
        assertEquals(RENTA_PATH, second.path)
        assertEquals(2, second.page)
        assertEquals("L", second.route)
        assertTrue(second.text.contains("1.234,56 EUR"))
        val expectedSecond = 127.0 / sqrt(127.0 * 127.0 + 7.0 * 7.0)
        assertEquals(expectedSecond, second.score, 1e-12)

        val mail = sources.single { it.kind == "mail" }
        assertEquals(MAIL_HASH, mail.hash)
        assertEquals(MAIL_PATH, mail.path)
        assertEquals(1, mail.page)
        assertEquals("M", mail.route)
        assertTrue(mail.text.contains("INV-2026-042"))
        assertEquals("Consulting invoice", mail.mailSubject)
        assertEquals("billing@example.test", mail.mailFrom)
        assertEquals("2026-01-04T10:00:00+00:00", mail.mailDate)
        assertEquals("thread-invoice", mail.mailThread)
    }

    @Test
    fun searchHonorsScopes() {
        val mailOnly = index.search(vector("invoice"), scope = "mail")
        assertEquals(1, mailOnly.size)
        assertEquals(MAIL_PATH, mailOnly[0].path)
        assertEquals("mail", mailOnly[0].kind)

        val mailByOtherVector = index.search(vector("lease"), scope = "mail")
        assertEquals(1, mailByOtherVector.size)
        assertEquals(MAIL_PATH, mailByOtherVector[0].path)
        assertEquals(0.0, mailByOtherVector[0].score, 1e-12)

        val documentsOnly = index.search(vector("invoice"), scope = "document")
        assertEquals(4, documentsOnly.size)
        assertTrue(documentsOnly.none { it.kind == "mail" || it.path == MAIL_PATH })
        assertEquals(
            setOf(RENTA_PATH, LEASE_PATH, OTHER_PATH),
            documentsOnly.map { it.path }.toSet(),
        )
    }

    @Test
    fun balancedSearchKeepsDocumentsVisibleAlongsideMail() {
        val sources = index.search(vector("invoice"), scope = "balanced", documents = 2, pages = 2)
        assertEquals(2, sources.size)
        assertEquals("document", sources[0].kind)
        assertEquals("mail", sources[1].kind)
        assertEquals(MAIL_PATH, sources[1].path)
    }

    @Test
    fun searchCapsDocumentsAndPages() {
        val singleDocument = index.search(vector("tax"), documents = 1)
        assertEquals(2, singleDocument.size)
        assertTrue(singleDocument.all { it.hash == RENTA_HASH })
        assertEquals(listOf(1, 2), singleDocument.map { it.page })

        val onePagePerDocument = index.search(vector("tax"), pages = 1)
        assertEquals(4, onePagePerDocument.size)
        assertEquals(RENTA_PATH, onePagePerDocument[0].path)
        assertEquals(1, onePagePerDocument[0].page)
        assertTrue(onePagePerDocument.none { it.hash == RENTA_HASH && it.page == 2 })
        assertEquals(
            setOf(RENTA_PATH, LEASE_PATH, MAIL_PATH, OTHER_PATH),
            onePagePerDocument.map { it.path }.toSet(),
        )
    }

    @Test
    fun searchRejectsWrongDimensionAndUnknownScope() {
        assertThrows(IllegalArgumentException::class.java) {
            index.search(FloatArray(17))
        }
        assertThrows(IllegalArgumentException::class.java) {
            index.search(vector("tax"), scope = "drafts")
        }
    }

    @Test
    fun findReturnsStructuredExactMatches() {
        val lease = index.find("Kaution")
        assertEquals(1, lease.size)
        val leaseSource = lease[0]
        assertEquals(LEASE_HASH, leaseSource.hash)
        assertEquals(LEASE_PATH, leaseSource.path)
        assertEquals("document", leaseSource.kind)
        assertEquals(1, leaseSource.page)
        assertEquals("L", leaseSource.route)
        assertTrue(leaseSource.text.contains("Kaution: 1.500,00 EUR"))
        assertTrue(leaseSource.score > 0.0)
        assertNull(leaseSource.mailSubject)

        val invoice = index.find("INV-2026-042")
        assertEquals(1, invoice.size)
        val invoiceSource = invoice[0]
        assertEquals(MAIL_HASH, invoiceSource.hash)
        assertEquals(MAIL_PATH, invoiceSource.path)
        assertEquals("mail", invoiceSource.kind)
        assertEquals("M", invoiceSource.route)
        assertTrue(invoiceSource.text.contains("Total due: EUR 240.00"))
        assertEquals("Consulting invoice", invoiceSource.mailSubject)
        assertEquals("billing@example.test", invoiceSource.mailFrom)
        assertEquals("2026-01-04T10:00:00+00:00", invoiceSource.mailDate)
        assertEquals("thread-invoice", invoiceSource.mailThread)

        val amount = index.find("1.234,56")
        assertEquals(1, amount.size)
        assertEquals(RENTA_PATH, amount[0].path)
        assertEquals(2, amount[0].page)

        val limited = index.find("EUR", limit = 2)
        assertEquals(2, limited.size)
        assertTrue(index.find("Kaution", limit = 0).isEmpty())
    }

    @Test
    fun findRejectsBadExpressionsAndMissingHitsReturnEmpty() {
        assertThrows(IllegalArgumentException::class.java) { index.find("AND") }
        assertThrows(IllegalArgumentException::class.java) { index.find("\"") }
        assertTrue(index.find("nonexistentword").isEmpty())
    }

    @Test
    fun validationRejectsLayoutEncodingAndDimensionMismatches() {
        val wrongLayout = mutatedFixture { db ->
            db.execSQL("UPDATE meta SET value = 'desktop-1' WHERE key = 'layout'")
        }
        val layoutError = assertThrows(RaguIndexFormatException::class.java) {
            RaguIndex.open(wrongLayout)
        }
        assertTrue(layoutError.message!!.contains("layout"))
        wrongLayout.delete()

        val wrongEncoding = mutatedFixture { db ->
            db.execSQL("UPDATE meta SET value = 'float' WHERE key = 'vectors'")
        }
        val encodingError = assertThrows(RaguIndexFormatException::class.java) {
            RaguIndex.open(wrongEncoding)
        }
        assertTrue(encodingError.message!!.contains("vector encoding"))
        wrongEncoding.delete()

        val wrongDimensions = mutatedFixture { db ->
            db.execSQL("UPDATE page_vectors SET embedding = zeroblob(4095) WHERE rowid = 1")
        }
        val dimensionError = assertThrows(RaguIndexFormatException::class.java) {
            RaguIndex.open(wrongDimensions)
        }
        assertTrue(dimensionError.message!!.contains("4096"))
        wrongDimensions.delete()

        val missingMetadata = mutatedFixture { db ->
            db.execSQL("DELETE FROM meta WHERE key = 'embedder'")
        }
        assertThrows(RaguIndexFormatException::class.java) { RaguIndex.open(missingMetadata) }
        missingMetadata.delete()
    }

    @Test
    fun openAndCloseLifecycleIsValidatedAndIdempotent() {
        assertThrows(RaguIndexFormatException::class.java) {
            RaguIndex.open(File(fixtureFile.parentFile, "missing.db"))
        }
        index.close()
        index.close()
        assertThrows(IllegalStateException::class.java) { index.metadata() }
    }

    private fun mutatedFixture(block: (SQLiteDatabase) -> Unit): File {
        val file = copyFixture()
        val database = SQLiteDatabase.openDatabase(
            file.absolutePath,
            null,
            SQLiteDatabase.OPEN_READWRITE,
        )
        try {
            block(database)
        } finally {
            database.close()
        }
        return file
    }

    private fun fixtureJson(): JSONObject =
        resource("fixture.json").bufferedReader().use { JSONObject(it.readText()) }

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

    private fun copyFixture(): File {
        val file = File.createTempFile("ragu-fixture-", ".db")
        resource("ragu-fixture-host.db").use { input ->
            file.outputStream().use { output -> input.copyTo(output) }
        }
        return file
    }

    private fun resource(name: String): InputStream =
        RaguIndexTest::class.java.classLoader!!.getResourceAsStream(name)
            ?: error("missing test resource: $name")

    private companion object {
        const val RENTA_HASH = "9314fe80449ba6d48b15ef76e5e1c69ba21cc4f22a390556c68e1b6aa9c70691"
        const val LEASE_HASH = "25e02cfd2d3a7101fc12201c1519835742f19850d04f28243b452e599d5add8a"
        const val MAIL_HASH = "b5ec0c9ccaaad7768ea9def82a47770849fcbb76cfed362f418f73746b07599f"
        const val OTHER_HASH = "1c55d9b826e8dfa994370e306ae8dc2e849f3e003381dc848a0b95f782c0c0e3"
        const val RENTA_PATH = "/fixture/documents/Impuestos/Renta-2024.pdf"
        const val LEASE_PATH = "/fixture/documents/Wohnung/Mietvertrag.pdf"
        const val MAIL_PATH = "/fixture/Mail/invoice.eml"
        const val OTHER_PATH = "/fixture/documents/Other/Notes.pdf"
    }
}
