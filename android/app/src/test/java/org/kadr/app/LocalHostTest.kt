package org.kadr.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocalHostTest {
    private fun config(
        remoteEnabled: Boolean = true,
        remotePort: Int = 8791,
        tmdbToken: String? = null,
    ) = LocalHost.Config(
        port = 8788,
        remoteEnabled = remoteEnabled,
        remotePort = remotePort,
        tmdbToken = tmdbToken,
        dataDir = "/data/user/0/org.kadr.app/files",
        dbPath = "/data/user/0/org.kadr.app/files/kadr.db",
        uiPath = "/data/user/0/org.kadr.app/files/ui/index.html",
        pluginsDir = "/data/user/0/org.kadr.app/files/plugins",
    )

    @Test
    fun buildsServeArguments() {
        assertEquals(
            listOf(
                "serve",
                "--port", "8788",
                "--db", "/data/user/0/org.kadr.app/files/kadr.db",
                "--ui", "/data/user/0/org.kadr.app/files/ui/index.html",
            ),
            LocalHost.args(config()),
        )
    }

    @Test
    fun envEnablesLanGatewayAndUsesBundledPlugins() {
        val base = mapOf(
            "PATH" to "/system/bin",
            "LD_LIBRARY_PATH" to "/data/app/lib",
            "SC_PLUGINS_DIR" to "D:/kadr/plugins",
            "SC_SOURCES_DEV_LOOPBACK" to "0",
            "SC_HOST_PLATFORM" to "windows",
            "SC_TMDB_KEY" to "pc-key",
            "SC_TMDB_TOKEN" to "pc-token",
            "SC_OPENSUBTITLES_KEY" to "pc-os",
        )
        val env = LocalHost.env(base, config())
        assertEquals("/system/bin", env["PATH"])
        assertEquals("/data/app/lib", env["LD_LIBRARY_PATH"])
        // PC-side values are replaced by the on-device plugin folder and loopback switch.
        assertEquals("/data/user/0/org.kadr.app/files/plugins", env["SC_PLUGINS_DIR"])
        assertEquals("1", env["SC_SOURCES_DEV_LOOPBACK"])
        assertEquals("android", env["SC_HOST_PLATFORM"])
        assertNull(env["SC_TMDB_KEY"])
        assertNull(env["SC_TMDB_TOKEN"])
        assertNull(env["SC_OPENSUBTITLES_KEY"])
        assertEquals("1", env["SC_REMOTE_ENABLED"])
        assertEquals("8791", env["SC_REMOTE_PORT"])
        assertEquals("0.0.0.0", env["SC_REMOTE_BIND"])
        assertEquals("/data/user/0/org.kadr.app/files", env["SC_DATA_DIR"])
        assertEquals("/data/user/0/org.kadr.app/files/kadr.db", env["SC_DB"])
    }

    @Test
    fun buildsResolverArgumentsAndHealthUrl() {
        assertEquals(
            listOf("--port", "8790", "--host", "127.0.0.1"),
            LocalHost.resolverArgs(),
        )
        assertEquals("http://127.0.0.1:8790/health", LocalHost.resolverHealthUrl())
        assertEquals(8790, LocalHost.RESOLVER_PORT)
    }

    @Test
    fun envDisablesGatewayAndPassesUserTmdbTokenOnly() {
        val off = LocalHost.env(emptyMap(), config(remoteEnabled = false, remotePort = 8795))
        assertEquals("0", off["SC_REMOTE_ENABLED"])
        assertEquals("8795", off["SC_REMOTE_PORT"])
        assertNull(off["SC_REMOTE_BIND"])

        val withToken = LocalHost.env(emptyMap(), config(tmdbToken = "  user-token  "))
        assertEquals("user-token", withToken["SC_TMDB_TOKEN"])

        val blankToken = LocalHost.env(mapOf("SC_TMDB_TOKEN" to "stale"), config(tmdbToken = "   "))
        assertNull(blankToken["SC_TMDB_TOKEN"])
    }

    @Test
    fun validatesPorts() {
        assertTrue(LocalHost.isValidPort("8791"))
        assertTrue(LocalHost.isValidPort(" 1024 "))
        assertFalse(LocalHost.isValidPort("80"))
        assertFalse(LocalHost.isValidPort("65536"))
        assertFalse(LocalHost.isValidPort("abc"))
        assertFalse(LocalHost.isValidPort(null))
        assertEquals(8791, LocalHost.parsePort("8791", 8791))
        assertEquals(8788, LocalHost.parsePort("22", 8788))
        assertEquals(8788, LocalHost.parsePort("", 8788))
    }

    @Test
    fun buildsLoopbackAndGatewayUrls() {
        assertEquals("http://127.0.0.1:8788/api/health", LocalHost.healthUrl(8788))
        assertEquals("http://127.0.0.1:8788/", LocalHost.localUrl(8788))
        assertEquals("http://192.168.1.7:8791/", LocalHost.gatewayUrl("192.168.1.7", 8791))

        val address = LocalHost.loopbackAddress(8788)
        assertEquals("http://127.0.0.1:8788/", address.url)
        assertEquals("127.0.0.1:8788", address.authority)
        assertTrue(ServerUrl.normalize(address.url) is ServerUrl.Result.Ok)
    }

    @Test
    fun directTvUrlUsesNumericLanIpAndOptionalMdnsAliasIsSeparate() {
        // Working TV address: always the direct numeric LAN IP, which does not
        // depend on mDNS/`.local` resolution on the TV, phone or router.
        assertEquals("http://192.168.178.53:8791/tv", LocalHost.directTvUrl("192.168.178.53", 8791))
        assertEquals("http://192.168.178.26:8791/tv", LocalHost.directTvUrl("192.168.178.26", 8791))
        assertFalse(LocalHost.directTvUrl("192.168.178.53", 8791).contains(".local"))
        // Optional mDNS alias stays available for TVs that understand it, but
        // it is not the primary address and is never derived from a hostname.
        assertEquals("http://kadr.local:8791/tv", LocalHost.stableTvUrl("192.168.178.53", 8791))
    }

    @Test
    fun clipsLogTail() {
        val log = (1..30).joinToString("\n") { "line $it" }
        val tail = LocalHost.logTail(log, maxLines = 3)
        assertEquals("line 28\nline 29\nline 30", tail)
        assertEquals("", LocalHost.logTail("  \n\n"))
        assertEquals("abc…", LocalHost.logTail("abcdef", maxLines = 5, maxLineLength = 3))
    }
}
