package org.kadr.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import java.net.URI
import java.util.Locale
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var root: LinearLayout
    private lateinit var topBar: View
    private lateinit var connectionLabel: TextView
    private lateinit var changeServerButton: Button
    private lateinit var pageProgress: ProgressBar
    private lateinit var webView: WebView
    private lateinit var errorPanel: View
    private lateinit var errorDetail: TextView
    private lateinit var setupScroll: ScrollView
    private lateinit var serverUrlInput: EditText
    private lateinit var setupError: TextView
    private lateinit var fullscreenContainer: FrameLayout
    private lateinit var launchPanel: View
    private lateinit var launchStatus: TextView
    private lateinit var launchDetail: TextView
    private lateinit var launchRetryButton: Button
    private lateinit var launchSettingsButton: Button
    private lateinit var modeLocalRadio: RadioButton
    private lateinit var modeExternalRadio: RadioButton
    private lateinit var localSettingsGroup: View
    private lateinit var serverUrlLabel: TextView
    private lateinit var gatewayCheck: CheckBox
    private lateinit var gatewayPortInput: EditText
    private lateinit var tmdbTokenInput: EditText
    private lateinit var connectButton: Button
    private lateinit var checkUpdatesButton: Button
    private lateinit var versionLabel: TextView

    private val uiHandler = Handler(Looper.getMainLooper())
    private var updateCheckInFlight = false
    private var lastPromptedUpdateCode = -1
    private var updateProgressDialog: AlertDialog? = null
    private var updateStatusLabel: TextView? = null
    private var updateProgressBar: ProgressBar? = null
    private var pendingUpdateFile: File? = null
    private var awaitingInstallPermission = false

    private var activeAddress: ServerUrl.Address? = null
    private var lastLoadedUrl: String? = null
    private var pendingConnect: ServerUrl.Address? = null
    private var resumed = false
    @Volatile private var localMode = true
    @Volatile private var localGatewayUrl: String? = null
    private var lastInsets: WindowInsetsCompat? = null
    private var autoFallbackFromExternal = false

    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null

    /**
     * Поколение навигации WebView. Увеличивается при каждом старте нового
     * документа и при команде goBack(). Отложенная проверка «пустой страницы»
     * сравнивает своё поколение с текущим и не вмешивается в более новый переход.
     */
    private var navigationGeneration = 0

    private val localObserver: (LocalServer.State) -> Unit = { state -> renderLocalState(state) }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        val pending = pendingConnect
        pendingConnect = null
        if (pending != null) completeConnect(pending)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        configureEdgeToEdgeWindow()
        setContentView(R.layout.activity_main)

        root = findViewById(R.id.root)
        topBar = findViewById(R.id.topBar)
        connectionLabel = findViewById(R.id.connectionLabel)
        changeServerButton = findViewById(R.id.changeServerButton)
        pageProgress = findViewById(R.id.pageProgress)
        webView = findViewById(R.id.webView)
        errorPanel = findViewById(R.id.errorPanel)
        errorDetail = findViewById(R.id.errorDetail)
        setupScroll = findViewById(R.id.setupScroll)
        serverUrlInput = findViewById(R.id.serverUrlInput)
        setupError = findViewById(R.id.setupError)
        fullscreenContainer = findViewById(R.id.fullscreenContainer)
        launchPanel = findViewById(R.id.launchPanel)
        launchStatus = findViewById(R.id.launchStatus)
        launchDetail = findViewById(R.id.launchDetail)
        launchRetryButton = findViewById(R.id.launchRetryButton)
        launchSettingsButton = findViewById(R.id.launchSettingsButton)
        modeLocalRadio = findViewById(R.id.modeLocalRadio)
        modeExternalRadio = findViewById(R.id.modeExternalRadio)
        localSettingsGroup = findViewById(R.id.localSettingsGroup)
        serverUrlLabel = findViewById(R.id.serverUrlLabel)
        gatewayCheck = findViewById(R.id.gatewayCheck)
        gatewayPortInput = findViewById(R.id.gatewayPortInput)
        tmdbTokenInput = findViewById(R.id.tmdbTokenInput)
        connectButton = findViewById(R.id.connectButton)
        checkUpdatesButton = findViewById(R.id.checkUpdatesButton)
        versionLabel = findViewById(R.id.versionLabel)

        if (savedInstanceState != null) {
            pendingUpdateFile = savedInstanceState.getString(STATE_PENDING_UPDATE)
                ?.let { File(it) }
                ?.takeIf { it.isFile }
            awaitingInstallPermission = savedInstanceState.getBoolean(STATE_AWAITING_PERMISSION, false)
        }

        applyWindowInsets()
        setupWebView()
        setupUi()
        setupBackNavigation()

        if (ServerPrefs.mode(this) == ServerPrefs.MODE_EXTERNAL) {
            val saved = ServerPrefs.serverUrl(this)
            if (saved == null) {
                showSetup()
            } else {
                when (val result = ServerUrl.normalize(saved)) {
                    is ServerUrl.Result.Ok -> {
                        localMode = false
                        beginConnect(result.address)
                    }
                    is ServerUrl.Result.Invalid -> {
                        showSetup(saved)
                        showSetupError(result.error)
                    }
                }
            }
        } else {
            startLocalHost()
        }
        autoCheckUpdates()
    }

    override fun onStart() {
        super.onStart()
        LocalServer.addObserver(localObserver)
    }

    override fun onStop() {
        LocalServer.removeObserver(localObserver)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        webView.onResume()
        if (activeAddress != null) ensureCastService()
        handleUpdatePermissionReturn()
    }

    override fun onPause() {
        resumed = false
        webView.onPause()
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        pendingUpdateFile?.let { outState.putString(STATE_PENDING_UPDATE, it.absolutePath) }
        outState.putBoolean(STATE_AWAITING_PERMISSION, awaitingInstallPermission)
    }

    override fun onDestroy() {
        updateProgressDialog?.let { if (it.isShowing) it.dismiss() }
        updateProgressDialog = null
        if (customView != null) hideFullscreen()
        webView.stopLoading()
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    /** Full edge-to-edge: the page paints behind status/navigation bars and the camera cutout. */
    private fun configureEdgeToEdgeWindow() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                } else {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
            }
        }
    }

    private fun applyWindowInsets() {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            lastInsets = insets
            applyRootPadding()
            applySafeAreaToWeb()
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    /** True while the web UI (not a native setup/launch/error panel) fills the screen. */
    private fun isWebUiActive(): Boolean =
        activeAddress != null &&
            customView == null &&
            webView.visibility == View.VISIBLE &&
            errorPanel.visibility != View.VISIBLE &&
            setupScroll.visibility != View.VISIBLE &&
            launchPanel.visibility != View.VISIBLE

    /**
     * Web UI runs edge-to-edge under system bars/cutout; CSS receives exact safe-area insets
     * via custom properties. Native panels and the fullscreen video view keep the whole display.
     */
    private fun applyRootPadding() {
        val insets = lastInsets ?: return
        if (customView != null) {
            root.setPadding(0, 0, 0, 0)
            return
        }
        val bars = insets.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
        if (isWebUiActive()) {
            // Only lift the page above the keyboard; top/left/right/bottom safe areas are CSS.
            root.setPadding(0, 0, 0, ime.bottom)
        } else {
            root.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
        }
    }

    private fun applySafeAreaToWeb() {
        if (webView.visibility != View.VISIBLE) return
        val insets = lastInsets ?: return
        if (isBlankPageUrl(webView.url)) return
        val bars = insets.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
        val values = arrayOf(
            bars.top / density,
            bars.right / density,
            bars.bottom / density,
            bars.left / density,
        ).map { "${it}px" }
        val js = "(function(){var s=document.documentElement.style;" +
            "s.setProperty('--kadr-safe-top','${values[0]}');" +
            "s.setProperty('--kadr-safe-right','${values[1]}');" +
            "s.setProperty('--kadr-safe-bottom','${values[2]}');" +
            "s.setProperty('--kadr-safe-left','${values[3]}');})()"
        webView.evaluateJavascript(js, null)
    }

    /**
     * Fresh LAN gateway base URL for local mode. The Wi-Fi IPv4 is re-read on
     * every call, so a network that appears or changes after the host started
     * is reflected in Settings/TV without restarting the service. Returns null
     * when the host is not local, the gateway failed to bind (Running.remotePort
     * is null), or no LAN address exists yet; the /tv suffix is added by callers.
     */
    private fun currentLocalGatewayUrl(): String? {
        if (!localMode) return null
        val base = when (val state = LocalServer.state) {
            is LocalServer.State.Running -> state.remotePort?.let { remotePort ->
                LocalServer.lanIpv4()?.let { ip -> LocalHost.gatewayUrl(ip, remotePort) } ?: state.gatewayUrl
            }
            else -> localGatewayUrl
        }
        return base?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
    }

    /** Native bridge used by the web Settings/TV screens (window.KadrNative). */
    inner class NativeBridge {
        @JavascriptInterface
        fun getServerInfo(): String {
            val normalized = currentLocalGatewayUrl()
            val ip = LocalServer.lanIpv4()
            val livePort = (LocalServer.state as? LocalServer.State.Running)?.remotePort
            val directTv = if (normalized != null && ip != null && livePort != null) LocalHost.directTvUrl(ip, livePort) else null
            val mdnsAliasTv = if (normalized != null && ip != null && livePort != null) LocalHost.stableTvUrl(ip, livePort) else null
            return JSONObject().apply {
                put("platform", "android")
                put("localMode", localMode)
                put("gatewayUrl", normalized ?: JSONObject.NULL)
                // Always advertise the numeric LAN URL: it works without
                // mDNS/`.local` support on the TV, phone or router.
                put("tvUrl", (directTv ?: normalized?.let { "$it/tv" }) ?: JSONObject.NULL)
                put("tvIpUrl", directTv ?: JSONObject.NULL)
                put("mdnsAliasUrl", mdnsAliasTv ?: JSONObject.NULL)
                put("mdns", mdnsAliasTv != null)
                put("serverUrl", activeAddress?.url ?: JSONObject.NULL)
            }.toString()
        }

        @JavascriptInterface
        fun openServerSettings() {
            runOnUiThread { showSetup() }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Suppress("DEPRECATION")
    private fun setupWebView() {
        webView.setBackgroundColor(ContextCompat.getColor(this, R.color.kadr_bg))

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, false)
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            loadWithOverviewMode = true
            useWideViewPort = true
            // The KADR UI decides when media may play (phone stays a remote in the TV flow).
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        webView.webViewClient = KadrWebViewClient()
        webView.webChromeClient = KadrChromeClient()
        webView.addJavascriptInterface(NativeBridge(), "KadrNative")
    }

    private fun setupUi() {
        val retryButton = findViewById<Button>(R.id.retryButton)
        val errorChangeServerButton = findViewById<Button>(R.id.errorChangeServerButton)

        connectButton.setOnClickListener { connectFromInput() }
        checkUpdatesButton.setOnClickListener { checkUpdatesManually() }
        launchRetryButton.setOnClickListener { startLocalHost() }
        launchSettingsButton.setOnClickListener { showSetup() }
        modeLocalRadio.setOnCheckedChangeListener { _, _ -> updateSetupModeVisibility() }
        modeExternalRadio.setOnCheckedChangeListener { _, _ -> updateSetupModeVisibility() }
        serverUrlInput.setOnEditorActionListener { _, actionId, event ->
            val enter = event != null &&
                event.keyCode == KeyEvent.KEYCODE_ENTER &&
                event.action == KeyEvent.ACTION_DOWN
            if (actionId == EditorInfo.IME_ACTION_GO ||
                actionId == EditorInfo.IME_ACTION_DONE ||
                enter
            ) {
                connectFromInput()
                true
            } else {
                false
            }
        }
        changeServerButton.setOnClickListener { showSetup() }
        retryButton.setOnClickListener { retryConnection() }
        errorChangeServerButton.setOnClickListener { showSetup() }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (customView != null) {
                    hideFullscreen()
                    return
                }
                if (errorPanel.visibility == View.VISIBLE) {
                    if (webView.canGoBack()) {
                        hideConnectionError()
                        showLoading()
                        webView.goBack()
                    } else {
                        showSetup()
                    }
                    return
                }
                if (activeAddress != null) {
                    // A sheet is not a history entry. Give it the first Back press,
                    // without navigating away from the film underneath it.
                    val generation = navigationGeneration
                    val closeOverlay = """
                        (function () {
                            var buttons = document.querySelectorAll('.sheet__close');
                            var close = buttons[buttons.length - 1] || document.querySelector('.player__settings-close,.tv-panel__close');
                            if (!close) return false;
                            close.click();
                            return true;
                        })()
                    """.trimIndent()
                    webView.evaluateJavascript(closeOverlay) { handled ->
                        if (handled != "true" && generation == navigationGeneration &&
                            activeAddress != null && !isFinishing && !isDestroyed
                        ) {
                            navigateWebViewBack()
                        }
                    }
                    return
                }
                isEnabled = false
                onBackPressedDispatcher.onBackPressed()
            }
        })
    }

    private fun navigateWebViewBack() {
        if (webView.canGoBack()) {
            // goBack() is asynchronous: make sure it did not land on an
            // empty document (about:blank) that would leave a blank screen.
            // Помечаем ожидаемое поколение, чтобы не сработать во время
            // более нового намеренного перехода.
            val expectedGeneration = ++navigationGeneration
            webView.goBack()
            uiHandler.postDelayed({
                if (expectedGeneration == navigationGeneration) recoverIfBlankPage()
            }, BACK_CHECK_DELAY_MS)
        } else {
            // Keep the WebView, socket and foreground service alive in the background.
            moveTaskToBack(true)
        }
    }

    private fun isBlankPageUrl(url: String?): Boolean =
        url.isNullOrBlank() || url.startsWith("about:blank")

    /**
     * Back/history can point at an empty document (about:blank left over from setup or
     * a reload). Never leave the user on a blank black WebView: load the app home.
     * Recovery is a clean start: the blank entry (and the rest of the back stack that
     * led to it) is dropped, so Back on the root once again sends the task to background.
     * Only valid while no newer navigation has started (see [navigationGeneration]).
     */
    private fun recoverIfBlankPage(expectedGeneration: Int? = null) {
        if (expectedGeneration != null && expectedGeneration != navigationGeneration) return
        if (!isWebUiActive()) return
        val address = activeAddress ?: return
        if (!isBlankPageUrl(webView.url)) return
        pageProgress.visibility = View.GONE
        hideConnectionError()
        webView.loadUrl("${address.url.trimEnd('#')}#/")
        // loadUrl adds a new entry on top of about:blank; clearHistory() right after
        // it is issued keeps only the fresh document (Chrome clears when it commits
        // or on the next load), so Back on the root invokes moveTaskToBack(true).
        webView.clearHistory()
    }

    private fun showSetup(presetUrl: String? = null) {
        if (customView != null) hideFullscreen()
        autoFallbackFromExternal = false
        activeAddress = null
        lastLoadedUrl = null
        pendingConnect = null
        localGatewayUrl = null
        KadrCastService.stop(this)

        webView.stopLoading()
        webView.loadUrl("about:blank")
        webView.visibility = View.GONE

        errorPanel.visibility = View.GONE
        launchPanel.visibility = View.GONE
        fullscreenContainer.visibility = View.GONE
        setupScroll.visibility = View.VISIBLE
        topBar.visibility = View.VISIBLE
        changeServerButton.visibility = View.GONE
        pageProgress.progress = 0
        pageProgress.visibility = View.GONE
        connectionLabel.text = getString(R.string.connection_setup)
        applyRootPadding()

        setupError.visibility = View.GONE

        val external = presetUrl != null || ServerPrefs.mode(this) == ServerPrefs.MODE_EXTERNAL
        modeExternalRadio.isChecked = external
        modeLocalRadio.isChecked = !external
        gatewayCheck.isChecked = ServerPrefs.remoteEnabled(this)
        gatewayPortInput.setText(ServerPrefs.remotePort(this).toString())
        tmdbTokenInput.setText(ServerPrefs.savedTmdbToken(this).orEmpty())
        updateSetupModeVisibility()

        val url = presetUrl ?: ServerPrefs.serverUrl(this).orEmpty()
        serverUrlInput.setText(url)
        serverUrlInput.setSelection(serverUrlInput.text.length)
        versionLabel.text = getString(
            R.string.version_label,
            UpdateManager.installedVersionName(this),
            UpdateManager.installedVersionCode(this),
        )
    }

    // --- Self-update: manifest check, download, SHA-256 verify, install ---

    private fun autoCheckUpdates() {
        Thread({
            val result = UpdateManager.check(applicationContext)
            if (result is UpdateCheckResult.Available) {
                uiHandler.post {
                    if (isFinishing || isDestroyed) return@post
                    if (result.manifest.versionCode != lastPromptedUpdateCode) {
                        lastPromptedUpdateCode = result.manifest.versionCode
                        showUpdateDialog(result.manifest)
                    }
                }
            }
        }, "kadr-update-check").start()
    }

    private fun checkUpdatesManually() {
        if (updateCheckInFlight) return
        updateCheckInFlight = true
        Toast.makeText(this, R.string.update_checking, Toast.LENGTH_SHORT).show()
        Thread({
            val result = UpdateManager.check(applicationContext)
            uiHandler.post {
                updateCheckInFlight = false
                if (isFinishing || isDestroyed) return@post
                when (result) {
                    UpdateCheckResult.UpToDate ->
                        Toast.makeText(this, R.string.update_up_to_date, Toast.LENGTH_LONG).show()
                    is UpdateCheckResult.Available -> {
                        lastPromptedUpdateCode = result.manifest.versionCode
                        showUpdateDialog(result.manifest)
                    }
                    is UpdateCheckResult.Failed -> AlertDialog.Builder(this)
                        .setTitle(R.string.update_check_failed_title)
                        .setMessage(result.message)
                        .setPositiveButton(R.string.close, null)
                        .show()
                }
            }
        }, "kadr-update-check").start()
    }

    private fun showUpdateDialog(manifest: UpdateManifest) {
        if (isFinishing || isDestroyed) return
        val installedCode = UpdateManager.installedVersionCode(this)
        val installedName = UpdateManager.installedVersionName(this)
        val notes = manifest.notes.ifBlank { getString(R.string.update_notes_empty) }
        val message = buildString {
            append(
                getString(
                    R.string.update_available_message,
                    installedName,
                    installedCode,
                    manifest.versionName,
                    manifest.versionCode,
                    notes,
                )
            )
            if (manifest.isRequiredFor(installedCode)) {
                append("\n\n")
                append(getString(R.string.update_required_note))
            }
        }
        AlertDialog.Builder(this)
            .setTitle(getString(R.string.update_available_title, manifest.versionName))
            .setMessage(message)
            .setPositiveButton(R.string.update_now) { _, _ -> startUpdateDownload(manifest) }
            .setNegativeButton(R.string.update_later, null)
            .show()
    }

    private fun startUpdateDownload(manifest: UpdateManifest) {
        if (isFinishing || isDestroyed) return
        val pad = (20 * resources.displayMetrics.density).toInt()
        val status = TextView(this).apply {
            text = getString(R.string.update_downloading, 0)
            setTextColor(ContextCompat.getColor(context, R.color.kadr_text))
            textSize = 15f
        }
        val bar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            isIndeterminate = false
        }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
            addView(status)
            addView(
                bar,
                LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = pad / 3 },
            )
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.update_download_title)
            .setView(column)
            .setCancelable(false)
            .create()
        updateProgressDialog = dialog
        updateStatusLabel = status
        updateProgressBar = bar
        dialog.show()

        Thread({
            val result = UpdateManager.downloadAndVerify(applicationContext, manifest) { percent ->
                uiHandler.post {
                    if (updateProgressDialog === dialog && dialog.isShowing) {
                        updateProgressBar?.progress = percent.coerceIn(0, 100)
                        updateStatusLabel?.text = getString(R.string.update_downloading, percent)
                    }
                }
            }
            uiHandler.post {
                if (updateProgressDialog === dialog) {
                    updateProgressDialog = null
                    updateStatusLabel = null
                    updateProgressBar = null
                    if (dialog.isShowing) dialog.dismiss()
                }
                if (isFinishing || isDestroyed) return@post
                when (result) {
                    is UpdateDownloadResult.Success -> onUpdateDownloaded(result.file)
                    is UpdateDownloadResult.Failed -> showDownloadFailed(manifest, result.message)
                }
            }
        }, "kadr-update-download").start()
    }

    private fun showDownloadFailed(manifest: UpdateManifest, message: String) {
        if (isFinishing || isDestroyed) return
        AlertDialog.Builder(this)
            .setTitle(R.string.update_download_failed_title)
            .setMessage(message)
            .setPositiveButton(R.string.retry) { _, _ -> startUpdateDownload(manifest) }
            .setNegativeButton(R.string.close, null)
            .show()
    }

    private fun onUpdateDownloaded(file: File) {
        pendingUpdateFile = file
        if (UpdateManager.canInstallPackages(this)) {
            installPendingUpdate()
        } else {
            promptInstallPermission()
        }
    }

    private fun promptInstallPermission() {
        if (isFinishing || isDestroyed) return
        AlertDialog.Builder(this)
            .setTitle(R.string.update_permission_title)
            .setMessage(R.string.update_permission_message)
            .setPositiveButton(R.string.update_permission_open) { _, _ ->
                awaitingInstallPermission = true
                try {
                    startActivity(UpdateManager.installerSettingsIntent(this))
                } catch (_: Exception) {
                    awaitingInstallPermission = false
                    Toast.makeText(this, R.string.update_settings_unavailable, Toast.LENGTH_LONG).show()
                }
            }
            .setNegativeButton(R.string.update_later) { _, _ -> pendingUpdateFile = null }
            .setOnCancelListener { pendingUpdateFile = null }
            .show()
    }

    private fun handleUpdatePermissionReturn() {
        if (!awaitingInstallPermission) return
        awaitingInstallPermission = false
        val file = pendingUpdateFile ?: return
        if (UpdateManager.canInstallPackages(this)) {
            installPendingUpdate()
        } else {
            pendingUpdateFile = null
            Toast.makeText(this, R.string.update_permission_denied, Toast.LENGTH_LONG).show()
        }
    }

    private fun installPendingUpdate() {
        val file = pendingUpdateFile ?: return
        pendingUpdateFile = null
        val appContext = applicationContext
        // Copying the APK into a PackageInstaller session and fsync must not run on the main thread.
        Thread({
            val error = UpdateManager.installApk(appContext, file)
            uiHandler.post {
                if (isFinishing || isDestroyed) return@post
                if (error != null) {
                    AlertDialog.Builder(this)
                        .setTitle(R.string.update_install_failed_title)
                        .setMessage(error)
                        .setPositiveButton(R.string.retry) { _, _ ->
                            pendingUpdateFile = file
                            installPendingUpdate()
                        }
                        .setNegativeButton(R.string.close, null)
                        .show()
                } else {
                    Toast.makeText(this, R.string.update_install_started, Toast.LENGTH_LONG).show()
                }
            }
        }, "kadr-update-install").start()
    }

    private fun updateSetupModeVisibility() {
        val local = modeLocalRadio.isChecked
        localSettingsGroup.visibility = if (local) View.VISIBLE else View.GONE
        serverUrlLabel.visibility = if (local) View.GONE else View.VISIBLE
        serverUrlInput.visibility = if (local) View.GONE else View.VISIBLE
        connectButton.setText(if (local) R.string.launch_local_button else R.string.connect)
        if (errorPanel.visibility != View.VISIBLE) setupError.visibility = View.GONE
    }

    private fun connectFromInput() {
        if (modeLocalRadio.isChecked) {
            val remoteEnabled = gatewayCheck.isChecked
            val portRaw = gatewayPortInput.text?.toString().orEmpty()
            if (remoteEnabled && !LocalHost.isValidPort(portRaw)) {
                setupError.setText(R.string.setup_error_port)
                setupError.visibility = View.VISIBLE
                return
            }
            ServerPrefs.saveMode(this, ServerPrefs.MODE_LOCAL)
            ServerPrefs.saveRemoteEnabled(this, remoteEnabled)
            if (LocalHost.isValidPort(portRaw)) {
                ServerPrefs.saveRemotePort(this, portRaw.trim().toInt())
            }
            ServerPrefs.saveTmdbToken(this, tmdbTokenInput.text?.toString())
            hideKeyboard()
            localMode = true
            startLocalHost()
            return
        }
        when (val result = ServerUrl.normalize(serverUrlInput.text?.toString().orEmpty())) {
            is ServerUrl.Result.Ok -> {
                setupError.visibility = View.GONE
                ServerPrefs.saveMode(this, ServerPrefs.MODE_EXTERNAL)
                localMode = false
                beginConnect(result.address)
            }
            is ServerUrl.Result.Invalid -> showSetupError(result.error)
        }
    }

    private fun showSetupError(error: ServerUrl.Error) {
        val messageRes = when (error) {
            ServerUrl.Error.EMPTY -> R.string.setup_error_empty
            ServerUrl.Error.MALFORMED -> R.string.setup_error_malformed
            ServerUrl.Error.UNSUPPORTED_SCHEME -> R.string.setup_error_scheme
            ServerUrl.Error.CREDENTIALS -> R.string.setup_error_credentials
            ServerUrl.Error.QUERY_OR_FRAGMENT -> R.string.setup_error_query
            ServerUrl.Error.TV_PAGE -> R.string.setup_error_tv_page
            ServerUrl.Error.UNSUPPORTED_PATH -> R.string.setup_error_path
        }
        setupError.setText(messageRes)
        setupError.visibility = View.VISIBLE
    }

    // --- On-device host (local mode) -------------------------------------

    private fun startLocalHost() {
        if (customView != null) hideFullscreen()
        localMode = true
        activeAddress = null
        lastLoadedUrl = null
        pendingConnect = null
        localGatewayUrl = null

        setupError.visibility = View.GONE
        errorPanel.visibility = View.GONE
        setupScroll.visibility = View.GONE
        fullscreenContainer.visibility = View.GONE
        webView.stopLoading()
        webView.loadUrl("about:blank")
        webView.visibility = View.GONE
        launchPanel.visibility = View.VISIBLE
        topBar.visibility = View.VISIBLE
        changeServerButton.visibility = View.GONE
        connectionLabel.text = getString(R.string.connection_local)
        applyRootPadding()
        launchStatus.setText(R.string.launch_starting_title)
        launchDetail.setText(R.string.launch_connecting)
        launchRetryButton.visibility = View.GONE
        pageProgress.visibility = View.GONE

        renderLocalState(LocalServer.state)
        KadrCastService.startLocal(this)
    }

    private fun renderLocalState(state: LocalServer.State) {
        if (!localMode) return
        if (setupScroll.visibility == View.VISIBLE) return
        if (activeAddress != null) {
            if (state is LocalServer.State.Failed) showLocalFailure(state.reason)
            return
        }
        when (state) {
            is LocalServer.State.Starting -> {
                launchPanel.visibility = View.VISIBLE
                errorPanel.visibility = View.GONE
                webView.visibility = View.GONE
                launchStatus.setText(R.string.launch_starting_title)
                val gateway = state.remotePort?.let { getString(R.string.launch_gateway_on, it) }
                    ?: getString(R.string.launch_gateway_off)
                launchDetail.text = getString(R.string.launch_starting_detail, state.port, gateway)
                launchRetryButton.visibility = View.GONE
            }
            is LocalServer.State.Running -> {
                localGatewayUrl = state.gatewayUrl
                beginConnect(LocalHost.loopbackAddress(state.port))
            }
            is LocalServer.State.Failed -> showLocalFailure(state.reason)
            LocalServer.State.Stopped -> {
                if (launchPanel.visibility == View.VISIBLE) {
                    launchStatus.setText(R.string.launch_starting_title)
                    launchDetail.setText(R.string.launch_connecting)
                }
            }
        }
    }

    private fun showLocalFailure(reason: String) {
        activeAddress = null
        pageProgress.visibility = View.GONE
        launchPanel.visibility = View.VISIBLE
        errorPanel.visibility = View.GONE
        setupScroll.visibility = View.GONE
        webView.visibility = View.GONE
        topBar.visibility = View.VISIBLE
        changeServerButton.visibility = View.GONE
        connectionLabel.text = getString(R.string.connection_local)
        applyRootPadding()
        launchStatus.setText(R.string.launch_failed_title)
        val log = LocalServer.logTail(this)
        launchDetail.text = buildString {
            append(reason)
            if (log.isNotBlank()) {
                append("\n\n")
                append(log)
            }
        }
        launchRetryButton.visibility = View.VISIBLE
    }

    private fun beginConnect(address: ServerUrl.Address) {
        pendingConnect = null
        val needsNotificationPermission = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED &&
            !ServerPrefs.wasNotificationPermissionRequested(this)
        if (needsNotificationPermission) {
            ServerPrefs.markNotificationPermissionRequested(this)
            pendingConnect = address
            try {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } catch (_: RuntimeException) {
                pendingConnect = null
                completeConnect(address)
            }
            return
        }
        completeConnect(address)
    }

    private fun completeConnect(address: ServerUrl.Address) {
        pendingConnect = null
        hideKeyboard()

        activeAddress = address
        lastLoadedUrl = null
        if (localMode) {
            ServerPrefs.saveMode(this, ServerPrefs.MODE_LOCAL)
        } else {
            ServerPrefs.saveServerUrl(this, address.url)
            ServerPrefs.saveMode(this, ServerPrefs.MODE_EXTERNAL)
        }

        setupError.visibility = View.GONE
        errorPanel.visibility = View.GONE
        setupScroll.visibility = View.GONE
        launchPanel.visibility = View.GONE
        fullscreenContainer.visibility = View.GONE
        webView.visibility = View.VISIBLE
        // The address lives in Settings → Телевизор now; keep the main screen chrome-free.
        topBar.visibility = View.GONE
        changeServerButton.visibility = View.GONE
        pageProgress.visibility = View.GONE
        connectionLabel.text = if (localMode) {
            val gateway = currentLocalGatewayUrl()?.removePrefix("http://")
            if (gateway.isNullOrBlank()) address.authority else "${address.authority} · $gateway"
        } else {
            address.authority
        }

        applyRootPadding()
        showLoading()
        if (resumed) ensureCastService()
        webView.stopLoading()
        webView.clearHistory()
        webView.loadUrl(address.url)
    }

    private fun ensureCastService() {
        val address = activeAddress ?: return
        if (localMode) {
            KadrCastService.startLocal(this)
        } else {
            KadrCastService.startExternal(this, address.authority)
        }
    }

    private fun retryConnection() {
        if (localMode) {
            startLocalHost()
            return
        }
        val address = activeAddress
        if (address == null) {
            showSetup()
            return
        }
        hideConnectionError()
        showLoading()
        if (resumed) ensureCastService()
        webView.loadUrl(lastLoadedUrl ?: address.url)
    }

    private fun showLoading() {
        pageProgress.progress = 0
        pageProgress.visibility = View.VISIBLE
    }

    private fun hideConnectionError() {
        errorPanel.visibility = View.GONE
    }

    private fun showConnectionError(url: String?, reason: String?) {
        if (activeAddress == null) return
        // External KADR (PC) is unreachable: bring up the on-device host instead of dead-ending.
        if (!localMode && !autoFallbackFromExternal) {
            autoFallbackFromExternal = true
            Toast.makeText(this, R.string.fallback_local_started, Toast.LENGTH_LONG).show()
            startLocalHost()
            return
        }
        val target = url?.takeIf { it.isNotBlank() } ?: lastLoadedUrl ?: activeAddress?.url ?: return
        lastLoadedUrl = target
        pageProgress.visibility = View.GONE
        val details = buildString {
            append(target)
            if (!reason.isNullOrBlank()) {
                append('\n')
                append(reason)
            }
        }
        errorDetail.text = getString(R.string.error_connection_detail, details)
        errorPanel.visibility = View.VISIBLE
        applyRootPadding()
    }

    private fun hideKeyboard() {
        val imm = ContextCompat.getSystemService(this, InputMethodManager::class.java) ?: return
        imm.hideSoftInputFromWindow(serverUrlInput.windowToken, 0)
        serverUrlInput.clearFocus()
    }

    private fun isSameServer(target: String): Boolean {
        val server = activeAddress ?: return false
        val uri = try {
            URI(target)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
        if (scheme != server.scheme) return false
        val host = uri.host?.lowercase(Locale.ROOT) ?: return false
        if (host != server.host) return false
        val port = when {
            uri.port != -1 -> uri.port
            scheme == "https" -> 443
            else -> 80
        }
        return port == server.port
    }

    private fun openExternally(uri: Uri) {
        val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.error_no_browser, Toast.LENGTH_SHORT).show()
        } catch (_: SecurityException) {
            Toast.makeText(this, R.string.error_no_browser, Toast.LENGTH_SHORT).show()
        }
    }

    private fun hideFullscreen(): Boolean {
        val view = customView ?: return false
        val callback = customViewCallback
        customView = null
        customViewCallback = null

        fullscreenContainer.removeView(view)
        fullscreenContainer.visibility = View.GONE
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.show(WindowInsetsCompat.Type.systemBars())
        topBar.visibility = View.GONE
        applyRootPadding()
        applySafeAreaToWeb()
        try {
            callback?.onCustomViewHidden()
        } catch (_: RuntimeException) {
            // The WebView may already be detaching its custom view.
        }
        return true
    }

    private inner class KadrWebViewClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            if (request == null || !request.isForMainFrame) return false
            val uri = request.url ?: return false
            val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return false
            return when (scheme) {
                "http", "https" -> {
                    if (isSameServer(uri.toString())) {
                        false
                    } else {
                        openExternally(uri)
                        true
                    }
                }
                "about", "blob", "data" -> false
                "javascript" -> true
                else -> {
                    openExternally(uri)
                    true
                }
            }
        }

        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
            super.onPageStarted(view, url, favicon)
            // Новый документ (включая about:blank): отложенные проверки прошлого
            // поколения больше не актуальны и не должны перебивать этот переход.
            navigationGeneration++
            if (isBlankPageUrl(url)) return
            lastLoadedUrl = url
            if (activeAddress != null && errorPanel.visibility != View.VISIBLE && customView == null) {
                showLoading()
            }
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            super.onPageFinished(view, url)
            if (isBlankPageUrl(url)) {
                if (activeAddress == null) {
                    view?.clearHistory()
                    pageProgress.visibility = View.GONE
                } else if (url?.startsWith("about:blank") == true) {
                    // A blank document committed while the UI is active: recover from a
                    // clean start (clearHistory inside recovery), regardless of the Back
                    // timer. The user has already landed here, so an earlier navigation
                    // intent must not keep them on a black page.
                    recoverIfBlankPage()
                } else {
                    // url == null/blank is reported before the real document may commit:
                    // defer one tick, then re-check the live URL and generation.
                    val expectedGeneration = navigationGeneration
                    view?.post { recoverIfBlankPage(expectedGeneration) }
                }
                return
            }
            if (customView == null) {
                pageProgress.progress = 100
                pageProgress.visibility = View.GONE
            }
            applySafeAreaToWeb()
        }

        override fun onPageCommitVisible(view: WebView?, url: String?) {
            super.onPageCommitVisible(view, url)
            applySafeAreaToWeb()
        }

        override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
            super.onReceivedError(view, request, error)
            if (request?.isForMainFrame == true) {
                showConnectionError(request.url?.toString(), error?.description?.toString())
            }
        }

        override fun onReceivedHttpError(
            view: WebView?,
            request: WebResourceRequest?,
            errorResponse: WebResourceResponse?,
        ) {
            super.onReceivedHttpError(view, request, errorResponse)
            if (request?.isForMainFrame == true) {
                val status = errorResponse?.statusCode ?: 0
                if (status >= 500) {
                    showConnectionError(
                        request.url?.toString(),
                        getString(R.string.error_connection_http, status),
                    )
                }
            }
        }
    }

    private inner class KadrChromeClient : WebChromeClient() {
        override fun onProgressChanged(view: WebView?, newProgress: Int) {
            if (activeAddress == null || customView != null || errorPanel.visibility == View.VISIBLE) return
            pageProgress.progress = newProgress
            pageProgress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
        }

        override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
            if (view == null || callback == null) return
            if (customView != null) {
                callback.onCustomViewHidden()
                return
            }
            customView = view
            customViewCallback = callback
            topBar.visibility = View.GONE
            pageProgress.visibility = View.GONE

            fullscreenContainer.removeAllViews()
            fullscreenContainer.addView(
                view,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                ),
            )
            fullscreenContainer.visibility = View.VISIBLE

            val controller = WindowCompat.getInsetsController(window, window.decorView)
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            applyRootPadding()
        }

        override fun onHideCustomView() {
            hideFullscreen()
        }

        override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean = true

        override fun onPermissionRequest(request: PermissionRequest?) {
            request?.deny()
        }
    }

    companion object {
        private const val STATE_PENDING_UPDATE = "kadr_pending_update_file"
        private const val STATE_AWAITING_PERMISSION = "kadr_awaiting_install_permission"
        private const val BACK_CHECK_DELAY_MS = 350L
    }
}
