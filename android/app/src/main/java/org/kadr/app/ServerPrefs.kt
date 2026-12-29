package org.kadr.app

import android.content.Context

/** SharedPreferences: connection mode, local host settings, external URL. */
object ServerPrefs {
    const val MODE_LOCAL = "local"
    const val MODE_EXTERNAL = "external"

    private const val PREFS_NAME = "kadr_prefs"
    private const val KEY_SERVER_URL = "server_url"
    private const val KEY_NOTIFICATION_ASKED = "notification_permission_requested"
    private const val KEY_MODE = "host_mode"
    private const val KEY_REMOTE_ENABLED = "local_remote_enabled"
    private const val KEY_REMOTE_PORT = "local_remote_port"
    private const val KEY_LOCAL_PORT = "local_port"
    private const val KEY_TMDB_TOKEN = "tmdb_token"

    /** External LAN gateway URL (fallback mode). */
    fun serverUrl(context: Context): String? =
        prefs(context).getString(KEY_SERVER_URL, null)

    fun saveServerUrl(context: Context, url: String) {
        prefs(context).edit().putString(KEY_SERVER_URL, url).apply()
    }

    /** [MODE_LOCAL] (default): host runs inside the app. [MODE_EXTERNAL]: connect to another KADR. */
    fun mode(context: Context): String =
        prefs(context).getString(KEY_MODE, MODE_LOCAL) ?: MODE_LOCAL

    fun saveMode(context: Context, mode: String) {
        prefs(context).edit().putString(KEY_MODE, mode).apply()
    }

    fun remoteEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_REMOTE_ENABLED, true)

    fun saveRemoteEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_REMOTE_ENABLED, enabled).apply()
    }

    fun remotePort(context: Context): Int =
        prefs(context).getInt(KEY_REMOTE_PORT, LocalHost.DEFAULT_REMOTE_PORT)

    fun saveRemotePort(context: Context, port: Int) {
        prefs(context).edit().putInt(KEY_REMOTE_PORT, port).apply()
    }

    fun localPort(context: Context): Int =
        LocalHost.parsePort(prefs(context).getString(KEY_LOCAL_PORT, null), LocalHost.DEFAULT_PORT)

    fun saveLocalPort(context: Context, port: Int) {
        prefs(context).edit().putString(KEY_LOCAL_PORT, port.toString()).apply()
    }

    /**
     * Effective TMDB token: the user-entered value wins, otherwise the default
     * baked in at build time from SC_TMDB_TOKEN (see BuildConfig.DEFAULT_TMDB_TOKEN).
     */
    fun tmdbToken(context: Context): String? {
        val saved = prefs(context).getString(KEY_TMDB_TOKEN, null)?.trim()?.takeIf { it.isNotEmpty() }
        if (saved != null) return saved
        return BuildConfig.DEFAULT_TMDB_TOKEN.trim().takeIf { it.isNotEmpty() }
    }

    /** True when the build carries a default TMDB token (for UI hints/tests). */
    fun hasBuiltInTmdbToken(): Boolean = BuildConfig.DEFAULT_TMDB_TOKEN.isNotBlank()

    /** Only the user-saved override (null when the built-in default is in effect). */
    fun savedTmdbToken(context: Context): String? =
        prefs(context).getString(KEY_TMDB_TOKEN, null)?.trim()?.takeIf { it.isNotEmpty() }

    fun saveTmdbToken(context: Context, token: String?) {
        val clean = token?.trim()?.takeIf { it.isNotEmpty() }
        prefs(context).edit().apply {
            if (clean == null) remove(KEY_TMDB_TOKEN) else putString(KEY_TMDB_TOKEN, clean)
        }.apply()
    }

    fun wasNotificationPermissionRequested(context: Context): Boolean =
        prefs(context).getBoolean(KEY_NOTIFICATION_ASKED, false)

    fun markNotificationPermissionRequested(context: Context) {
        prefs(context).edit().putBoolean(KEY_NOTIFICATION_ASKED, true).apply()
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
}
