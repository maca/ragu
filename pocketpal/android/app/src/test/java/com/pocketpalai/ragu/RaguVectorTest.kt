package com.pocketpalai.ragu

import kotlin.math.sqrt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class RaguVectorTest {
    private fun sparse(vararg entries: Pair<Int, Float>): FloatArray =
        FloatArray(RAGU_VECTOR_DIMENSIONS).also { vector ->
            for ((index, value) in entries) vector[index] = value
        }

    @Test
    fun quantizeMatchesFixtureSparseVectors() {
        val tax = RaguVector.quantize(sparse(0 to 1.0f))
        assertEquals(127, tax[0].toInt())
        for (index in 1 until tax.size) assertEquals(0, tax[index].toInt())

        val taxSecond = RaguVector.quantize(sparse(0 to 0.95f, 3 to 0.05f))
        assertEquals(127, taxSecond[0].toInt())
        assertEquals(7, taxSecond[3].toInt())
        assertEquals(0, taxSecond[1].toInt())

        val lease = RaguVector.quantize(sparse(1 to 1.0f))
        assertEquals(127, lease[1].toInt())
        assertEquals(0, lease[0].toInt())
    }

    @Test
    fun cosineSimilarityMatchesFixtureArithmetic() {
        val tax = RaguVector.quantize(sparse(0 to 1.0f))
        val taxSecond = RaguVector.quantize(sparse(0 to 0.95f, 3 to 0.05f))
        val lease = RaguVector.quantize(sparse(1 to 1.0f))
        val invoice = RaguVector.quantize(sparse(2 to 1.0f))
        val other = RaguVector.quantize(sparse(3 to 1.0f))

        assertEquals(1.0, RaguVector.cosineSimilarity(tax, tax), 0.0)
        assertEquals(1.0, RaguVector.cosineSimilarity(invoice, invoice), 0.0)
        val second = 127.0 / sqrt(127.0 * 127.0 + 7.0 * 7.0)
        assertEquals(second, RaguVector.cosineSimilarity(tax, taxSecond), 1e-12)
        assertEquals(0.0, RaguVector.cosineSimilarity(tax, lease), 0.0)
        assertEquals(7.0 / sqrt(127.0 * 127.0 + 7.0 * 7.0), RaguVector.cosineSimilarity(other, taxSecond), 1e-12)
    }

    @Test
    fun emptyAndNegativeVectorsQuantizeWithinInt8Range() {
        val zero = RaguVector.quantize(sparse())
        for (value in zero) assertEquals(0, value.toInt())
        assertEquals(0.0, RaguVector.cosineSimilarity(zero, zero), 0.0)

        val negative = RaguVector.quantize(sparse(7 to -0.5f, 9 to 0.25f))
        assertEquals(-127, negative[7].toInt())
        assertEquals(64, negative[9].toInt())
        assertEquals(0, negative[0].toInt())
    }

    @Test
    fun rejectsWrongDimensionsAndMismatchedLengths() {
        assertThrows(IllegalArgumentException::class.java) {
            RaguVector.quantize(FloatArray(RAGU_VECTOR_DIMENSIONS - 1))
        }
        assertThrows(IllegalArgumentException::class.java) {
            RaguVector.cosineSimilarity(ByteArray(3), ByteArray(4))
        }
    }
}
