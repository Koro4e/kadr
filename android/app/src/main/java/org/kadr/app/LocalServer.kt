package org.kadr.app

import android.content.Context
import android.content.res.AssetManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.net.wifi.WifiManager
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Proxy
import java.net.ServerSocket
import java.net.URL
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.TimeUnit

/**
 * Owns the bundled Rust host (`libsc.so` next to the extracted native libs,
 * executed as a PIE binary) and the optional bundled ua-resolver
 * (`libua_resolver.so`, 127.0.0.1:8790) for the lifetime of the foreground
 * service.
 *
 * Threading contract:
 *  - [startAndWatch] is blocking and must run on a dedicated worker thread. It
 *    stays in `Process.waitFor()` for the whole server lifetime: the Rust side
 *    sets PR_SET_PDEATHSIG, which fires when the *spawning thread* exits, so
 *    this thread must outlive the child (and it dies with the app process).
 *  - [stop] is non-blocking and safe from the main thread.
 *  - Observers are invoked on the main thread.
 */
object LocalServer {
    sealed interface State {
        data object Stopped : State
        data class Starting(val port: Int, val remotePort: Int?) : State
        data class Running(
            val port: Int,
            val url: String,
            val remotePort: Int?,
            val gatewayUrl: String?,
        ) : State
        data class Failed(val reason: String) : State
    }

    private const val START_TIMEOUT_MS = 30_000L
    private const val RESOLVER_START_TIMEOUT_MS = 15_000L
    private const val HEALTH_INTERVAL_MS = 200L
    private const val MAX_LOG_BYTES = 16 * 1024L
    private const val RESOLVER_BINARY = "libua_resolver.so"

    @Volatile
    var state: State = State.Stopped
        private set

    private val lock = Any()
    private var process: Process? = null
    private var resolver: Process? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var generation = 0
    private var starting = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private val observers = CopyOnWriteArraySet<(State) -> Unit>()

    fun addObserver(observer: (State) -> Unit) {
        observers.add(observer)
        mainHandler.post { observer(state) }
    }

    fun removeObserver(observer: (State) -> Unit) {
        observers.remove(observer)
    }

    private fun publish(newState: State) {
        state = newState
        mainHandler.post { observers.forEach { it(newState) } }
    }

    /**
     * Starts the host if needed and blocks until it stops. Runs the health
     * polling, then waits on the child process so the spawning thread lives as
     * long as the server does.
     */
    fun startAndWatch(context: Context): State {
        val app = context.applicationContext

        val gen: Int
        val port: Int
        val remotePort: Int?
        synchronized(lock) {
            val current = process
            if (current != null && current.isAlive) return state
            if (starting) return state

            val preferredPort = ServerPrefs.localPort(app)
            port = pickFreePort("127.0.0.1", preferredPort, 10) ?: run {
                publish(State.Failed("Нет свободного локального порта (начиная с $preferredPort)."))
                return state
            }
            val wantRemote = ServerPrefs.remoteEnabled(app)
            val preferredRemote = ServerPrefs.remotePort(app)
            remotePort = if (wantRemote) {
                pickFreePort("0.0.0.0", preferredRemote, 10) ?: run {
                    publish(State.Failed("Нет свободного порта для LAN-шлюза (начиная с $preferredRemote)."))
                    return state
                }
            } else {
                null
            }
            starting = true
            gen = ++generation
            // Published under the lock so a concurrent stop() can never be
            // overwritten by a stale Starting state.
            publish(State.Starting(port, remotePort))
        }

        var child: Process? = null
        var resolverProcess: Process? = null
        try {
            val dataDir = app.filesDir
            val ui = prepareUi(app)
            val pluginsDir = preparePlugins(app)
            val exe = File(app.applicationInfo.nativeLibraryDir, "libsc.so")
            if (!exe.isFile) {
                throw IOException(
                    "Ядро libsc.so не найдено для ABI ${Build.SUPPORTED_ABIS.joinToString()}."
                )
            }
            val config = LocalHost.Config(
                port = port,
                remoteEnabled = remotePort != null,
                remotePort = remotePort ?: ServerPrefs.remotePort(app),
                tmdbToken = ServerPrefs.tmdbToken(app),
                dataDir = dataDir.absolutePath,
                dbPath = File(dataDir, "kadr.db").absolutePath,
                uiPath = ui.absolutePath,
                pluginsDir = pluginsDir.absolutePath,
            )
            val logDir = File(dataDir, "logs").apply { mkdirs() }
            val logFile = File(logDir, "server.log")
            logFile.writeText("")

            // Optional bundled resolver (127.0.0.1:8790): start it and wait for
            // /health before the host, so catalog/search requests already see it.
            // It is registered under `lock` right after spawn, so a concurrent
            // stop()/restart cannot leave an orphan holding 127.0.0.1:8790.
            resolverProcess = startResolver(app, dataDir, logDir, gen)
            synchronized(lock) {
                if (gen != generation) return state
            }

            val command = listOf(exe.absolutePath) + LocalHost.args(config)
            val builder = ProcessBuilder(command)
                .directory(dataDir)
                .redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))
            val env = builder.environment()
            val baseEnv = HashMap(env)
            env.clear()
            env.putAll(LocalHost.env(baseEnv, config))

