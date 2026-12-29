package org.kadr.app

import java.io.File
import java.io.InputStream
import java.security.MessageDigest

/**
 * Update manifest (`latest.json`) published next to the APK.
 *
 * Schema:
 * {
 *   "versionCode": 3,
 *   "versionName": "1.2.0",
 *   "apkUrl": "https://kadr-app.pages.dev/kadr.apk",
 *   "sha256": "<64 hex>",
 *   "minVersionCode": 0,
 *   "notes": "what changed"
 * }
 *
 * Pure Kotlin (no Android imports) so parsing, version comparison and SHA-256
 * checks are covered by plain JVM unit tests.
 */
data class UpdateManifest(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val sha256: String,
    val notes: String = "",
    val minVersionCode: Int = 0,
) {
    /** True when this manifest describes a build newer than [installedVersionCode]. */
    fun isNewerThan(installedVersionCode: Int): Boolean = versionCode > installedVersionCode

    /** Mandatory update when the installed build is below [minVersionCode]. */
    fun isRequiredFor(installedVersionCode: Int): Boolean =
        minVersionCode > 0 && installedVersionCode < minVersionCode

    sealed interface ParseResult {
        data class Ok(val manifest: UpdateManifest) : ParseResult
        data class Invalid(val reason: String) : ParseResult
    }

    companion object {
        // Cloudflare Pages assigned kadr-app-a2i.pages.dev to the kadr-app project
        // (the bare kadr-app.pages.dev name belongs to a different owner).
        const val DEFAULT_MANIFEST_URL = "https://kadr-app-a2i.pages.dev/latest.json"
        const val MAX_MANIFEST_BYTES = 64 * 1024

        fun parse(json: String): ParseResult {
            val obj: Map<String, Any?>
            try {
                obj = MiniJson.parseObject(json)
            } catch (e: IllegalArgumentException) {
                return ParseResult.Invalid("Некорректный JSON манифеста: ${e.message}")
            }

            val rawCode = obj["versionCode"] as? Long
                ?: return ParseResult.Invalid("В манифесте нет целого versionCode.")
            if (rawCode !in 1..Int.MAX_VALUE.toLong()) {
                return ParseResult.Invalid("versionCode в манифесте вне допустимого диапазона.")
            }
            val versionName = (obj["versionName"] as? String)?.trim().orEmpty()
            if (versionName.isEmpty()) return ParseResult.Invalid("В манифесте нет versionName.")

            val apkUrl = (obj["apkUrl"] as? String)?.trim().orEmpty()
            if (!apkUrl.startsWith("https://", ignoreCase = true) || apkUrl.length <= "https://".length) {
                return ParseResult.Invalid("Ссылка на APK должна начинаться с https://.")
            }

            val sha256 = (obj["sha256"] as? String)?.trim().orEmpty()
            if (!UpdateCrypto.isValidSha256(sha256)) {
                return ParseResult.Invalid("sha256 в манифесте должен состоять из 64 шестнадцатеричных символов.")
            }

            val notes = (obj["notes"] as? String).orEmpty().trim()
            val rawMin = obj["minVersionCode"]
            val minVersionCode = when (rawMin) {
                null -> 0
                is Long -> {
                    if (rawMin !in 0..Int.MAX_VALUE.toLong()) {
                        return ParseResult.Invalid("minVersionCode в манифесте вне допустимого диапазона.")
                    }
                    rawMin.toInt()
                }
                else -> return ParseResult.Invalid("minVersionCode в манифесте должен быть целым числом.")
            }

            return ParseResult.Ok(
                UpdateManifest(
                    versionCode = rawCode.toInt(),
                    versionName = versionName,
                    apkUrl = apkUrl,
                    sha256 = sha256.lowercase(),
                    notes = notes,
                    minVersionCode = minVersionCode,
                )
            )
        }
    }
}

/** SHA-256 helpers shared by the updater and its JVM tests. */
object UpdateCrypto {
    fun isValidSha256(value: String): Boolean {
        val v = value.trim()
        return v.length == 64 && v.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }
    }

    fun sha256Hex(bytes: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(bytes))

    fun sha256Hex(input: InputStream): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(16 * 1024)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (read > 0) digest.update(buffer, 0, read)
        }
        return hex(digest.digest())
    }

    fun sha256Hex(file: File): String = file.inputStream().use { sha256Hex(it) }

    fun matchesSha256(file: File, expected: String): Boolean {
        if (!isValidSha256(expected)) return false
        return constantTimeEquals(sha256Hex(file), expected.trim().lowercase())
    }

    fun constantTimeEquals(a: String, b: String): Boolean =
        MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))

    private fun hex(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        val digits = "0123456789abcdef"
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xff
            out[i * 2] = digits[v ushr 4]
            out[i * 2 + 1] = digits[v and 0x0f]
        }
        return String(out)
    }
}

