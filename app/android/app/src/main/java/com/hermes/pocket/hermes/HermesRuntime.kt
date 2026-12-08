package com.hermes.pocket.hermes

import android.content.Context
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/**
 * Lifecycle owner for the Moch native Rust runtime + proot-hosted Hermes gateway.
 */
object HermesRuntime {
  private const val TAG = "MochHermes"
  private val bootAttempted = AtomicBoolean(false)

  val isRunning: Boolean
    get() = MochNative.isInitialized()

  /** Idempotent; safe to call from Application.onCreate. */
  fun start(context: Context) {
    if (!bootAttempted.compareAndSet(false, true)) return
    val appContext = context.applicationContext
    Thread(
        {
          val timing =
              try {
                android.system.Os.getenv("MOCH_BOOT_TIMING") == "1" ||
                    java.io.File(appContext.filesDir, ".hermes/boot-timing.flag").isFile
              } catch (_: Throwable) {
                false
              }
          val t0 = if (timing) android.os.SystemClock.elapsedRealtime() else 0L
          try {
            MochNative.ensureInitialized(appContext)
            val tInit = if (timing) android.os.SystemClock.elapsedRealtime() else 0L
            val launched = MochNative.nativeStartHermesGateway()
            if (timing) {
              val tLaunch = android.os.SystemClock.elapsedRealtime()
              Log.i(
                  TAG,
                  "[moch-boot-timing] HermesRuntime.start ensureInitialized=${tInit - t0}ms nativeStartHermesGateway=${tLaunch - tInit}ms",
              )
            }
            Log.i(TAG, "rust runtime initialized; hermes proot gateway launched=$launched")
          } catch (e: Throwable) {
            Log.e(TAG, "native runtime boot failed", e)
          }
        },
        "moch-hermes-boot",
    )
        .apply { isDaemon = false }
        .start()
  }

  fun status(): Map<String, Any?> {
    if (!isRunning) {
      return mapOf("running" to false, "pythonVersion" to null, "hermesVersion" to null)
    }
    return try {
      val obj = JSONObject(MochNative.nativeStatusJson())
      mapOf(
          "running" to obj.optBoolean("running", false),
          "pythonVersion" to obj.optString("pythonVersion", "").ifEmpty { null },
          "hermesVersion" to obj.optString("hermesVersion", "").ifEmpty { null },
      )
    } catch (e: Throwable) {
      Log.w(TAG, "status probe failed", e)
      mapOf("running" to false, "pythonVersion" to null, "hermesVersion" to null)
    }
  }

  /** JSON snapshot of the proot-hosted gateway (port/token/state) for the bridge. */
  fun gatewayInfoJson(): String? {
    if (!isRunning) return null
    return try {
      MochNative.nativeGatewayInfoJson()
    } catch (e: Throwable) {
      Log.w(TAG, "gateway probe failed", e)
      null
    }
  }
}