            val p = builder.start()
            child = p
            synchronized(lock) {
                if (gen != generation) {
                    // stop() already cleared `starting` and bumped the generation.
                    terminate(p)
                    stopResolverOwned(resolverProcess)
                    return state
                }
                process = p
            }

            val deadline = SystemClock.elapsedRealtime() + START_TIMEOUT_MS
            var healthy = false
            while (SystemClock.elapsedRealtime() < deadline) {
                if (gen != generation) {
                    stopResolverOwned(resolverProcess)
                    return state
                }
                if (!p.isAlive) {
                    val code = runCatching { p.exitValue() }.getOrDefault(-1)
                    stopResolverOwned(resolverProcess)
                    synchronized(lock) {
                        if (gen == generation) {
                            process = null
                            starting = false
                            publish(State.Failed("Сервер завершился при запуске (код $code)."))
                        }
                    }
                    return state
                }
                if (probeHealth(port)) {
                    healthy = true
                    break
                }
                try {
                    Thread.sleep(HEALTH_INTERVAL_MS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
            }
            if (!healthy) {
                runCatching { p.destroyForcibly() }
                stopResolverOwned(resolverProcess)
                synchronized(lock) {
                    if (gen == generation) {
                        process = null
                        starting = false
                        publish(
                            State.Failed(
                                "Локальный сервер не ответил на /api/health за ${START_TIMEOUT_MS / 1000} с."
                            )
                        )
                    }
                }
                return state
            }

            // Advertise the LAN gateway only after its own /tv/health answers on the
            // selected port: if the side listener failed to bind (for example the
            // port was grabbed between pickFreePort and the Rust bind), the loopback
            // UI must not show a dead TV address. remotePort == null in Running means
            // "local only"; gatewayUrl stays null until a Wi-Fi IPv4 exists, and
            // NativeBridge re-resolves the URL when the network appears later.
            var gatewayReady = false
            if (remotePort != null) {
                val gatewayDeadline = SystemClock.elapsedRealtime() + 2_000L
                while (true) {
                    synchronized(lock) {
                        if (gen != generation) {
                            stopResolverOwned(resolverProcess)
                            return state
                        }
                    }
                    if (probeUrl("http://127.0.0.1:$remotePort/tv/health", 400)) {
                        gatewayReady = true
                        break
                    }
                    if (SystemClock.elapsedRealtime() >= gatewayDeadline) break
                    try {
                        Thread.sleep(100)
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        break
                    }
                }
            }
            val liveRemotePort = if (remotePort != null && gatewayReady) remotePort else null
            val ip = if (liveRemotePort != null) lanIpv4() else null
            val gateway = if (liveRemotePort != null && ip != null) LocalHost.gatewayUrl(ip, liveRemotePort) else null
            // Android drops multicast packets for apps unless a Wi-Fi multicast
            // lock is held. Take it only while the gateway is live so the Rust
            // mDNS responder's `kadr.local` answers reach TVs/phones on the LAN.
            if (liveRemotePort != null && ip != null) acquireMulticast(app)
            synchronized(lock) {
                if (gen != generation) {
                    stopResolverOwned(resolverProcess)
                    return state
                }
                starting = false
                publish(State.Running(port, LocalHost.localUrl(port), liveRemotePort, gateway))
            }

            // Keep this thread (the child's parent thread) alive until the child exits.
            val exitCode = p.waitFor()
            stopResolverOwned(resolverProcess)
            synchronized(lock) {
                if (gen == generation && process === p) {
                    process = null
                    starting = false
                    publish(State.Failed("Сервер неожиданно завершился (код $exitCode)."))
                }
            }
            return state
        } catch (t: Throwable) {
            runCatching { child?.destroyForcibly() }
            stopResolverOwned(resolverProcess)
            synchronized(lock) {
                if (gen == generation) {
                    process = null
                    starting = false
                    publish(State.Failed(t.message ?: t.javaClass.simpleName))
                }
            }
            return state
        }
    }

