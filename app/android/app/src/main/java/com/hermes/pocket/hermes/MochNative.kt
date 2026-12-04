package com.hermes.pocket.hermes

import android.content.Context
import android.os.Process
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * JNI bridge to the native Rust runtime (`libmoch_runtime.so`).
 *
 * Replaces Chaquopy on the host side: owns Linux rootfs provisioning, proot
 * spawning, PTY terminal sessions, OpenCode supervision, the browser MCP
 * adapter, and supervising Hermes inside the proot Linux guest.
 */
object MochNative {
  private const val TAG = "MochNative"
  private const val RUNTIME_ASSET = "moch-hermes-runtime.tgz"
  // Ready-to-run Alpine guest bundle (proot + libs + Alpine rootfs) packed by
  // scripts/package-alpine-guest.sh — the "alpine" distro bootstraps offline
  // from this file; missing it only breaks that one distro choice.
  private const val GUEST_BUNDLE_ASSET = "moch-alpine-guest.tgz"

  @Volatile private var appContext: Context? = null
  @Volatile private var initialized = false

  fun isInitialized(): Boolean = initialized

  init {
    System.loadLibrary("moch_runtime")
  }

  @Synchronized
  fun ensureInitialized(context: Context) {
    if (initialized) return
    val app = context.applicationContext
    appContext = app

    val cacheDir = File(app.filesDir, ".hermes/cache").apply { mkdirs() }
    val assetOut = File(cacheDir, RUNTIME_ASSET)
    extractAsset(app, RUNTIME_ASSET, assetOut)
    val guestBundleOut = File(cacheDir, GUEST_BUNDLE_ASSET)
    extractAsset(app, GUEST_BUNDLE_ASSET, guestBundleOut)

    val res =
        nativeInit(
            app.filesDir.absolutePath,
            app.applicationInfo.nativeLibraryDir,
            assetOut.absolutePath,
            guestBundleOut.absolutePath,
            Process.myPid(),
        )
    Log.i(TAG, "nativeInit: $res")
    initialized = true
  }

  private fun extractAsset(context: Context, asset: String, dest: File) {
    try {
      context.assets.open(asset).use { input ->
        val tmp = File(dest.parentFile, "$asset.tmp")
        FileOutputStream(tmp).use { output -> input.copyTo(output) }
        if (dest.exists()) dest.delete()
        tmp.renameTo(dest)
      }
    } catch (e: Exception) {
      Log.w(TAG, "failed extracting $asset: ${e.message}")
    }
  }

  /** Called from Rust over JNI to download pinned artifacts using Android TLS. */
  @JvmStatic
  fun downloadFile(urlStr: String, destPath: String): String {
    var conn: HttpURLConnection? = null
    return try {
      var currentUrl = urlStr
      var redirects = 0
      while (true) {
        val url = URL(currentUrl)
        conn =
            (url.openConnection() as HttpURLConnection).apply {
              instanceFollowRedirects = false
              connectTimeout = 30_000
              readTimeout = 120_000
              setRequestProperty("User-Agent", "Moch/1.0")
            }
        val code = conn.responseCode
        if (code in 300..399) {
          val loc = conn.getHeaderField("Location") ?: return "redirect without Location ($code)"
          conn.disconnect()
          redirects++
          if (redirects > 8) return "too many redirects"
          currentUrl = URL(url, loc).toString()
          continue
        }
        if (code !in 200..299) {
          return "HTTP $code downloading $urlStr"
        }
        break
      }
      val destFile = File(destPath)
      destFile.parentFile?.mkdirs()
      conn!!.inputStream.use { input ->
        FileOutputStream(destFile).use { output ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            output.write(buf, 0, n)
          }
        }
      }
      ""
    } catch (e: Throwable) {
      "${e.javaClass.simpleName}: ${e.message}"
    } finally {
      conn?.disconnect()
    }
  }

  /** Called from Rust control server over JNI when a guest cron execution finishes. */
  @JvmStatic
  fun postCronKnock(title: String, text: String) {
    val ctx = appContext ?: return
    CronKnockNotifier(ctx).knock(title, text)
  }

  @JvmStatic
  external fun nativeInit(
      filesDir: String,
      nativeLibDir: String,
      runtimeAssetTar: String,
      guestBundleTar: String,
      hostPid: Int,
  ): String

  @JvmStatic external fun nativeStatusJson(): String

  @JvmStatic external fun nativeGatewayInfoJson(): String

  @JvmStatic external fun nativeStartHermesGateway(): Boolean

  @JvmStatic external fun nativeEnsureHermesInstalled(): String

  @JvmStatic external fun nativeStopHermesGateway()

  @JvmStatic external fun nativeNotifyBrowserGate(active: Boolean, port: Int, token: String)

  @JvmStatic external fun nativeLinuxBootstrap(distro: String): String

  @JvmStatic external fun nativeLinuxExec(command: String, timeoutSec: Int): String

  @JvmStatic external fun nativeLinuxStatus(walk: Boolean): String

  @JvmStatic external fun nativeLinuxReset(): String

  @JvmStatic external fun nativeLinuxTermProbe(): String

  @JvmStatic external fun nativeLinuxTermStart(cols: Int, rows: Int): String

  @JvmStatic external fun nativeLinuxTermWrite(dataB64: String): String

  @JvmStatic external fun nativeLinuxTermDrain(): String

  @JvmStatic external fun nativeLinuxTermReplay(): String

  @JvmStatic external fun nativeLinuxTermResize(cols: Int, rows: Int): String

  @JvmStatic external fun nativeLinuxTermKill(): String

  @JvmStatic
  external fun nativeLinuxTermStartSession(
      sessionId: String,
      cwd: String?,
      cols: Int,
      rows: Int,
  ): String

  @JvmStatic external fun nativeLinuxTermWriteSession(sessionId: String, dataB64: String): String

  @JvmStatic external fun nativeLinuxTermDrainSession(sessionId: String): String

  @JvmStatic external fun nativeLinuxTermReplaySession(sessionId: String): String

  @JvmStatic external fun nativeLinuxTermClearSession(sessionId: String): String

  @JvmStatic
  external fun nativeLinuxTermResizeSession(sessionId: String, cols: Int, rows: Int): String

  @JvmStatic external fun nativeLinuxTermKillSession(sessionId: String): String

  @JvmStatic external fun nativeOpencodeEnsure(password: String, launch: Boolean): String

  @JvmStatic external fun nativeOpencodeStop(): String

  @JvmStatic external fun nativeOpencodeStatus(password: String): String
}
