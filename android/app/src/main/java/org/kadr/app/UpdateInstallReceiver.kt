package org.kadr.app

import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Receives PackageInstaller session status for self-updates.
 * STATUS_PENDING_USER_ACTION carries the system confirmation dialog intent:
 * it is started directly while the app is in the foreground; from the
 * background (Android 10+ blocks background activity starts) a notification
 * with the same PendingIntent asks the user to confirm the install.
 * Terminal statuses turn into short Russian toasts.
 */
class UpdateInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != UpdateManager.ACTION_INSTALL_STATUS) return
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE).orEmpty()
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm: Intent? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (confirm == null) {
                    toast(context, "Система не передала окно подтверждения установки.")
                    return
                }
                if (isAppForeground(context)) {
                    confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    try {
                        context.startActivity(confirm)
                    } catch (_: Exception) {
                        postConfirmNotification(context, confirm)
                    }
                } else {
                    postConfirmNotification(context, confirm)
                }
            }
            PackageInstaller.STATUS_SUCCESS -> {
                UpdateManager.cleanupDownloads(context)
                toast(context, "Обновление установлено.")
            }
            else -> {
                val reason = when (status) {
                    PackageInstaller.STATUS_FAILURE_BLOCKED -> "установка заблокирована"
                    PackageInstaller.STATUS_FAILURE_ABORTED -> "установка отменена"
                    PackageInstaller.STATUS_FAILURE_CONFLICT -> "конфликт с установленной версией"
                    PackageInstaller.STATUS_FAILURE_STORAGE -> "недостаточно места"
                    PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "обновление несовместимо с устройством"
                    PackageInstaller.STATUS_FAILURE_INVALID -> "файл APK повреждён"
                    else -> "ошибка установки"
                }
                val suffix = if (message.isNotBlank()) " ($message)" else ""
                toast(context, "Не удалось установить обновление: $reason$suffix")
            }
        }
    }

    private fun isAppForeground(context: Context): Boolean {
        return try {
            val manager = ContextCompat.getSystemService(context, ActivityManager::class.java)
                ?: return false
            val myPid = android.os.Process.myPid()
            val info = manager.runningAppProcesses?.firstOrNull { it.pid == myPid } ?: return false
            info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
        } catch (_: Exception) {
            false
        }
    }

    private fun postConfirmNotification(context: Context, confirm: Intent) {
        val manager = ContextCompat.getSystemService(context, NotificationManager::class.java)
        if (manager == null) {
            toast(context, "Откройте KADR и подтвердите установку обновления.")
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            manager.getNotificationChannel(CHANNEL_ID) == null
        ) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    context.getString(R.string.update_notification_channel),
                    NotificationManager.IMPORTANCE_HIGH,
                )
            )
        }
        val launch = PendingIntent.getActivity(
            context,
            1001,
            confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_kadr)
            .setColor(ContextCompat.getColor(context, R.color.kadr_gold))
            .setContentTitle(context.getString(R.string.update_notification_title))
            .setContentText(context.getString(R.string.update_notification_text))
            .setContentIntent(launch)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .build()
        try {
            manager.notify(NOTIFICATION_ID, notification)
            toast(context, "Нажмите на уведомление, чтобы подтвердить установку обновления.")
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS not granted on Android 13+: fall back to a toast.
            toast(context, "Откройте KADR и подтвердите установку обновления.")
        }
    }

    private fun toast(context: Context, text: String) {
        Toast.makeText(context.applicationContext, text, Toast.LENGTH_LONG).show()
    }

    companion object {
        private const val CHANNEL_ID = "kadr_updates"
        private const val NOTIFICATION_ID = 8792
    }
}
