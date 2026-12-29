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

  private fun bootTimingEnabled(context: Context): Boolean {
    return try {
      android.system.Os.getenv("MOCH_BOOT_TIMING") == "1" ||
          File(context.filesDir, ".hermes/boot-timing.flag").isFile
    } catch (_: Throwable) {
      false
    }
  }

  private fun currentAssetsStamp(context: Context): String? {
    return try {
      val pkgInfo = context.packageManager.getPackageInfo(context.packageName, 0)
      val ver =
          if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
            pkgInfo.longVersionCode
          } else {
            @Suppress("DEPRECATION")
            pkgInfo.versionCode.toLong()
          }
      "${ver}:${pkgInfo.lastUpdateTime}"
    } catch (_: Throwable) {
      null
    }
  }

  @Synchronized
  fun ensureInitialized(context: Context) {
    if (initialized) return
    val timing = bootTimingEnabled(context)
    val t0 = if (timing) android.os.SystemClock.elapsedRealtime() else 0L
    val app = context.applicationContext
    appContext = app

    val cacheDir = File(app.filesDir, ".hermes/cache").apply { mkdirs() }
    val assetOut = File(cacheDir, RUNTIME_ASSET)
    val guestBundleOut = File(cacheDir, GUEST_BUNDLE_ASSET)
    val stampFile = File(cacheDir, ".assets-stamp")
    val expectedStamp = currentAssetsStamp(app)
    val stampMatches =
        expectedStamp != null &&
            stampFile.isFile &&
            runCatching { stampFile.readText().trim() == expectedStamp }.getOrDefault(false) &&
            assetOut.isFile &&
            assetOut.length() > 0 &&
            guestBundleOut.isFile &&
            guestBundleOut.length() > 0

    if (!stampMatches) {
      extractAsset(app, RUNTIME_ASSET, assetOut)
      extractAsset(app, GUEST_BUNDLE_ASSET, guestBundleOut)
      if (expectedStamp != null &&
          assetOut.isFile &&
          assetOut.length() > 0 &&
          guestBundleOut.isFile &&
          guestBundleOut.length() > 0) {
        runCatching { stampFile.writeText("$expectedStamp\n") }
      }
    }
    val tAssets = if (timing) android.os.SystemClock.elapsedRealtime() else 0L

    val res =
        nativeInit(
            app.filesDir.absolutePath,
            app.applicationInfo.nativeLibraryDir,
            assetOut.absolutePath,
            guestBundleOut.absolutePath,
            Process.myPid(),
        )
    if (timing) {
      val tDone = android.os.SystemClock.elapsedRealtime()
      Log.i(
          TAG,
          "[moch-boot-timing] ensureInitialized total=${tDone - t0}ms assets=${tAssets - t0}ms cached=$stampMatches nativeInit=${tDone - tAssets}ms",
      )
    }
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
    // Mobile networks stall and reset mid-download (30–50 MB rootfs tarballs
    // are the big ones): retry transient failures with backoff instead of
    // failing the whole bootstrap on the first hiccup. A definite HTTP 4xx
    // answer (other than 429/408) will not change on retry — fail fast.
    var lastError = ""
    var delayMs = 1_000L
    for (attempt in 1..3) {
      val err = downloadFileOnce(urlStr, destPath)
      if (err.isEmpty()) return ""
      lastError = err
      if (err.startsWith("HTTP 4") && !err.startsWith("HTTP 429") && !err.startsWith("HTTP 408")) {
        return err
      }
      if (attempt < 3) {
        try {
          Thread.sleep(delayMs)
        } catch (e: InterruptedException) {
          return lastError
        }
        delayMs *= 2
      }
    }
    return lastError
  }

  private fun downloadFileOnce(urlStr: String, destPath: String): String {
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
      val expected = conn!!.contentLength
      var written = 0L
      conn!!.inputStream.use { input ->
        FileOutputStream(destFile).use { output ->
          val buf = ByteArray(64 * 1024)
          var zeroStreak = 0
          while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (n == 0) {
              // read(byte[]) must not return 0 for len > 0, but never let a
              // stream spin us forever pretending EOF is progress.
              zeroStreak++
              if (zeroStreak > 1000) return "stalled download from $urlStr"
              continue
            }
            zeroStreak = 0
            written += n
            output.write(buf, 0, n)
          }
        }
      }
      if (expected > 0 && written != expected.toLong()) {
        destFile.delete()
        return "truncated download from $urlStr: got $written of $expected bytes"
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

  /** Called from Rust (`theme_mcp`) over JNI to run one theme tool call in RN. */
  @JvmStatic
  fun themeRpc(request: String): String = ThemeBridge.request(request)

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
  @JvmStatic external fun nativePrepareHermesRuntime(): String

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

  @JvmStatic external fun nativeMobileModelStatusJson(): String

  @JvmStatic external fun nativeMobileModelStart(autoInstall: Boolean): String

  @JvmStatic external fun nativeMobileModelStop(): String
}
