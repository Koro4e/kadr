package org.kadr.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Foreground service that keeps the KADR host (Rust `sc serve`) and WebView
 * session alive while the app is in the background.
 *
 *  - Local mode: owns the on-device host process via [LocalServer]. The
 *    process is stopped when the service is destroyed or the task is removed
 *    from recents.
 *  - External mode: keeps the remote LAN gateway session alive; any local
 *    host is stopped.
 *
 * Android 14+ requires an explicit foregroundServiceType: this is a LAN
 * server/connection to other devices, so the type is "connectedDevice". Its
 * runtime prerequisite is satisfied by the normal CHANGE_NETWORK_STATE
 * permission.
 */
class KadrCastService : Service() {

    @Volatile
    private var localMode = true
    @Volatile
    private var foregroundStarted = false
    private var externalAuthority: String? = null
    private var worker: Thread? = null

    private val localObserver: (LocalServer.State) -> Unit = { state ->
        if (foregroundStarted && localMode) updateLocalNotification(state)
    }

    override fun onCreate() {
        super.onCreate()
        localMode = ServerPrefs.mode(this) == ServerPrefs.MODE_LOCAL
        ensureChannel()
        LocalServer.addObserver(localObserver)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannel()
        val action = intent?.action
        if (action == ACTION_STOP) {
            LocalServer.stop()
            stopSelf()
            return START_NOT_STICKY
        }
        localMode = when (action) {
            ACTION_START_LOCAL -> true
            ACTION_START_EXTERNAL -> false
            else -> ServerPrefs.mode(this) == ServerPrefs.MODE_LOCAL
        }
        val authority = if (localMode) {
            null
        } else {
            intent?.getStringExtra(EXTRA_AUTHORITY) ?: savedExternalAuthority()
        }
        externalAuthority = authority

        val initial = when {
            localMode -> Pair(
                getString(R.string.notification_local_starting_title),
                getString(R.string.notification_local_starting_text),
            )
            else -> Pair(getString(R.string.notification_title), externalText(authority))
        }
        startForegroundCompat(buildNotification(initial.first, initial.second))
        foregroundStarted = true

        if (localMode) {
            startLocalWorker()
            val current = LocalServer.state
            if (current is LocalServer.State.Running) updateLocalNotification(current)
        } else {
            LocalServer.stop()
            updateNotification(
                buildNotification(getString(R.string.notification_title), externalText(authority))
            )
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swipe from recents: stop the host and the service, do not stay alive.
        LocalServer.stop()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        LocalServer.removeObserver(localObserver)
        foregroundStarted = false
        LocalServer.stop()
        worker?.interrupt()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startLocalWorker() {
        // Always spawn: a previous worker may still be winding down in waitFor()
        // after stop(); LocalServer.startAndWatch dedupes via its lock/state, and
        // generation checks keep the stale worker from touching newer state.
        worker = Thread({ LocalServer.startAndWatch(applicationContext) }, "kadr-local-server").apply {
            isDaemon = true
            start()
        }
    }

    private fun savedExternalAuthority(): String? =
        ServerPrefs.serverUrl(this)
            ?.let(ServerUrl::normalize)
            ?.let { it as? ServerUrl.Result.Ok }
            ?.address
            ?.authority

    private fun externalText(authority: String?): String =
        if (authority.isNullOrBlank()) {
            getString(R.string.notification_text)
        } else {
            getString(R.string.notification_text_with_authority, authority)
        }

    private fun updateLocalNotification(state: LocalServer.State) {
        val title: String
        val text: String
        when (state) {
            is LocalServer.State.Starting -> {
                title = getString(R.string.notification_local_starting_title)
                text = getString(R.string.notification_local_starting_text)
            }
            is LocalServer.State.Running -> {
                title = getString(R.string.notification_local_running_title)
                text = if (state.gatewayUrl != null) {
                    getString(
                        R.string.notification_local_running_text_gateway,
                        state.port,
                        state.gatewayUrl.removePrefix("http://").removeSuffix("/"),
                    )
                } else {
                    getString(R.string.notification_local_running_text, state.port)
                }
            }
            is LocalServer.State.Failed -> {
                title = getString(R.string.notification_local_failed_title)
                text = getString(R.string.notification_local_failed_text)
            }
            LocalServer.State.Stopped -> return
        }
        updateNotification(buildNotification(title, text))
    }

    private fun updateNotification(notification: Notification) {
        val manager = ContextCompat.getSystemService(this, NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, notification)
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun ensureChannel() {
        val manager = ContextCompat.getSystemService(this, NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = getString(R.string.notification_channel_description)
            setShowBadge(false)
            enableVibration(false)
            setSound(null, null)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(title: String, text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_kadr)
            .setColor(ContextCompat.getColor(this, R.color.kadr_gold))
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "kadr_cast"
        private const val NOTIFICATION_ID = 8791
        private const val EXTRA_AUTHORITY = "authority"
        private const val ACTION_START_LOCAL = "org.kadr.app.action.START_LOCAL"
        private const val ACTION_START_EXTERNAL = "org.kadr.app.action.START_EXTERNAL"
        private const val ACTION_STOP = "org.kadr.app.action.STOP"

        /** Starts the foreground service that hosts the on-device KADR server. */
        fun startLocal(context: Context) {
            val intent = Intent(context, KadrCastService::class.java).setAction(ACTION_START_LOCAL)
            ContextCompat.startForegroundService(context, intent)
        }

        /** Foreground service for a session with another KADR in the LAN (fallback mode). */
        fun startExternal(context: Context, authority: String) {
            val intent = Intent(context, KadrCastService::class.java).apply {
                action = ACTION_START_EXTERNAL
                putExtra(EXTRA_AUTHORITY, authority)
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, KadrCastService::class.java))
        }
    }
}
