package org.kadr.app

/**
 * Pure (JVM-testable) description of the on-device KADR host: arguments,
 * environment and URLs for the bundled Rust `sc serve` binary.
 *
 * The Rust host listens on 127.0.0.1 only; the optional LAN gateway is a
 * second listener started by `sc serve` itself (SC_REMOTE_*) and proxied to
 * the loopback port, so the phone UI and the TV/remote in Wi-Fi share one DB.
 */
object LocalHost {
    const val DEFAULT_PORT = 8788
    const val DEFAULT_REMOTE_PORT = 8791
    const val MIN_PORT = 1024
    const val MAX_PORT = 65535

    /** Port the bundled ua-resolver listens on (plugins point at 127.0.0.1:8790). */
    const val RESOLVER_PORT = 8790

    data class Config(
        val port: Int,
        val remoteEnabled: Boolean,
        val remotePort: Int,
        val tmdbToken: String?,
        val dataDir: String,
        val dbPath: String,
        val uiPath: String,
        val pluginsDir: String,
    )

    fun parsePort(raw: String?, fallback: Int): Int {
        val port = raw?.trim()?.toIntOrNull() ?: return fallback
        return if (port in MIN_PORT..MAX_PORT) port else fallback
    }

    fun isValidPort(raw: String?): Boolean {
        val port = raw?.trim()?.toIntOrNull() ?: return false
        return port in MIN_PORT..MAX_PORT
    }

    /** Arguments passed to the native executable (`libsc.so`). */
    fun args(config: Config): List<String> = listOf(
        "serve",
        "--port",
        config.port.toString(),
        "--db",
        config.dbPath,
        "--ui",
        config.uiPath,
    )

    /** Arguments passed to the native ua-resolver executable (libua_resolver.so). */
    fun resolverArgs(port: Int = RESOLVER_PORT): List<String> = listOf(
        "--port",
        port.toString(),
        "--host",
        "127.0.0.1",
    )

    /**
     * Environment for the child process. Inherited variables are kept (linker
     * and Android runtime need them), except PC-side plugin/dev switches and
     * any inherited TMDB/OpenSubtitles credentials; the host then gets its own
     * bundled plugin folder, the loopback dev switch (the resolver lives on
     * 127.0.0.1) and the effective TMDB token (user setting or build default).
     */
    fun env(base: Map<String, String>, config: Config): Map<String, String> {
        val env = LinkedHashMap(base)
        env.keys.removeAll(
            setOf(
                "SC_PLUGINS_DIR",
                "SC_SOURCES_DEV_LOOPBACK",
                "SC_HOST_PLATFORM",
                "SC_TMDB_KEY",
                "SC_TMDB_TOKEN",
                "SC_DB",
                "SC_DATA_DIR",
                "SC_OPENSUBTITLES_KEY",
                "SC_OPENSUBTITLES_USER",
                "SC_OPENSUBTITLES_PASSWORD",
            )
        )
        env["SC_DATA_DIR"] = config.dataDir
        env["SC_DB"] = config.dbPath
        env["HOME"] = config.dataDir
        env["TMPDIR"] = config.dataDir
        env["SC_PLUGINS_DIR"] = config.pluginsDir
        env["SC_SOURCES_DEV_LOOPBACK"] = "1"
        env["SC_HOST_PLATFORM"] = "android"
        env["SC_REMOTE_ENABLED"] = if (config.remoteEnabled) "1" else "0"
        env["SC_REMOTE_PORT"] = config.remotePort.toString()
        if (config.remoteEnabled) env["SC_REMOTE_BIND"] = "0.0.0.0"
        val token = config.tmdbToken?.trim().orEmpty()
        if (token.isNotEmpty()) env["SC_TMDB_TOKEN"] = token
        return env
    }

    fun healthUrl(port: Int): String = "http://127.0.0.1:$port/api/health"

    fun resolverHealthUrl(port: Int = RESOLVER_PORT): String = "http://127.0.0.1:$port/health"

    fun localUrl(port: Int): String = "http://127.0.0.1:$port/"

    fun gatewayUrl(ip: String, port: Int): String = "http://$ip:$port/"

    /**
     * Optional shared alias served by the Rust mDNS responder. It is only a
     * convenience for TVs that understand multicast DNS; the primary address
     * shown to the user must always be [directTvUrl], because many phones,
     * TVs and routers cannot resolve `.local` names reliably.
     */
    const val MDNS_NAME = "kadr.local"

    /** Optional mDNS alias URL (`kadr.local`). Not used as the primary address. */
    fun stableTvUrl(ip: String?, port: Int): String =
        if (ip != null) "http://$MDNS_NAME:$port/tv" else "http://$ip:$port/tv"

    /** Working direct-IP URL for the TV: no DNS, mDNS or hostname lookup needed. */
    fun directTvUrl(ip: String, port: Int): String = "http://$ip:$port/tv"

    fun loopbackAddress(port: Int): ServerUrl.Address = ServerUrl.Address(
        url = localUrl(port),
        scheme = "http",
        host = "127.0.0.1",
        port = port,
        authority = "127.0.0.1:$port",
    )

    /** Last [maxLines] non-blank lines of a process log, clipped per line. */
    fun logTail(log: String, maxLines: Int = 16, maxLineLength: Int = 240): String {
        if (log.isBlank()) return ""
        return log.lines()
            .map { it.trimEnd() }
            .filter { it.isNotBlank() }
            .takeLast(maxLines)
            .joinToString("\n") { line ->
                if (line.length > maxLineLength) line.take(maxLineLength) + "…" else line
            }
    }
}
