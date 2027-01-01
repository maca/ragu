package com.pocketpalai.ragu

import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import java.io.File
import java.util.Locale
import java.util.PriorityQueue

class SqliteRaguIndex private constructor(
    private val database: SQLiteDatabase,
    private val cachedMetadata: RaguIndexMetadata,
) : RaguIndex {
    private var closed = false

    @Synchronized
    override fun metadata(): RaguIndexMetadata {
        checkOpen()
        return cachedMetadata
    }

    @Synchronized
    override fun search(vector: FloatArray, scope: String, documents: Int, pages: Int): List<RaguSource> {
        checkOpen()
        require(vector.size == RAGU_VECTOR_DIMENSIONS) {
            "expected $RAGU_VECTOR_DIMENSIONS dimensions, got ${vector.size}"
        }
        require(scope == "all" || scope == "balanced" || scope == "document" || scope == "mail") {
            "unknown search scope: $scope"
        }
        require(documents >= 0) { "documents must not be negative" }
        require(pages >= 0) { "pages must not be negative" }
        if (documents == 0 || pages == 0) return emptyList()

        val queryVector = RaguVector.quantize(vector)
        val catalog = loadCatalog()
        val hits = nearestPages(queryVector, scope, catalog)
        val grouped = groupHits(hits, documents, pages)
        return buildSources(grouped, catalog)
    }

    @Synchronized
    override fun find(query: String, limit: Int): List<RaguSource> {
        checkOpen()
        require(limit >= 0) { "limit must not be negative" }
        if (limit == 0) return emptyList()
        val expression = ftsExpression(query)
        return try {
            findWithFts(expression, limit)
        } catch (error: SQLiteException) {
            if (isFtsUnavailable(error)) {
                findWithScan(expression, limit)
            } else {
                throw IllegalArgumentException("bad search expression: ${error.message}", error)
            }
        }
    }

    private fun findWithFts(expression: String, limit: Int): List<RaguSource> {
        val sql = """
            WITH matches AS (
                SELECT t.hash AS hash, t.page AS page, t.route AS route, t.text AS text,
                       texts_fts.rank AS rank,
                       (SELECT l.path FROM located l WHERE l.hash = t.hash
                        ORDER BY CASE WHEN l.gone IS NULL THEN 0 ELSE 1 END,
                                 CASE WHEN l.origin = 'scan' THEN 0 ELSE 1 END,
                                 l.path LIMIT 1) AS path,
                       CASE WHEN d.kind = 'mail' THEN 'mail'
                            WHEN EXISTS (SELECT 1 FROM paths f WHERE f.hash = t.hash AND f.origin = 'scan') THEN 'document'
                            WHEN EXISTS (SELECT 1 FROM parts c WHERE c.hash = t.hash) THEN 'attachment'
                            ELSE 'document' END AS label,
                       CASE WHEN d.kind = 'mail' THEN m.subject ELSE NULL END AS subject,
                       CASE WHEN d.kind = 'mail' THEN m.sender ELSE NULL END AS sender,
                       CASE WHEN d.kind = 'mail' THEN m.sent ELSE NULL END AS sent,
                       CASE WHEN d.kind = 'mail' THEN m.thread ELSE NULL END AS thread
                FROM texts_fts
                JOIN texts t ON t.rowid = texts_fts.rowid
                LEFT JOIN documents d ON d.hash = t.hash
                LEFT JOIN mails m ON m.hash = t.hash
                WHERE texts_fts MATCH ?
            )
            SELECT hash, page, route, text, rank, path, label, subject, sender, sent, thread
            FROM matches
            WHERE path IS NOT NULL
            ORDER BY rank, hash, page
            LIMIT $limit
        """.trimIndent()
        database.rawQuery(sql, arrayOf(expression)).use { cursor ->
            val results = ArrayList<RaguSource>()
            val hashIndex = cursor.getColumnIndexOrThrow("hash")
            val pageIndex = cursor.getColumnIndexOrThrow("page")
            val routeIndex = cursor.getColumnIndexOrThrow("route")
            val textIndex = cursor.getColumnIndexOrThrow("text")
            val rankIndex = cursor.getColumnIndexOrThrow("rank")
            val pathIndex = cursor.getColumnIndexOrThrow("path")
            val labelIndex = cursor.getColumnIndexOrThrow("label")
            val subjectIndex = cursor.getColumnIndexOrThrow("subject")
            val senderIndex = cursor.getColumnIndexOrThrow("sender")
            val sentIndex = cursor.getColumnIndexOrThrow("sent")
            val threadIndex = cursor.getColumnIndexOrThrow("thread")
            while (cursor.moveToNext()) {
                val hash = cursor.getString(hashIndex) ?: continue
                val path = cursor.getString(pathIndex) ?: continue
                val rank = cursor.getDouble(rankIndex)
                results += RaguSource(
                    hash = hash,
                    path = path,
                    kind = cursor.getString(labelIndex) ?: "document",
                    page = cursor.getInt(pageIndex),
                    score = if (rank.isNaN()) 0.0 else -rank,
                    route = cursor.getString(routeIndex) ?: "",
                    text = cursor.getString(textIndex) ?: "",
                    mailSubject = cursor.nullableString(subjectIndex),
                    mailFrom = cursor.nullableString(senderIndex),
                    mailDate = cursor.nullableString(sentIndex),
                    mailThread = cursor.nullableString(threadIndex),
                )
            }
            return results
        }
    }

    private fun findWithScan(expression: String, limit: Int): List<RaguSource> {
        val matcher = RaguTextQuery.parse(expression)
        val sql = """
            WITH hits AS (
                SELECT t.hash AS hash, t.page AS page, t.route AS route, t.text AS text,
                       t.plain AS plain,
                       (SELECT l.path FROM located l WHERE l.hash = t.hash
                        ORDER BY CASE WHEN l.gone IS NULL THEN 0 ELSE 1 END,
                                 CASE WHEN l.origin = 'scan' THEN 0 ELSE 1 END,
                                 l.path LIMIT 1) AS path,
                       CASE WHEN d.kind = 'mail' THEN 'mail'
                            WHEN EXISTS (SELECT 1 FROM paths f WHERE f.hash = t.hash AND f.origin = 'scan') THEN 'document'
                            WHEN EXISTS (SELECT 1 FROM parts c WHERE c.hash = t.hash) THEN 'attachment'
                            ELSE 'document' END AS label,
                       CASE WHEN d.kind = 'mail' THEN m.subject ELSE NULL END AS subject,
                       CASE WHEN d.kind = 'mail' THEN m.sender ELSE NULL END AS sender,
                       CASE WHEN d.kind = 'mail' THEN m.sent ELSE NULL END AS sent,
                       CASE WHEN d.kind = 'mail' THEN m.thread ELSE NULL END AS thread
                FROM texts t
                LEFT JOIN documents d ON d.hash = t.hash
                LEFT JOIN mails m ON m.hash = t.hash
            )
            SELECT hash, page, route, text, plain, path, label, subject, sender, sent, thread
            FROM hits
            WHERE path IS NOT NULL
        """.trimIndent()
        val scored = ArrayList<Pair<RaguSource, Double>>()
        database.rawQuery(sql, null).use { cursor ->
            val hashIndex = cursor.getColumnIndexOrThrow("hash")
            val pageIndex = cursor.getColumnIndexOrThrow("page")
            val routeIndex = cursor.getColumnIndexOrThrow("route")
            val textIndex = cursor.getColumnIndexOrThrow("text")
            val plainIndex = cursor.getColumnIndexOrThrow("plain")
            val pathIndex = cursor.getColumnIndexOrThrow("path")
            val labelIndex = cursor.getColumnIndexOrThrow("label")
            val subjectIndex = cursor.getColumnIndexOrThrow("subject")
            val senderIndex = cursor.getColumnIndexOrThrow("sender")
            val sentIndex = cursor.getColumnIndexOrThrow("sent")
            val threadIndex = cursor.getColumnIndexOrThrow("thread")
            while (cursor.moveToNext()) {
                val hash = cursor.getString(hashIndex) ?: continue
                val path = cursor.getString(pathIndex) ?: continue
                val score = matcher.score(cursor.getString(plainIndex) ?: "")
                if (score < 0.0) continue
                scored += RaguSource(
                    hash = hash,
                    path = path,
                    kind = cursor.getString(labelIndex) ?: "document",
                    page = cursor.getInt(pageIndex),
                    score = score,
                    route = cursor.getString(routeIndex) ?: "",
                    text = cursor.getString(textIndex) ?: "",
                    mailSubject = cursor.nullableString(subjectIndex),
                    mailFrom = cursor.nullableString(senderIndex),
                    mailDate = cursor.nullableString(sentIndex),
                    mailThread = cursor.nullableString(threadIndex),
                ) to score
            }
        }
        scored.sortWith(compareByDescending<Pair<RaguSource, Double>> { it.second }
            .thenBy { it.first.hash }
            .thenBy { it.first.page })
        return scored.take(limit).map { it.first }
    }

    private fun isFtsUnavailable(error: SQLiteException): Boolean {
        val message = error.message?.lowercase(Locale.ROOT) ?: return false
        return message.contains("no such module: fts5") || message.contains("no such table: texts_fts")
    }

    @Synchronized
    override fun close() {
        if (!closed) {
            closed = true
            database.close()
        }
    }

    private fun checkOpen() {
        check(!closed) { "index is closed" }
    }

    private fun loadCatalog(): Map<String, LocatedDocument> {
        val sql = """
            SELECT l.hash AS hash, l.path AS path, d.kind AS document_kind,
                   CASE WHEN d.kind = 'mail' THEN 'mail'
                        WHEN EXISTS (SELECT 1 FROM paths f WHERE f.hash = l.hash AND f.origin = 'scan') THEN 'document'
                        WHEN EXISTS (SELECT 1 FROM parts c WHERE c.hash = l.hash) THEN 'attachment'
                        ELSE 'document' END AS label,
                   CASE WHEN EXISTS (SELECT 1 FROM paths f WHERE f.hash = l.hash AND f.origin = 'scan') THEN 1 ELSE 0 END AS filed,
                   CASE WHEN d.kind = 'mail' OR EXISTS (SELECT 1 FROM parts c WHERE c.hash = l.hash) THEN 1 ELSE 0 END AS mail_side
            FROM located l
            LEFT JOIN documents d ON d.hash = l.hash
            ORDER BY l.hash,
                     CASE WHEN l.gone IS NULL THEN 0 ELSE 1 END,
                     CASE WHEN l.origin = 'scan' THEN 0 ELSE 1 END,
                     l.path
        """.trimIndent()
        val catalog = HashMap<String, LocatedDocument>()
        database.rawQuery(sql, null).use { cursor ->
            val hashIndex = cursor.getColumnIndexOrThrow("hash")
            val pathIndex = cursor.getColumnIndexOrThrow("path")
            val labelIndex = cursor.getColumnIndexOrThrow("label")
            val filedIndex = cursor.getColumnIndexOrThrow("filed")
            val mailSideIndex = cursor.getColumnIndexOrThrow("mail_side")
            while (cursor.moveToNext()) {
                val hash = cursor.getString(hashIndex) ?: continue
                if (catalog.containsKey(hash)) continue
                val path = cursor.getString(pathIndex) ?: continue
                catalog[hash] = LocatedDocument(
                    hash = hash,
                    path = path,
                    kind = cursor.getString(labelIndex) ?: "document",
                    filed = cursor.getInt(filedIndex) != 0,
                    mailSide = cursor.getInt(mailSideIndex) != 0,
                )
            }
        }
        return catalog
    }

    private fun nearestPages(
        queryVector: ByteArray,
        scope: String,
        catalog: Map<String, LocatedDocument>,
    ): List<PageHit> {
        val comparator = Comparator<PageHit> { left, right ->
            val scoreOrder = left.score.compareTo(right.score)
            if (scoreOrder != 0) scoreOrder else right.rowId.compareTo(left.rowId)
        }
        val worstFirst = PriorityQueue(K_MAX, comparator)
        val mailFirst = if (scope == "balanced") PriorityQueue(K_MAX, comparator) else null
        database.rawQuery(
            "SELECT pv.rowid AS rowid, pv.embedding AS embedding, p.hash AS hash, p.page AS page " +
                "FROM page_vectors pv JOIN pages p ON p.id = pv.rowid",
            null,
        ).use { cursor ->
            val rowIdIndex = cursor.getColumnIndexOrThrow("rowid")
            val embeddingIndex = cursor.getColumnIndexOrThrow("embedding")
            val hashIndex = cursor.getColumnIndexOrThrow("hash")
            val pageIndex = cursor.getColumnIndexOrThrow("page")
            while (cursor.moveToNext()) {
                val hash = cursor.getString(hashIndex) ?: continue
                val document = catalog[hash] ?: continue
                if (scope == "document" && !document.filed) continue
                if (scope == "mail" && !document.mailSide) continue
                val embedding = cursor.getBlob(embeddingIndex) ?: continue
                if (embedding.size != RAGU_VECTOR_DIMENSIONS) {
                    throw RaguIndexFormatException(
                        "page vector has ${embedding.size} dimensions, expected $RAGU_VECTOR_DIMENSIONS"
                    )
                }
                val hit = PageHit(
                    rowId = cursor.getLong(rowIdIndex),
                    hash = hash,
                    page = cursor.getInt(pageIndex),
                    score = RaguVector.cosineSimilarity(queryVector, embedding),
                )
                val queue = if (mailFirst != null && document.mailSide) mailFirst else worstFirst
                if (queue.size < K_MAX) {
                    queue.add(hit)
                } else {
                    val worst = queue.peek() ?: continue
                    if (isBetter(hit, worst)) {
                        queue.poll()
                        queue.add(hit)
                    }
                }
            }
        }
        val bestFirst = Comparator<PageHit> { left, right ->
            val scoreOrder = right.score.compareTo(left.score)
            if (scoreOrder != 0) scoreOrder else left.rowId.compareTo(right.rowId)
        }
        val documents = worstFirst.sortedWith(bestFirst)
        if (mailFirst == null) return documents
        val mail = mailFirst.sortedWith(bestFirst)
        val balanced = ArrayList<PageHit>(minOf(K_MAX, documents.size + mail.size))
        var documentIndex = 0
        var mailIndex = 0
        while (balanced.size < K_MAX && (documentIndex < documents.size || mailIndex < mail.size)) {
            if (documentIndex < documents.size) balanced.add(documents[documentIndex++])
            if (balanced.size < K_MAX && mailIndex < mail.size) balanced.add(mail[mailIndex++])
        }
        return balanced
    }

    private fun isBetter(candidate: PageHit, worst: PageHit): Boolean {
        if (candidate.score != worst.score) return candidate.score > worst.score
        return candidate.rowId < worst.rowId
    }

    private fun groupHits(
        hits: List<PageHit>,
        documents: Int,
        pages: Int,
    ): LinkedHashMap<String, MutableList<PageHit>> {
        val limit = effectiveLimit(hits, documents, pages)
        val slice = if (limit >= hits.size) hits else hits.subList(0, limit)
        val grouped = LinkedHashMap<String, MutableList<PageHit>>()
        for ((position, hit) in slice.withIndex()) {
            val existing = grouped[hit.hash]
            if (existing == null) {
                if (grouped.size >= documents) continue
                grouped[hit.hash] = mutableListOf(hit)
            } else if (position < pages) {
                existing.add(hit)
            }
        }
        return grouped
    }

    private fun effectiveLimit(hits: List<PageHit>, documents: Int, pages: Int): Int {
        var limit = pages.coerceAtMost(K_MAX)
        while (true) {
            val end = minOf(limit, hits.size)
            val distinct = HashSet<String>(end)
            for (index in 0 until end) distinct.add(hits[index].hash)
            if (distinct.size >= documents || limit >= K_MAX || limit >= hits.size) return limit
            limit = (limit.toLong() * 4).coerceAtMost(K_MAX.toLong()).toInt()
        }
    }

    private fun buildSources(
        grouped: Map<String, List<PageHit>>,
        catalog: Map<String, LocatedDocument>,
    ): List<RaguSource> {
        val results = ArrayList<RaguSource>()
        for ((hash, pageHits) in grouped) {
            val document = catalog[hash] ?: continue
            val mail = if (document.kind == "mail") loadMail(hash) else null
            for (hit in pageHits) {
                val text = loadText(hash, hit.page)
                results += RaguSource(
                    hash = hash,
                    path = document.path,
                    kind = document.kind,
                    page = hit.page,
                    score = hit.score,
                    route = text?.first ?: "",
                    text = text?.second ?: "",
                    mailSubject = mail?.subject,
                    mailFrom = mail?.from,
                    mailDate = mail?.date,
                    mailThread = mail?.thread,
                )
            }
        }
        return results
    }

    private fun loadText(hash: String, page: Int): Pair<String, String>? =
        database.rawQuery(
            "SELECT route, text FROM texts WHERE hash = ? AND page = ?",
            arrayOf(hash, page.toString()),
        ).use { cursor ->
            if (!cursor.moveToFirst()) return null
            (cursor.getString(0) ?: "") to (cursor.getString(1) ?: "")
        }

    private fun loadMail(hash: String): MailFields? =
        database.rawQuery(
            "SELECT subject, sender, sent, thread FROM mails WHERE hash = ?",
            arrayOf(hash),
        ).use { cursor ->
            if (!cursor.moveToFirst()) return null
            MailFields(
                subject = cursor.nullableString(0),
                from = cursor.nullableString(1),
                date = cursor.nullableString(2),
                thread = cursor.nullableString(3),
            )
        }

    private fun Cursor.nullableString(index: Int): String? =
        if (isNull(index)) null else getString(index)

    private data class LocatedDocument(
        val hash: String,
        val path: String,
        val kind: String,
        val filed: Boolean,
        val mailSide: Boolean,
    )

    private data class PageHit(
        val rowId: Long,
        val hash: String,
        val page: Int,
        val score: Double,
    )

    private data class MailFields(
        val subject: String?,
        val from: String?,
        val date: String?,
        val thread: String?,
    )

    companion object {
        const val K_MAX = 4096

        fun open(file: File): SqliteRaguIndex {
            if (!file.isFile) throw RaguIndexFormatException("index file does not exist: ${file.path}")
            val database = try {
                SQLiteDatabase.openDatabase(file.absolutePath, null, SQLiteDatabase.OPEN_READONLY)
            } catch (error: SQLiteException) {
                throw RaguIndexFormatException("not a readable SQLite index: ${error.message}", error)
            }
            return try {
                val metadata = RaguIndexValidator.validate(database)
                SqliteRaguIndex(database, metadata)
            } catch (error: RaguIndexFormatException) {
                database.close()
                throw error
            } catch (error: SQLiteException) {
                database.close()
                throw RaguIndexFormatException("invalid Ragu index: ${error.message}", error)
            } catch (error: RuntimeException) {
                database.close()
                throw error
            }
        }
    }
}

internal fun ftsExpression(query: String): String {
    val words = ArrayList<String>()
    val word = StringBuilder()
    var quoted = false
    for (character in query + " ") {
        if (character == '"') quoted = !quoted
        if (character.isWhitespace() && !quoted && word.isNotEmpty()) {
            words.add(word.toString())
            word.setLength(0)
        } else {
            word.append(character)
        }
    }
    return words.joinToString(" ") { word ->
        val plain = word.trim('"')
        val quotedWhole = word.startsWith("\"") && word.endsWith("\"") && word.length > 1
        if (quotedWhole || plain.all { it.isLetterOrDigit() || it == '*' }) {
            word
        } else {
            "\"" + word.replace("\"", "\"\"") + "\""
        }
    }
}