    /** Stops the host and the optional resolver; safe to call from the main thread. */
    fun stop() {
        val p: Process?
        val r: Process?
        val m: WifiManager.MulticastLock?
        synchronized(lock) {
            generation++
            starting = false
            p = process
            process = null
            r = resolver
            resolver = null
            m = multicastLock
            multicastLock = null
            if (state !is State.Stopped) publish(State.Stopped)
        }
        terminate(p)
        terminate(r)
        runCatching { m?.release() }
    }

    private fun acquireMulticast(context: Context) {
        synchronized(lock) {
            if (multicastLock?.isHeld == true) return
        }
        try {
            val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
            val lock = wifi.createMulticastLock("kadr-mdns").apply { setReferenceCounted(false) }
            lock.acquire()
            synchronized(lock) { multicastLock = lock }
        } catch (_: Throwable) {
            // Best effort: without the lock the responder still works on many
            // devices; the UI still shows the direct IP URL as fallback.
        }
    }

    /** Kills a child process, escalating to SIGKILL after 1.5 s. */
    private fun terminate(p: Process?) {
        if (p == null) return
        runCatching { p.destroy() }
        Thread({
            try {
                if (!p.waitFor(1500, TimeUnit.MILLISECONDS)) p.destroyForcibly()
            } catch (_: InterruptedException) {
                p.destroyForcibly()
            }
        }, "kadr-local-stop").apply { isDaemon = true }.start()
    }

    /**
     * Kills only the given resolver instance and clears the shared slot when it
     * still points at that instance. A worker from an older generation must
     * never kill (or forget) the resolver a newer start has already spawned.
     */
    private fun stopResolverOwned(owner: Process?) {
        if (owner == null) return
        synchronized(lock) {
            if (resolver === owner) resolver = null
        }
        terminate(owner)
    }

    /**
     * Starts the bundled `libua_resolver.so --port 8790 --host 127.0.0.1` and
     * waits for `GET /health`. Returns null (host still starts) when the binary
     * is not bundled in this APK, does not become healthy in time, or this start
     * attempt was superseded by stop()/restart. The process is put into the
     * shared `resolver` slot immediately after spawn, still under `lock`, so
     * stop() can always kill it while it is starting.
     */
    private fun startResolver(app: Context, dataDir: File, logDir: File, gen: Int): Process? {
        val logFile = File(logDir, "resolver.log")
        logFile.writeText("")
        val exe = File(app.applicationInfo.nativeLibraryDir, RESOLVER_BINARY)
        if (!exe.isFile) {
            logFile.appendText(
                "ua-resolver: $RESOLVER_BINARY не упакован в APK; пропускаю " +
                    "(плагины, которым нужен 127.0.0.1:${LocalHost.RESOLVER_PORT}, будут недоступны).\n"
            )
            return null
        }
        var spawned: Process? = null
        return try {
            val builder = ProcessBuilder(listOf(exe.absolutePath) + LocalHost.resolverArgs())
                .directory(dataDir)
                .redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))
            val p = builder.start()
            spawned = p
            synchronized(lock) {
                if (gen != generation) {
                    // stop() happened between the spawn and registration: never
                    // leave this resolver running outside anybody's ownership.
                    terminate(p)
                    return null
                }
                resolver = p
            }
            val deadline = SystemClock.elapsedRealtime() + RESOLVER_START_TIMEOUT_MS
            var healthy = false
            while (SystemClock.elapsedRealtime() < deadline) {
                val current = synchronized(lock) { gen == generation && resolver === p }
                if (!current || !p.isAlive) break
                if (probeUrl(LocalHost.resolverHealthUrl(), 400)) {
                    healthy = true
                    break
                }
                try {
                    Thread.sleep(HEALTH_INTERVAL_MS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
            }
            val current = synchronized(lock) { gen == generation && resolver === p }
            if (!current) {
                // Superseded by stop()/restart: clean up only our own process,
                // the new generation may already own a healthy resolver.
                stopResolverOwned(p)
                null
            } else if (!healthy) {
                val code = runCatching { p.exitValue() }.getOrNull()
                logFile.appendText(
                    "ua-resolver не ответил на ${LocalHost.resolverHealthUrl()} за " +
                        "${RESOLVER_START_TIMEOUT_MS / 1000} с" +
                        (if (code != null) " (код $code)" else "") + ".\n"
                )
                stopResolverOwned(p)
                null
            } else {
                p
            }
        } catch (t: Throwable) {
            // Never leak a spawned resolver if a later step in this function failed.
            stopResolverOwned(spawned)
            runCatching {
                logFile.appendText("ua-resolver не запустился: ${t.message ?: t.javaClass.simpleName}\n")
            }
            null
        }
    }

