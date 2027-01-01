package com.pocketpalai.ragu

import kotlin.math.sqrt

object RaguVector {
    fun quantize(vector: FloatArray): ByteArray {
        require(vector.size == RAGU_VECTOR_DIMENSIONS) {
            "expected $RAGU_VECTOR_DIMENSIONS dimensions, got ${vector.size}"
        }
        var peak = 0.0
        for (value in vector) {
            val magnitude = kotlin.math.abs(value.toDouble())
            if (magnitude > peak) peak = magnitude
        }
        val scale = if (peak > 0.0) 127.0 / peak else 1.0
        return ByteArray(vector.size) { index ->
            Math.rint(vector[index].toDouble() * scale).coerceIn(-127.0, 127.0).toInt().toByte()
        }
    }

    fun cosineSimilarity(left: ByteArray, right: ByteArray): Double {
        require(left.size == right.size) { "vector lengths differ: ${left.size} != ${right.size}" }
        var dot = 0
        var leftNorm = 0
        var rightNorm = 0
        for (index in left.indices) {
            val a = left[index].toInt()
            val b = right[index].toInt()
            dot += a * b
            leftNorm += a * a
            rightNorm += b * b
        }
        if (leftNorm == 0 || rightNorm == 0) return 0.0
        return dot.toDouble() / (sqrt(leftNorm.toDouble()) * sqrt(rightNorm.toDouble()))
    }
}
