package org.kadr.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerUrlTest {
    private fun ok(raw: String): ServerUrl.Address {
        val result = ServerUrl.normalize(raw)
        assertTrue("expected Ok for '$raw', got $result", result is ServerUrl.Result.Ok)
        return (result as ServerUrl.Result.Ok).address
    }

    private fun error(raw: String): ServerUrl.Error {
        val result = ServerUrl.normalize(raw)
        assertTrue("expected Invalid for '$raw', got $result", result is ServerUrl.Result.Invalid)
        return (result as ServerUrl.Result.Invalid).error
    }

    @Test
    fun addsHttpSchemePortAndRootPath() {
        val address = ok(" 192.168.1.10:8791 ")
        assertEquals("http://192.168.1.10:8791/", address.url)
        assertEquals("http", address.scheme)
        assertEquals("192.168.1.10", address.host)
        assertEquals(8791, address.port)
        assertEquals("192.168.1.10:8791", address.authority)
    }

    @Test
    fun keepsHttpsAndDefaultPort() {
        val address = ok("HTTPS://Kadr.local/")
        assertEquals("https://kadr.local/", address.url)
        assertEquals("https", address.scheme)
        assertEquals("kadr.local", address.host)
        assertEquals(443, address.port)
        assertEquals("kadr.local", address.authority)
    }

    @Test
    fun acceptsIndexAndNormalizesRemoteTrailingSlash() {
        assertEquals("http://10.0.0.2:8791/index.html", ok("http://10.0.0.2:8791/index.html").url)
        assertEquals("http://10.0.0.2:8791/remote", ok("http://10.0.0.2:8791/remote/").url)
        assertEquals("http://10.0.0.2:8791/remote", ok("10.0.0.2:8791/remote").url)
    }

    @Test
    fun supportsIpv6Loopback() {
        val address = ok("http://[::1]:8791")
        assertEquals("http://[::1]:8791/", address.url)
        assertEquals("[::1]", address.host)
        assertEquals("[::1]:8791", address.authority)
    }

    @Test
    fun rejectsEmptyMalformedAndBadPorts() {
        assertEquals(ServerUrl.Error.EMPTY, error("   "))
        assertEquals(ServerUrl.Error.MALFORMED, error("http://"))
        assertEquals(ServerUrl.Error.MALFORMED, error("http://host:abc/"))
        assertEquals(ServerUrl.Error.MALFORMED, error("http://host:70000/"))
        assertEquals(ServerUrl.Error.MALFORMED, error("http://bad host:8791/"))
    }

    @Test
    fun rejectsUnsupportedSchemeAndCredentials() {
        assertEquals(ServerUrl.Error.UNSUPPORTED_SCHEME, error("ftp://192.168.1.10:8791/"))
        assertEquals(ServerUrl.Error.UNSUPPORTED_SCHEME, error("javascript://host/"))
        assertEquals(ServerUrl.Error.CREDENTIALS, error("http://user:pass@192.168.1.10:8791/"))
    }

    @Test
    fun rejectsQueryFragmentTvPageAndUnknownPaths() {
        assertEquals(ServerUrl.Error.QUERY_OR_FRAGMENT, error("http://10.0.0.2:8791/?x=1"))
        assertEquals(ServerUrl.Error.QUERY_OR_FRAGMENT, error("http://10.0.0.2:8791/#hash"))
        assertEquals(ServerUrl.Error.TV_PAGE, error("http://10.0.0.2:8791/tv"))
        assertEquals(ServerUrl.Error.TV_PAGE, error("http://10.0.0.2:8791/tv/health"))
        assertEquals(ServerUrl.Error.UNSUPPORTED_PATH, error("http://10.0.0.2:8791/api/health"))
        assertEquals(ServerUrl.Error.UNSUPPORTED_PATH, error("http://10.0.0.2:8791/api/cast/status"))
    }
}