/**
 * Minimal strict JSON reader for the flat manifest object (plus nested values,
 * which are parsed generically and ignored by [UpdateManifest.parse]). Avoids
 * Android's org.json so unit tests run on a plain JVM without extra deps.
 */
internal object MiniJson {
    fun parseObject(text: String): Map<String, Any?> {
        val parser = Parser(text)
        parser.skipWhitespace()
        val value = parser.readValue()
        parser.skipWhitespace()
        if (!parser.atEnd()) throw IllegalArgumentException("лишние символы после JSON-объекта")
        @Suppress("UNCHECKED_CAST")
        return value as? Map<String, Any?>
            ?: throw IllegalArgumentException("ожидался JSON-объект")
    }

    private class Parser(private val source: String) {
        private var pos = 0

        fun atEnd(): Boolean = pos >= source.length

        fun skipWhitespace() {
            while (pos < source.length) {
                val c = source[pos]
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') pos++ else break
            }
        }

        private fun error(message: String): Nothing =
            throw IllegalArgumentException("$message (позиция $pos)")

        private fun expect(c: Char) {
            if (pos >= source.length) error("неожиданный конец JSON")
            if (source[pos] != c) error("ожидался символ '$c'")
            pos++
        }

        fun readValue(): Any? {
            if (atEnd()) error("неожиданный конец JSON")
            return when (val c = source[pos]) {
                '{' -> readObject()
                '[' -> readArray()
                '"' -> readString()
                't' -> readLiteral("true", true)
                'f' -> readLiteral("false", false)
                'n' -> readLiteral("null", null)
                else -> if (c == '-' || c in '0'..'9') readNumber() else error("неожиданный символ '$c'")
            }
        }

        private fun readObject(): Map<String, Any?> {
            expect('{')
            val map = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (pos < source.length && source[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWhitespace()
                if (atEnd() || source[pos] != '"') error("ожидалось имя поля")
                val key = readString()
                skipWhitespace()
                expect(':')
                skipWhitespace()
                map[key] = readValue()
                skipWhitespace()
                if (atEnd()) error("незакрытый JSON-объект")
                when (val c = source[pos]) {
                    ',' -> pos++
                    '}' -> { pos++; return map }
                    else -> error("ожидалась ',' или '}': найдено '$c'")
                }
            }
        }

        private fun readArray(): List<Any?> {
            expect('[')
            val list = ArrayList<Any?>()
            skipWhitespace()
            if (pos < source.length && source[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                skipWhitespace()
                list.add(readValue())
                skipWhitespace()
                if (atEnd()) error("незакрытый JSON-массив")
                when (val c = source[pos]) {
                    ',' -> pos++
                    ']' -> { pos++; return list }
                    else -> error("ожидалась ',' или ']': найдено '$c'")
                }
            }
        }

        private fun readString(): String {
            expect('"')
            val sb = StringBuilder()
            while (true) {
                if (atEnd()) error("незакрытая строка")
                when (val c = source[pos++]) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        if (atEnd()) error("незавершённая escape-последовательность")
                        when (val e = source[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > source.length) error("неполный \\u-код")
                                val hex = source.substring(pos, pos + 4)
                                val code = hex.toIntOrNull(16) ?: error("некорректный \\u-код")
                                sb.append(code.toChar())
                                pos += 4
                            }
                            else -> error("неизвестная escape-последовательность '\\$e'")
                        }
                    }
                    else -> {
                        if (c < ' ') error("управляющий символ в строке")
                        sb.append(c)
                    }
                }
            }
        }

        private fun readLiteral(word: String, value: Any?): Any? {
            if (!source.startsWith(word, pos)) error("ожидалось '$word'")
            pos += word.length
            return value
        }

        private fun readNumber(): Any {
            val start = pos
            if (pos < source.length && source[pos] == '-') pos++
            while (pos < source.length && source[pos] in '0'..'9') pos++
            var floating = false
            if (pos < source.length && source[pos] == '.') {
                floating = true
                pos++
                while (pos < source.length && source[pos] in '0'..'9') pos++
            }
            if (pos < source.length && (source[pos] == 'e' || source[pos] == 'E')) {
                floating = true
                pos++
                if (pos < source.length && (source[pos] == '+' || source[pos] == '-')) pos++
                while (pos < source.length && source[pos] in '0'..'9') pos++
            }
            val raw = source.substring(start, pos)
            if (raw.isEmpty() || raw == "-") error("некорректное число")
            return if (floating) raw.toDoubleOrNull() ?: error("некорректное число") else raw.toLongOrNull() ?: error("некорректное число")
        }
    }
}
