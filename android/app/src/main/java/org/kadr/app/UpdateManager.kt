package org.kadr.app

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL

sealed interface UpdateCheckResult {
    data object UpToDate : UpdateCheckResult
    data class Available(val manifest: UpdateManifest) : UpdateCheckResult
    data class Failed(val message: String) : UpdateCheckResult
}

sealed interface UpdateDownloadResult {
    data class Success(val file: File, val manifest: UpdateManifest) : UpdateDownloadResult
    data class Failed(val message: String) : UpdateDownloadResult
}

/**
 * Self-update plumbing: checks the HTTPS manifest, downloads the APK into the
 * app cache, verifies SHA-256, package name, versionCode and signing
 * certificate (must match the installed app, otherwise Android would reject
 * the update anyway) and hands it to PackageInstaller.
 *
 * All network and file work here is blocking; call from a background thread.
 */
object UpdateManager {
    const val ACTION_INSTALL_STATUS = "org.kadr.app.action.INSTALL_STATUS"
    private const val MAX_APK_BYTES = 120L * 1024 * 1024

    @Suppress("DEPRECATION")
    fun installedVersionCode(context: Context): Int {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode.toInt()
        } else {
            info.versionCode
        }
    }

    fun installedVersionName(context: Context): String {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        return info.versionName ?: "?"
    }

    fun check(
        context: Context,
        manifestUrl: String = UpdateManifest.DEFAULT_MANIFEST_URL,
    ): UpdateCheckResult {
        var conn: HttpURLConnection? = null
        return try {
            val url = URL(manifestUrl)
            if (!url.protocol.equals("https", ignoreCase = true)) {
                return UpdateCheckResult.Failed("Манифест обновлений должен загружаться по https.")
            }
            conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 10_000
                readTimeout = 10_000
                instanceFollowRedirects = true
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Cache-Control", "no-cache")
            }
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK) {
                return UpdateCheckResult.Failed("Сервер обновлений ответил HTTP $code.")
            }
            val bytes = readLimited(conn.inputStream, UpdateManifest.MAX_MANIFEST_BYTES)
                ?: return UpdateCheckResult.Failed("Манифест обновлений слишком большой.")
            when (val parsed = UpdateManifest.parse(String(bytes, Charsets.UTF_8))) {
                is UpdateManifest.ParseResult.Invalid -> UpdateCheckResult.Failed(parsed.reason)
                is UpdateManifest.ParseResult.Ok -> {
                    val installed = installedVersionCode(context)
                    if (parsed.manifest.isNewerThan(installed)) {
                        UpdateCheckResult.Available(parsed.manifest)
                    } else {
                        UpdateCheckResult.UpToDate
                    }
                }
            }
        } catch (e: IOException) {
            UpdateCheckResult.Failed("Нет связи с сервером обновлений: ${e.message ?: "сетевая ошибка"}.")
        } catch (e: Exception) {
            UpdateCheckResult.Failed("Не удалось проверить обновления: ${e.message ?: e.javaClass.simpleName}.")
        } finally {
            conn?.disconnect()
        }
    }

    /**
     * Downloads [manifest] into filesDir/updates (not cacheDir: a committed
     * PackageInstaller session keeps reading the file after commit, and the
     * system may evict cache files at any time), verifies the SHA-256, the
     * package name, the versionCode and that the APK is signed by the same key
     * as the installed app. [onProgress] is called with 0..100 from the calling
     * thread.
     */
    fun downloadAndVerify(
        context: Context,
        manifest: UpdateManifest,
        onProgress: (Int) -> Unit,
    ): UpdateDownloadResult {
        val dir = File(context.filesDir, "updates")
        // Only stale partial downloads are removed here; a previously committed
        // APK stays on disk until the install receiver reports a terminal status.
        cleanupPartialDownloads(context)
        if (!dir.exists() && !dir.mkdirs()) {
            return UpdateDownloadResult.Failed("Не удалось создать папку для загрузки обновления.")
        }
        val temp = File(dir, "kadr-${manifest.versionCode}.apk.part")
        val target = File(dir, "kadr-${manifest.versionCode}.apk")
        var conn: HttpURLConnection? = null
        try {
            val url = URL(manifest.apkUrl)
            if (!url.protocol.equals("https", ignoreCase = true)) {
                return UpdateDownloadResult.Failed("Ссылка на APK должна использовать https.")
            }
            conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = true
                setRequestProperty("Accept", "application/vnd.android.package-archive")
                setRequestProperty("Cache-Control", "no-cache")
            }
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK) {
                return UpdateDownloadResult.Failed("Сервер обновлений ответил HTTP $code при загрузке APK.")
            }
            val total = conn.contentLengthLong
            if (total > MAX_APK_BYTES) {
                return UpdateDownloadResult.Failed("APK больше допустимого размера (${total / (1024 * 1024)} МБ).")
            }
            var downloaded = 0L
            var lastPercent = -1
            onProgress(0)
            conn.inputStream.use { input ->
                temp.outputStream().use { output ->
                    val buffer = ByteArray(32 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        downloaded += read
                        if (downloaded > MAX_APK_BYTES) {
                            temp.delete()
                            return UpdateDownloadResult.Failed("APK превысил допустимый размер при загрузке.")
                        }
                        output.write(buffer, 0, read)
                        if (total > 0) {
                            val percent = ((downloaded * 100) / total).toInt().coerceIn(0, 100)
                            if (percent != lastPercent) {
                                lastPercent = percent
                                onProgress(percent)
                            }
                        }
                    }
                }
            }
            if (downloaded < 1024) {
                temp.delete()
                return UpdateDownloadResult.Failed("Скачанный файл слишком мал и не похож на APK.")
            }

            val actual = UpdateCrypto.sha256Hex(temp)
            if (!UpdateCrypto.constantTimeEquals(actual, manifest.sha256.lowercase())) {
                temp.delete()
                return UpdateDownloadResult.Failed("Контрольная сумма SHA-256 не совпадает — файл повреждён или подменён.")
            }

            val pm = context.packageManager
            val archive = pm.getPackageArchiveInfo(temp.absolutePath, 0)
            if (archive == null) {
                temp.delete()
                return UpdateDownloadResult.Failed("Скачанный файл не является корректным APK.")
            }
            if (archive.packageName != context.packageName) {
                temp.delete()
                return UpdateDownloadResult.Failed("APK принадлежит другому приложению (${archive.packageName}).")
            }
            val archiveCode = versionCodeOf(archive)
            val installedCode = installedVersionCode(context).toLong()
            if (archiveCode != manifest.versionCode.toLong()) {
                temp.delete()
                return UpdateDownloadResult.Failed(
                    "Версия в APK ($archiveCode) не совпадает с манифестом (${manifest.versionCode})."
                )
            }
            if (archiveCode <= installedCode) {
                temp.delete()
                return UpdateDownloadResult.Failed("В скачанном APK нет более новой версии.")
            }
            if (!isSignedBySameKey(context, temp)) {
                temp.delete()
                return UpdateDownloadResult.Failed("APK подписан другим ключом и не установится поверх текущего приложения.")
            }

            if (target.exists()) target.delete()
            if (!temp.renameTo(target)) {
                temp.copyTo(target, overwrite = true)
                temp.delete()
            }
            onProgress(100)
            return UpdateDownloadResult.Success(target, manifest)
        } catch (e: IOException) {
            temp.delete()
            return UpdateDownloadResult.Failed("Не удалось скачать обновление: ${e.message ?: "сетевая ошибка"}.")
        } catch (e: Exception) {
            temp.delete()
            return UpdateDownloadResult.Failed("Ошибка загрузки обновления: ${e.message ?: e.javaClass.simpleName}.")
        } finally {
            conn?.disconnect()
        }
    }

    fun canInstallPackages(context: Context): Boolean =
        context.packageManager.canRequestPackageInstalls()

    fun installerSettingsIntent(context: Context): Intent =
        Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${context.packageName}"),
        )

    /** Starts a PackageInstaller session; returns null on success or a Russian error. */
    fun installApk(context: Context, apkFile: File): String? {
        if (!apkFile.isFile) return "Файл обновления не найден — скачайте обновление заново."
        if (!canInstallPackages(context)) {
            return "Нет разрешения на установку обновлений из этого приложения."
        }
        val installer = context.packageManager.packageInstaller
        var sessionId = -1
        return try {
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
            params.setSize(apkFile.length())
            sessionId = installer.createSession(params)
            installer.openSession(sessionId).use { session ->
                session.openWrite("kadr-update.apk", 0, apkFile.length()).use { output ->
                    apkFile.inputStream().use { input -> input.copyTo(output) }
                    session.fsync(output)
                }
                val intent = Intent(context, UpdateInstallReceiver::class.java)
                    .setAction(ACTION_INSTALL_STATUS)
                val pending = PendingIntent.getBroadcast(
                    context,
                    sessionId,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
                )
                session.commit(pending.intentSender)
            }
            null
        } catch (e: Exception) {
            if (sessionId != -1) runCatching { installer.abandonSession(sessionId) }
            "Не удалось запустить установку обновления: ${e.message ?: e.javaClass.simpleName}."
        }
    }

    fun cleanupDownloads(context: Context) {
        val dir = File(context.filesDir, "updates")
        if (dir.isDirectory) dir.listFiles()?.forEach { runCatching { it.delete() } }
    }

    private fun cleanupPartialDownloads(context: Context) {
        val dir = File(context.filesDir, "updates")
        if (dir.isDirectory) {
            dir.listFiles()?.filter { it.name.endsWith(".part") }?.forEach { runCatching { it.delete() } }
        }
    }

    @Suppress("DEPRECATION")
    private fun versionCodeOf(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()

    @Suppress("DEPRECATION")
    private fun signerDigests(info: PackageInfo): Set<String> {
        val certs: Array<Signature>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signing = info.signingInfo ?: return emptySet()
            val current = signing.apkContentsSigners
            if (current != null && current.isNotEmpty()) current else signing.signingCertificateHistory
        } else {
            info.signatures
        }
        return certs.orEmpty().map { UpdateCrypto.sha256Hex(it.toByteArray()) }.toSet()
    }

    private fun isSignedBySameKey(context: Context, apkFile: File): Boolean {
        return try {
            val pm = context.packageManager
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                PackageManager.GET_SIGNING_CERTIFICATES
            } else {
                @Suppress("DEPRECATION")
                PackageManager.GET_SIGNATURES
            }
            val installed = pm.getPackageInfo(context.packageName, flags)
            val archive = pm.getPackageArchiveInfo(apkFile.absolutePath, flags) ?: return false
            val a = signerDigests(installed)
            val b = signerDigests(archive)
            a.isNotEmpty() && a == b
        } catch (_: Exception) {
            false
        }
    }

    private fun readLimited(input: InputStream, limit: Int): ByteArray? {
        input.use { stream ->
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(8 * 1024)
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                if (out.size() + read > limit) return null
                out.write(buffer, 0, read)
            }
            return out.toByteArray()
        }
    }
}