    /**
     * Copies the bundled plugin subset from APK assets into filesDir/plugins.
     * Manifests and data files are refreshed on every start; state.json keeps
     * the user's enable flags (new bundled ids are merged in) and
     * sources-config.json is written once, so local edits survive updates.
     */
    private fun preparePlugins(app: Context): File {
        val dir = File(app.filesDir, "plugins").apply { mkdirs() }
        val assets = app.assets
        val bundled = assets.list("plugins").orEmpty()
        if ("state.json" !in bundled) {
            throw IOException("Плагины отсутствуют в APK (assets/plugins).")
        }
        copyAssetTree(assets, "plugins", dir, keepExisting = setOf("state.json"))
        mergeDefaultPluginState(File(dir, "state.json"), assets)
        val sourcesCfg = File(app.filesDir, "sources-config.json")
        if (!sourcesCfg.isFile) {
            val raw = assets.open("sources-config.json").use { it.readBytes() }
            val tmp = File(app.filesDir, "sources-config.json.tmp")
            tmp.writeBytes(raw)
            if (!tmp.renameTo(sourcesCfg)) {
                tmp.copyTo(sourcesCfg, overwrite = true)
                tmp.delete()
            }
        }
        return dir
    }

    private fun copyAssetTree(
        assets: AssetManager,
        source: String,
        dest: File,
        keepExisting: Set<String> = emptySet(),
    ) {
        dest.mkdirs()
        val children = assets.list(source).orEmpty()
        for (name in children) {
            val src = "$source/$name"
            val nested = assets.list(src).orEmpty()
            if (nested.isNotEmpty() || !name.contains('.')) {
                copyAssetTree(assets, src, File(dest, name), keepExisting)
                continue
            }
            val target = File(dest, name)
            if (name in keepExisting && target.isFile && target.length() > 0L) continue
            val tmp = File(dest, "$name.tmp")
            assets.open(src).use { input ->
                tmp.outputStream().use { output -> input.copyTo(output) }
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        }
    }

    /** Adds plugin ids shipped in the APK that are missing from an existing state.json. */
    private fun mergeDefaultPluginState(stateFile: File, assets: AssetManager) {
        if (!stateFile.isFile) return
        try {
            val current = JSONObject(stateFile.readText(Charsets.UTF_8))
            val defaults = JSONObject(assets.open("plugins/state.json").use { it.readBytes().toString(Charsets.UTF_8) })
            val curPlugins = current.optJSONObject("plugins") ?: JSONObject()
            val defPlugins = defaults.optJSONObject("plugins") ?: return
            var changed = false
            val keys = defPlugins.keys()
            while (keys.hasNext()) {
                val id = keys.next()
                if (!curPlugins.has(id)) {
                    curPlugins.put(id, defPlugins.get(id))
                    changed = true
                }
            }
            if (changed) {
                current.put("plugins", curPlugins)
                val tmp = File(stateFile.parentFile, "state.json.tmp")
                tmp.writeText(current.toString(2) + "\n", Charsets.UTF_8)
                if (!tmp.renameTo(stateFile)) {
                    tmp.copyTo(stateFile, overwrite = true)
                    tmp.delete()
                }
            }
        } catch (t: Throwable) {
            // A broken or foreign state.json is left for the host to report.
            File(stateFile.parentFile, "state.json.merge-err.log").appendText(
                "${t.javaClass.simpleName}: ${t.message}\n"
            )
        }
    }

    /** Copies the bundled UI bundle out of APK assets into filesDir/ui. */
    private fun prepareUi(app: Context): File {
        val uiDir = File(app.filesDir, "ui").apply { mkdirs() }
        val assets = app.assets
        val names = assets.list("ui").orEmpty().toSet()
        if ("index.html" !in names) {
            throw IOException("UI-бандл отсутствует в APK (assets/ui/index.html).")
        }
        val optional = setOf("index.html.gz")
        val toCopy = listOf("index.html") + names.filter { it in optional }
        for (name in toCopy) {
            val target = File(uiDir, name)
            val tmp = File(uiDir, "$name.tmp")
            assets.open("ui/$name").use { input ->
                tmp.outputStream().use { output -> input.copyTo(output) }
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        }
        val index = File(uiDir, "index.html")
        if (!index.isFile || index.length() == 0L) {
            throw IOException("Не удалось распаковать UI-бандл из APK.")
        }
        return index
    }

    private fun pickFreePort(host: String, preferred: Int, attempts: Int): Int? {
        val bindAddress = InetAddress.getByName(host)
        for (offset in 0 until attempts) {
            val port = preferred + offset
            if (port > 65535) break
            val socket = ServerSocket()
            try {
                socket.reuseAddress = true
                socket.bind(InetSocketAddress(bindAddress, port))
                return port
            } catch (_: Exception) {
                // busy, try the next one
            } finally {
                runCatching { socket.close() }
            }
        }
        return null
    }

    private fun probeHealth(port: Int): Boolean = probeUrl(LocalHost.healthUrl(port), 400)

    private fun probeUrl(url: String, timeoutMs: Int): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.useCaches = false
            conn.requestMethod = "GET"
            val code = conn.responseCode
            if (code == 200) {
                conn.inputStream.use { it.readBytes() }
                true
            } else {
                runCatching { conn.errorStream?.close() }
                false
            }
        } catch (_: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }

    /** Best-effort Wi-Fi/Ethernet IPv4 of this phone for the LAN gateway URL. */
    fun lanIpv4(): String? {
        var fallback: String? = null
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            for (nif in interfaces) {
                if (!nif.isUp || nif.isLoopback) continue
                val name = nif.name.orEmpty()
                if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("tun") ||
                    name.startsWith("p2p") || name.startsWith("dummy")
                ) {
                    continue
                }
                for (addr in nif.inetAddresses) {
                    if (addr !is Inet4Address || addr.isLoopbackAddress || addr.isLinkLocalAddress) continue
                    val host = addr.hostAddress ?: continue
                    if (name.startsWith("wlan") || name.startsWith("eth") || name.startsWith("swlan")) {
                        return host
                    }
                    if (fallback == null) fallback = host
                }
            }
        } catch (_: Exception) {
            // fall through
        }
        return fallback
    }

    /** Tail of the host's stdout/stderr log, or "" when unavailable. */
    fun logTail(context: Context, maxLines: Int = 16): String {
        val file = File(File(context.filesDir, "logs"), "server.log")
        if (!file.isFile) return ""
        return try {
            RandomAccessFile(file, "r").use { raf ->
                val length = raf.length()
                if (length <= 0L) return ""
                val start = maxOf(0L, length - MAX_LOG_BYTES)
                raf.seek(start)
                val buffer = ByteArray((length - start).toInt())
                raf.readFully(buffer)
                LocalHost.logTail(String(buffer, Charsets.UTF_8), maxLines)
            }
        } catch (_: Exception) {
            ""
        }
    }
}
