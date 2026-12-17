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
  const val PREFS_NAME = "moch_runtime_prefs"
  const val THINKER_KEY = "thinker"
  private val bootAttempted = AtomicBoolean(false)

  val isRunning: Boolean
    get() = MochNative.isInitialized()

  /** True when OpenCode is the selected thinker (mirrored from JS). */
  fun isOpenCodeThinker(context: Context): Boolean {
    return try {
      context.applicationContext
          .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
          .getString(THINKER_KEY, "moch") == "opencode"
    } catch (_: Throwable) {
      false
    }
  }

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
            if (isOpenCodeThinker(appContext)) {
              Log.i(TAG, "rust runtime initialized; Hermes gateway skipped (OpenCode thinker)")
              return@Thread
            }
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
