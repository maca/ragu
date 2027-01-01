package com.pocketpalai.ragu

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.provider.DocumentsContract
import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowContentResolver

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class RaguSafResolverTest {
    private lateinit var context: Context
    private lateinit var databaseFile: File
    private lateinit var documentPaths: RaguDocumentPaths

    @Before
    fun setUp() {
        context = RuntimeEnvironment.getApplication()
        databaseFile = File.createTempFile("ragu-saf-", ".db")
        SQLiteDatabase.openOrCreateDatabase(databaseFile, null).use { database ->
            database.execSQL("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)")
            database.execSQL(
                "CREATE TABLE paths(path TEXT PRIMARY KEY, hash TEXT, origin TEXT, gone INTEGER)",
            )
            database.execSQL(
                "CREATE TABLE document_paths(path TEXT PRIMARY KEY, root TEXT, relative TEXT)",
            )
            database.execSQL(
                "INSERT INTO meta VALUES('document_roots', ?)",
                arrayOf("[\"/fixture/documents\"]"),
            )
            insertPath(database, "/fixture/documents/Impuestos/Renta-2024.pdf", "scan", null)
            insertPath(database, "/fixture/documents/Other/Notes.pdf", "scan", null)
            insertPath(database, "/fixture/documents/Gone.pdf", "scan", 123)
            insertPath(database, "/fixture/Mail/invoice.eml", "mail", null)
            database.execSQL(
                "INSERT INTO document_paths VALUES(?, ?, ?)",
                arrayOf(
                    "/fixture/documents/Impuestos/Renta-2024.pdf",
                    "/fixture/documents",
                    "Impuestos/Renta-2024.pdf",
                ),
            )
            database.execSQL(
                "INSERT INTO document_paths VALUES(?, ?, ?)",
                arrayOf(
                    "/fixture/documents/Other/Notes.pdf",
                    "/fixture/documents",
                    "Other/Notes.pdf",
                ),
            )
            database.execSQL(
                "INSERT INTO document_paths VALUES(?, ?, ?)",
                arrayOf(
                    "/fixture/Mail/invoice.eml",
                    "/fixture/Mail",
                    "invoice.eml",
                ),
            )
        }
        documentPaths = RaguDocumentPaths(databaseFile)
    }

    @After
    fun tearDown() {
        databaseFile.delete()
    }

    @Test
    fun candidatesMapIndexedPathToRelativeRootNameAndFilename() {
        assertEquals(
            listOf(
                "Impuestos/Renta-2024.pdf",
                "documents/Impuestos/Renta-2024.pdf",
                "Renta-2024.pdf",
            ),
            documentPaths.candidates("/fixture/documents/Impuestos/Renta-2024.pdf"),
        )
        assertTrue(documentPaths.isScanPath("/fixture/documents/Impuestos/Renta-2024.pdf"))
        assertFalse(documentPaths.isScanPath("/fixture/Mail/invoice.eml"))
        assertFalse(documentPaths.isScanPath("/fixture/documents/Gone.pdf"))
    }

    @Test
    fun findLooksUpFilenamesAndPathsWithoutMailOrRemovedDocuments() {
        val byFilename = documentPaths.find("renta-2024.PDF", 10)
        assertEquals(1, byFilename.size)
        assertEquals("Renta-2024.pdf", byFilename[0].name)
        assertEquals("Impuestos/Renta-2024.pdf", byFilename[0].relativePath)

        val byPath = documentPaths.find("other/notes", 10)
        assertEquals(1, byPath.size)
        assertEquals("/fixture/documents/Other/Notes.pdf", byPath[0].path)

        assertEquals(1, documentPaths.find("pdf", 1).size)
        assertTrue(documentPaths.find("invoice", 10).isEmpty())
        assertTrue(documentPaths.find("Gone", 10).isEmpty())
        assertTrue(documentPaths.find("", 10).isEmpty())
    }

    @Test
    fun resolverWalksTheSafTreeAndOpensTheMappedDocument() {
        ShadowContentResolver.registerProviderInternal(AUTHORITY, FakeTreeProvider())
        val resolver = RaguSafResolver(context) { databaseFile }
        val treeUri = Uri.parse("content://$AUTHORITY/tree/primary%3ADocuments")

        val folder = resolver.setFolder(treeUri)
        assertEquals("Documents", folder.name)
        assertEquals(treeUri.toString(), resolver.currentFolder()?.uri)

        val document = resolver.resolveDocument(
            "/fixture/documents/Impuestos/Renta-2024.pdf",
        )
        assertEquals("/fixture/documents/Impuestos/Renta-2024.pdf", document.path)
        assertEquals("Impuestos/Renta-2024.pdf", document.relativePath)
        assertEquals("Renta-2024.pdf", document.name)
        assertEquals("application/pdf", document.mimeType)
        assertEquals(
            "content://$AUTHORITY/tree/primary%3ADocuments/document/primary%3ADocuments%2FImpuestos%2FRenta-2024.pdf",
            document.uri.toString(),
        )

        val matches = resolver.findDocuments("renta", 5)
        assertEquals(1, matches.size)
        assertEquals("Renta-2024.pdf", matches[0].name)
        assertNotNull(matches[0].uri)
        assertTrue(matches[0].uri!!.toString().contains("Renta-2024.pdf"))

        resolver.clearFolder()
        assertNull(resolver.currentFolder())
    }

    @Test
    fun resolverReportsMissingFolderAndUnopenableSources() {
        ShadowContentResolver.registerProviderInternal(AUTHORITY, FakeTreeProvider())
        val resolver = RaguSafResolver(context) { databaseFile }

        val unopenable = assertThrows(RaguSafException::class.java) {
            resolver.resolveDocument("/fixture/Mail/invoice.eml")
        }
        assertEquals("RAGU_SAF_NOT_A_FILE", unopenable.code)

        val noFolder = assertThrows(RaguSafException::class.java) {
            resolver.resolveDocument("/fixture/documents/Impuestos/Renta-2024.pdf")
        }
        assertEquals("RAGU_SAF_NO_FOLDER", noFolder.code)
    }

    private fun insertPath(
        database: SQLiteDatabase,
        path: String,
        origin: String,
        gone: Int?,
    ) {
        database.execSQL(
            "INSERT INTO paths VALUES(?, ?, ?, ?)",
            arrayOf<Any?>(path, "hash-${path.hashCode()}", origin, gone),
        )
    }

    private class FakeTreeProvider : ContentProvider() {
        private val children = mapOf(
            "primary:Documents" to listOf(
                Child("primary:Documents/Impuestos", "Impuestos", DocumentsContract.Document.MIME_TYPE_DIR),
                Child("primary:Documents/Other", "Other", DocumentsContract.Document.MIME_TYPE_DIR),
            ),
            "primary:Documents/Impuestos" to listOf(
                Child(
                    "primary:Documents/Impuestos/Renta-2024.pdf",
                    "Renta-2024.pdf",
                    "application/pdf",
                ),
            ),
            "primary:Documents/Other" to listOf(
                Child("primary:Documents/Other/Notes.pdf", "Notes.pdf", "application/pdf"),
            ),
        )

        override fun onCreate(): Boolean = true

        override fun query(
            uri: Uri,
            projection: Array<out String>?,
            selection: String?,
            selectionArgs: Array<out String>?,
            sortOrder: String?,
        ): Cursor? {
            val segments = uri.pathSegments
            if (segments.size >= 5 && segments[0] == "tree" && segments.last() == "children") {
                val parentId = segments[3]
                val columns = projection ?: arrayOf(
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                )
                val cursor = MatrixCursor(columns)
                for (child in children[parentId] ?: emptyList()) {
                    cursor.addRow(
                        columns.map { column ->
                            when (column) {
                                DocumentsContract.Document.COLUMN_DOCUMENT_ID -> child.id
                                DocumentsContract.Document.COLUMN_DISPLAY_NAME -> child.name
                                DocumentsContract.Document.COLUMN_MIME_TYPE -> child.mimeType
                                else -> null
                            }
                        }.toTypedArray(),
                    )
                }
                return cursor
            }
            if (segments.size >= 4 && segments[0] == "tree" && segments[2] == "document") {
                val documentId = segments[3]
                val name = when (documentId) {
                    "primary:Documents" -> "Documents"
                    else -> documentId.substringAfterLast('/')
                }
                val columns = projection ?: arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
                val cursor = MatrixCursor(columns)
                cursor.addRow(
                    columns.map { column ->
                        if (column == DocumentsContract.Document.COLUMN_DISPLAY_NAME) name else null
                    }.toTypedArray(),
                )
                return cursor
            }
            return null
        }

        override fun getType(uri: Uri): String? = null
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
        override fun update(
            uri: Uri,
            values: ContentValues?,
            selection: String?,
            selectionArgs: Array<out String>?,
        ): Int = 0

        private data class Child(val id: String, val name: String, val mimeType: String)
    }

    private companion object {
        const val AUTHORITY = "com.pocketpalai.ragu.tree"
    }
}
