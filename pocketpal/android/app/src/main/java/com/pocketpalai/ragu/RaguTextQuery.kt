package com.pocketpalai.ragu

import java.text.Normalizer
import java.util.Locale

internal class RaguTextQuery private constructor(private val root: Node) {
    fun score(text: String): Double = root.score(tokens(text))

    private sealed class Node {
        abstract fun score(tokens: List<String>): Double
    }

    private class TermNode(
        private val terms: List<String>,
        private val prefixLast: Boolean,
    ) : Node() {
        override fun score(tokens: List<String>): Double {
            if (terms.isEmpty() || terms.size > tokens.size) return NO_MATCH
            var occurrences = 0
            for (start in 0..(tokens.size - terms.size)) {
                var matched = true
                for (offset in terms.indices) {
                    val expected = terms[offset]
                    val actual = tokens[start + offset]
                    val isLast = offset == terms.lastIndex
                    val ok = if (isLast && prefixLast) actual.startsWith(expected) else actual == expected
                    if (!ok) {
                        matched = false
                        break
                    }
                }
                if (matched) occurrences++
            }
            return if (occurrences > 0) occurrences.toDouble() else NO_MATCH
        }
    }

    private class AndNode(private val left: Node, private val right: Node) : Node() {
        override fun score(tokens: List<String>): Double {
            val leftScore = left.score(tokens)
            if (leftScore < 0.0) return NO_MATCH
            val rightScore = right.score(tokens)
            if (rightScore < 0.0) return NO_MATCH
            return leftScore + rightScore
        }
    }

    private class OrNode(private val left: Node, private val right: Node) : Node() {
        override fun score(tokens: List<String>): Double {
            val leftScore = left.score(tokens)
            val rightScore = right.score(tokens)
            if (leftScore < 0.0) return rightScore
            if (rightScore < 0.0) return leftScore
            return maxOf(leftScore, rightScore)
        }
    }

    private class NotNode(private val child: Node) : Node() {
        override fun score(tokens: List<String>): Double =
            if (child.score(tokens) < 0.0) 0.0 else NO_MATCH
    }

    private sealed class Raw {
        data class Phrase(val value: String, val prefixLast: Boolean) : Raw()
        data class Word(val value: String) : Raw()
        data object And : Raw()
        data object Or : Raw()
        data object Not : Raw()
    }

    companion object {
        private const val NO_MATCH = -1.0

        fun parse(expression: String): RaguTextQuery {
            val tokens = rawTokens(expression)
            if (tokens.isEmpty()) throw IllegalArgumentException("empty search expression")
            val parser = Parser(tokens)
            val root = parser.parse()
            return RaguTextQuery(root)
        }

        fun tokens(text: String): List<String> {
            val result = ArrayList<String>()
            val word = StringBuilder()
            for (character in text) {
                if (character.isLetterOrDigit()) {
                    word.append(character)
                } else if (word.isNotEmpty()) {
                    result.add(normalize(word.toString()))
                    word.setLength(0)
                }
            }
            if (word.isNotEmpty()) result.add(normalize(word.toString()))
            return result
        }

        private fun normalize(token: String): String {
            val decomposed = Normalizer.normalize(token, Normalizer.Form.NFKD)
            val folded = StringBuilder(decomposed.length)
            for (character in decomposed) {
                val type = Character.getType(character)
                if (type != Character.NON_SPACING_MARK.toInt()) folded.append(character)
            }
            return folded.toString().lowercase(Locale.ROOT)
        }

        private fun rawTokens(expression: String): List<Raw> {
            val result = ArrayList<Raw>()
            var index = 0
            while (index < expression.length) {
                val character = expression[index]
                if (character.isWhitespace()) {
                    index++
                    continue
                }
                if (character == '"') {
                    index++
                    val value = StringBuilder()
                    var closed = false
                    while (index < expression.length) {
                        val next = expression[index]
                        if (next == '"') {
                            if (index + 1 < expression.length && expression[index + 1] == '"') {
                                value.append('"')
                                index += 2
                            } else {
                                index++
                                closed = true
                                break
                            }
                        } else {
                            value.append(next)
                            index++
                        }
                    }
                    if (!closed) throw IllegalArgumentException("unterminated quoted phrase")
                    var prefixLast = false
                    if (index < expression.length && expression[index] == '*') {
                        prefixLast = true
                        index++
                    }
                    result.add(Raw.Phrase(value.toString(), prefixLast))
                } else {
                    val start = index
                    while (index < expression.length && !expression[index].isWhitespace()) index++
                    val word = expression.substring(start, index)
                    when (word) {
                        "AND" -> result.add(Raw.And)
                        "OR" -> result.add(Raw.Or)
                        "NOT" -> result.add(Raw.Not)
                        else -> result.add(Raw.Word(word))
                    }
                }
            }
            return result
        }

        private class Parser(private val tokens: List<Raw>) {
            private var position = 0

            fun parse(): Node {
                val node = parseOr()
                if (position != tokens.size) throw IllegalArgumentException("unexpected search operator")
                return node
            }

            private fun parseOr(): Node {
                var left = parseAnd()
                while (peek() is Raw.Or) {
                    position++
                    left = OrNode(left, parseAnd())
                }
                return left
            }

            private fun parseAnd(): Node {
                var left = parseNot()
                while (position < tokens.size) {
                    when (peek()) {
                        is Raw.Or -> return left
                        is Raw.And -> {
                            position++
                            left = AndNode(left, parseNot())
                        }
                        else -> left = AndNode(left, parseNot())
                    }
                }
                return left
            }

            private fun parseNot(): Node {
                if (peek() is Raw.Not) {
                    position++
                    return NotNode(parseNot())
                }
                return parsePrimary()
            }

            private fun parsePrimary(): Node {
                val token = peek() ?: throw IllegalArgumentException("missing search term")
                val node = when (token) {
                    is Raw.Word -> {
                        val raw = token.value
                        val stars = raw.count { it == '*' }
                        if (stars > 1 || (stars == 1 && !raw.endsWith("*"))) {
                            throw IllegalArgumentException("misplaced prefix operator")
                        }
                        val prefix = raw.endsWith("*")
                        val value = if (prefix) raw.dropLast(1) else raw
                        val terms = tokens(value)
                        if (terms.isEmpty()) throw IllegalArgumentException("missing search term")
                        TermNode(terms, prefix)
                    }
                    is Raw.Phrase -> TermNode(tokens(token.value), token.prefixLast)
                    is Raw.And, is Raw.Or, is Raw.Not -> throw IllegalArgumentException("unexpected search operator")
                }
                position++
                return node
            }

            private fun peek(): Raw? = tokens.getOrNull(position)
        }
    }
}
