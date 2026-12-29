package org.kadr.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class UpdateManifestTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private val validSha = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    private fun ok(json: String): UpdateManifest {
        val result = UpdateManifest.parse(json)
        assertTrue("expected Ok, got $result", result is UpdateManifest.ParseResult.Ok)
        return (result as UpdateManifest.ParseResult.Ok).manifest
    }

    private fun invalid(json: String): String {
        val result = UpdateManifest.parse(json)
        assertTrue("expected Invalid, got $result", result is UpdateManifest.ParseResult.Invalid)
        return (result as UpdateManifest.ParseResult.Invalid).reason
    }

    @Test
    fun parsesFullManifestWithCyrillicAndEscapes() {
        val json = """
            {
              "versionCode": 3,
              "versionName": "1.2.0",
              "apkUrl": "https://kadr-app.pages.dev/kadr.apk",
              "sha256": "$validSha",
              "minVersionCode": 1,
              "notes": "Локальный хост и обновления.\n\"Кавычки\" и слэш: \/",
              "extra": {"nested": [1, true, null, "x"]}
            }
        """.trimIndent()
        val m = ok(json)
        assertEquals(3, m.versionCode)
        assertEquals("1.2.0", m.versionName)
        assertEquals("https://kadr-app.pages.dev/kadr.apk", m.apkUrl)
        assertEquals(validSha, m.sha256)
        assertEquals(1, m.minVersionCode)
        assertEquals("Локальный хост и обновления.\n\"Кавычки\" и слэш: /", m.notes)
    }

    @Test
    fun parsesMinimalManifestAndUnicodeEscapes() {
        val m = ok(
            """{"versionCode":7,"versionName":"2.0","apkUrl":"https://example.test/a.apk","sha256":"${validSha.uppercase()}","notes":"\u041e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435"}"""
        )
        assertEquals(7, m.versionCode)
        assertEquals("Обновление", m.notes)
        assertEquals(0, m.minVersionCode)
        assertEquals(validSha, m.sha256)
    }

    @Test
    fun rejectsInvalidManifests() {
        val base = """"versionCode":3,"versionName":"1.2.0","apkUrl":"https://kadr-app.pages.dev/kadr.apk","sha256":"$validSha""""
        assertTrue(invalid("not json").isNotBlank())
        assertTrue(invalid("[]").isNotBlank())
        assertTrue(invalid("{$base} trailing").isNotBlank())
        assertTrue(invalid("""{"versionName":"1.2.0","apkUrl":"https://x/a.apk","sha256":"$validSha"}""").contains("versionCode"))
        assertTrue(invalid("""{"versionCode":0,"versionName":"1","apkUrl":"https://x/a.apk","sha256":"$validSha"}""").contains("versionCode"))
        assertTrue(invalid("""{"versionCode":"3","versionName":"1","apkUrl":"https://x/a.apk","sha256":"$validSha"}""").contains("versionCode"))
        assertTrue(invalid("""{"versionCode":3,"apkUrl":"https://x/a.apk","sha256":"$validSha"}""").contains("versionName"))
        assertTrue(invalid("""{"versionCode":3,"versionName":"1","apkUrl":"http://x/a.apk","sha256":"$validSha"}""").contains("https"))
        assertTrue(invalid("""{"versionCode":3,"versionName":"1","apkUrl":"https://x/a.apk","sha256":"abc"}""").contains("sha256"))
        assertTrue(invalid("""{"versionCode":3,"versionName":"1","apkUrl":"https://x/a.apk","sha256":"$validSha","minVersionCode":-1}""").contains("minVersionCode"))
        assertTrue(invalid("""{"versionCode":3,"versionName":"1","apkUrl":"https://x/a.apk","sha256":"$validSha","minVersionCode":"1"}""").contains("minVersionCode"))
        assertTrue(invalid("""{"versionCode":3,"versionName":"1","apkUrl":"https://x/a.apk","sha256":"$validSha","notes":}""").isNotBlank())
    }

    @Test
    fun defaultManifestUrlIsHttps() {
        assertEquals("https://kadr-app-a2i.pages.dev/latest.json", UpdateManifest.DEFAULT_MANIFEST_URL)
        assertTrue(UpdateManifest.DEFAULT_MANIFEST_URL.startsWith("https://"))
    }

    @Test
    fun comparesVersionCodes() {
        val m = UpdateManifest(3, "1.2.0", "https://kadr-app.pages.dev/kadr.apk", validSha, minVersionCode = 2)
        // Old 1.0.0 (versionCode 1) sees versionCode 3 as an update.
        assertTrue(m.isNewerThan(1))
        assertTrue(m.isNewerThan(2))
        assertFalse(m.isNewerThan(3))
        assertFalse(m.isNewerThan(4))
        assertTrue(m.isRequiredFor(1))
        assertFalse(m.isRequiredFor(2))
        assertFalse(UpdateManifest(3, "1.2.0", "https://x/a.apk", validSha).isRequiredFor(1))
    }

    @Test
    fun validatesAndMatchesSha256() {
        val file = tempFolder.newFile("abc.bin")
        file.writeBytes("abc".toByteArray())
        assertEquals(validSha, UpdateCrypto.sha256Hex("abc".toByteArray()))
        assertEquals(validSha, UpdateCrypto.sha256Hex(file))
        assertTrue(UpdateCrypto.isValidSha256(validSha))
        assertTrue(UpdateCrypto.isValidSha256(validSha.uppercase()))
        assertFalse(UpdateCrypto.isValidSha256("abc"))
        assertFalse(UpdateCrypto.isValidSha256(validSha.dropLast(1) + "g"))
        assertTrue(UpdateCrypto.matchesSha256(file, validSha))
        assertTrue(UpdateCrypto.matchesSha256(file, validSha.uppercase()))
        assertFalse(UpdateCrypto.matchesSha256(file, "0".repeat(64)))
        assertFalse(UpdateCrypto.matchesSha256(file, "not-a-hash"))
        file.writeBytes("abd".toByteArray())
        assertFalse(UpdateCrypto.matchesSha256(file, validSha))
    }
}
