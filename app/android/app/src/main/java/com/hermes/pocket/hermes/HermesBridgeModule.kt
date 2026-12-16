package com.hermes.pocket.hermes

import android.content.Context
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * React Native surface of the Moch native runtime (`MochNative` Rust JNI +
 * proot-hosted Hermes / OpenCode).
 */
class HermesBridgeModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

  override fun getName() = "HermesBridge"

  private fun ensureReady() {
    MochNative.ensureInitialized(reactApplicationContext)
  }

  private fun thinkerPrefs() =
      reactApplicationContext.getSharedPreferences(
          HermesRuntime.PREFS_NAME, Context.MODE_PRIVATE)

  /**
   * The persisted thinker is mirrored natively so Application.onCreate can
   * skip booting the Hermes gateway (and its expensive guest venv repair)
   * when OpenCode is the selected thinker. The JS bridge is the writer; the
   * native boot path only reads it.
   */
  @ReactMethod
  fun thinkerGet(promise: Promise) {
    try {
      val value = thinkerPrefs().getString(HermesRuntime.THINKER_KEY, "moch") ?: "moch"
      promise.resolve(value)
    } catch (e: Exception) {
      promise.reject("thinker_get", e.message, e)
    }
  }

  @ReactMethod
  fun thinkerSet(thinker: String, promise: Promise) {
    try {
      val normalized = if (thinker == "opencode") "opencode" else "moch"
      // commit(), not apply(): the choice must survive an immediate force-stop
      // right after onboarding/switching.
      val ok = thinkerPrefs().edit().putString(HermesRuntime.THINKER_KEY, normalized).commit()
      promise.resolve(ok)
    } catch (e: Exception) {
      promise.reject("thinker_set", e.message, e)
    }
  }

  /** Stop the Hermes gateway (switching to the OpenCode thinker; no reason to
   *  keep a booted Hermes supervisor consuming CPU while OC owns chat). */
  @ReactMethod
  fun hermesStop(promise: Promise) {
    try {
      ensureReady()
      MochNative.nativeStopHermesGateway()
      promise.resolve(true)
    } catch (e: Throwable) {
      promise.reject("hermes_stop", e.message ?: e.javaClass.simpleName, e)
    }
  }

  /** Start the Hermes gateway on demand (switching back to the Moch thinker). */
  @ReactMethod
  fun hermesStart(promise: Promise) {
    Thread {
      try {
        ensureReady()
        val launched = MochNative.nativeStartHermesGateway()
        promise.resolve(launched)
      } catch (e: Throwable) {
        promise.reject("hermes_start", e.message ?: e.javaClass.simpleName, e)
      }
    }.start()
  }

  @ReactMethod
  fun status(promise: Promise) {
    val status = HermesRuntime.status()
    val result = Arguments.createMap()
    result.putBoolean("running", status["running"] as Boolean)
    result.putString("pythonVersion", status["pythonVersion"] as String?)
    result.putString("hermesVersion", status["hermesVersion"] as String?)
    promise.resolve(result)
  }

  @ReactMethod
  fun getGateway(promise: Promise) {
    val raw = HermesRuntime.gatewayInfoJson()
    if (raw == null) {
      promise.resolve(null)
      return
    }
    try {
      val obj = org.json.JSONObject(raw)
      val result = Arguments.createMap()
      for (key in obj.keys()) {
        when (val v = obj.get(key)) {
          is Boolean -> result.putBoolean(key, v)
          is Int -> result.putInt(key, v)
          is String -> result.putString(key, v)
          else -> result.putString(key, if (v == org.json.JSONObject.NULL) null else v.toString())
        }
      }
      promise.resolve(result)
    } catch (e: org.json.JSONException) {
      promise.reject("gateway_info", "bad gateway json", e)
    }
  }

  @ReactMethod
  fun stop(promise: Promise) {
    try {
      HermesService.stop(reactApplicationContext)
      promise.resolve(true)
    } catch (e: RuntimeException) {
      promise.reject("hermes_stop", e)
    }
  }

  @ReactMethod
  fun restart(promise: Promise) {
    try {
      HermesService.restartApp(reactApplicationContext)
      promise.resolve(true)
    } catch (e: RuntimeException) {
      promise.reject("hermes_restart", e)
    }
  }

  @ReactMethod
  fun requestBatteryExemption(promise: Promise) {
    try {
      val ctx = reactApplicationContext
      val pm = ctx.getSystemService(android.os.PowerManager::class.java)
      if (pm.isIgnoringBatteryOptimizations(ctx.packageName)) {
        promise.resolve("already")
        return
      }
      val intent =
          android.content.Intent(
              android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
              android.net.Uri.parse("package:${ctx.packageName}"))
      intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
      ctx.startActivity(intent)
      promise.resolve("requested")
    } catch (e: RuntimeException) {
      promise.reject("hermes_battery", e)
    }
  }

  /**
   * The embedded gateway's own log tail (the runtime redirects the proot
   * child's stdout/stderr there). A support surface needs it exactly when the
   * guest will not start — so it reads the file directly, never through it.
   */
  @ReactMethod
  fun runtimeLogTail(maxChars: Int, promise: Promise) {
    Thread {
      try {
        ensureReady()
        // Same home the runtime uses (lib.rs: filesDir/.hermes; $HERMES_HOME wins).
        val homeEnv = System.getenv("HERMES_HOME")
        val home = if (!homeEnv.isNullOrBlank()) java.io.File(homeEnv)
                   else java.io.File(reactApplicationContext.filesDir, ".hermes")
        val path = java.io.File(home, "logs/hermes-guest.log")
        if (!path.exists()) {
          promise.resolve("")
          return@Thread
        }
        val text = path.readText()
        val limit = maxChars.coerceIn(200, 200_000)
        promise.resolve(if (text.length <= limit) text else text.takeLast(limit))
      } catch (e: Throwable) {
        promise.reject("runtime_log", e.message ?: e.javaClass.simpleName, e)
      }
    }.start()
  }

  @ReactMethod
  fun linuxBootstrap(distro: String, promise: Promise) {
    Thread {
      try {
        ensureReady()
        val result = MochNative.nativeLinuxBootstrap(distro)
        android.util.Log.i("MochNative", "linuxBootstrap($distro) -> $result")
        val obj = org.json.JSONObject(result)
        val map = Arguments.createMap()
        map.putBoolean("ok", obj.optBoolean("ok", false))
        map.putString("steps", obj.optJSONArray("steps")?.toString() ?: "[]")
        if (obj.has("error")) map.putString("error", obj.optString("error"))
        promise.resolve(map)
      } catch (e: Throwable) {
        android.util.Log.e("MochNative", "linuxBootstrap failed", e)
        promise.reject("linux_bootstrap", e.message ?: e.javaClass.simpleName, e)
      }
    }.start()
  }

  @ReactMethod
  fun hermesPrepare(promise: Promise) {
    Thread {
      try {
        ensureReady()
        val obj = org.json.JSONObject(MochNative.nativePrepareHermesRuntime())
        val map = Arguments.createMap()
        map.putBoolean("ok", obj.optBoolean("ok", false))
        if (obj.has("error")) map.putString("error", obj.optString("error"))
        promise.resolve(map)
      } catch (e: Throwable) {
        promise.reject("hermes_prepare", e.message ?: e.javaClass.simpleName, e)
      }
    }.start()
  }

  @ReactMethod
  fun hermesEnsure(promise: Promise) {
    Thread {
      try {
        ensureReady()
        val obj = org.json.JSONObject(MochNative.nativeEnsureHermesInstalled())
        val map = Arguments.createMap()
        map.putBoolean("ok", obj.optBoolean("ok", false))
        if (obj.has("error")) map.putString("error", obj.optString("error"))
        promise.resolve(map)
      } catch (e: Throwable) {
        promise.reject("hermes_ensure", e.message ?: e.javaClass.simpleName, e)
      }
    }.start()
  }

  @ReactMethod
  fun opencodeEnsure(password: String, launch: Boolean, promise: Promise) {
    Thread {
      try {
        ensureReady()
        val obj = org.json.JSONObject(MochNative.nativeOpencodeEnsure(password, launch))
        val map = Arguments.createMap()
        map.putBoolean("ok", obj.optBoolean("ok", false))
        if (obj.has("started")) map.putBoolean("started", obj.optBoolean("started"))
        if (obj.has("error")) map.putString("error", obj.optString("error"))
        if (obj.has("log")) map.putString("log", obj.optString("log"))
        val bm = obj.optJSONObject("browser_mcp")
        if (bm != null) {
          val bmap = Arguments.createMap()
          bmap.putBoolean("ok", bm.optBoolean("ok", false))
          if (bm.has("port")) bmap.putInt("port", bm.optInt("port"))
          if (bm.has("error")) bmap.putString("error", bm.optString("error"))
          map.putMap("browser_mcp", bmap)
        }
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("opencode_ensure", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun linuxExec(command: String, timeoutSec: Int?, promise: Promise) {
    Thread {
      try {
        val timeout = timeoutSec ?: 30
        if (timeout < 1 || timeout > 3600) {
          promise.reject("linux_exec_timeout", "timeoutSec must be between 1 and 3600")
          return@Thread
        }
        ensureReady()
        val result = MochNative.nativeLinuxExec(command, timeout)
        val obj = org.json.JSONObject(result)
        val map = Arguments.createMap()
        map.putBoolean("ok", obj.optBoolean("ok", false))
        map.putString("stdout", obj.optString("stdout", ""))
        map.putString("stderr", obj.optString("stderr", ""))
        map.putString("error", obj.optString("error", ""))
        if (obj.has("exit")) map.putInt("exit", obj.optInt("exit"))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("linux_exec", e.message, e)
      }
    }.start()
  }

  /**
   * status().distro is JSON null before any rootfs exists. `optString(key, "")`
   * returns the literal string "null" for a JSON null on Android — which the
   * screens then map to Ubuntu via distroIdFromName. Emit a real null instead
   * (same guard the gateway_info reader above uses).
   */
  private fun distroOrNull(obj: org.json.JSONObject): String? {
    val v = obj.opt("distro")
    return if (v == null || v == org.json.JSONObject.NULL) null else v.toString()
  }

  @ReactMethod
  fun linuxStatus(promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxStatus(false))
      val map = Arguments.createMap()
      map.putBoolean("bootstrapped", obj.optBoolean("bootstrapped", false))
      map.putDouble("sizeMb", obj.optDouble("size_mb", 0.0))
      map.putString("distro", distroOrNull(obj))
      map.putBoolean("reinstallReplaces", obj.optBoolean("reinstall_replaces", false))
      map.putBoolean("guestTree", obj.optBoolean("guest_tree", false))
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("linux_status", e.message, e)
    }
  }

  @ReactMethod
  fun linuxStatusLive(promise: Promise) {
    Thread {
      try {
        ensureReady()
        val obj = org.json.JSONObject(MochNative.nativeLinuxStatus(true))
        val map = Arguments.createMap()
        map.putBoolean("bootstrapped", obj.optBoolean("bootstrapped", false))
        map.putDouble("sizeMb", obj.optDouble("size_mb", 0.0))
        map.putString("distro", distroOrNull(obj))
        map.putBoolean("reinstallReplaces", obj.optBoolean("reinstall_replaces", false))
        map.putBoolean("guestTree", obj.optBoolean("guest_tree", false))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("linux_status_live", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun linuxReset(promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxReset())
      promise.resolve(obj.optBoolean("ok", false))
    } catch (e: Exception) {
      promise.reject("linux_reset", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermProbe(promise: Promise) {
    Thread {
      try {
        ensureReady()
        val obj = org.json.JSONObject(MochNative.nativeLinuxTermProbe())
        val map = Arguments.createMap()
        map.putBoolean("pty", obj.optBoolean("pty", false))
        map.putBoolean("guest", obj.optBoolean("guest", false))
        map.putBoolean("shell", obj.optBoolean("shell", false))
        if (obj.has("error")) map.putString("error", obj.optString("error"))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("linux_term_probe", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun linuxTermStart(cols: Int, rows: Int, promise: Promise) {
    Thread {
      try {
        ensureReady()
        val obj = org.json.JSONObject(MochNative.nativeLinuxTermStart(cols, rows))
        val map = Arguments.createMap()
        map.putBoolean("ok", obj.optBoolean("ok", false))
        map.putBoolean("alreadyRunning", obj.optBoolean("already_running", false))
        if (obj.has("error")) map.putString("error", obj.optString("error"))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("linux_term_start", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun linuxTermWrite(dataB64: String, promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermWrite(dataB64))
      if (obj.optBoolean("ok", false)) promise.resolve(true)
      else promise.reject("linux_term_write", obj.optString("error", "write failed"))
    } catch (e: Exception) {
      promise.reject("linux_term_write", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermDrain(promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermDrain())
      val map = Arguments.createMap()
      val arr = Arguments.createArray()
      val raw = obj.optJSONArray("chunks")
      if (raw != null) {
        for (i in 0 until raw.length()) arr.pushString(raw.optString(i))
      }
      map.putArray("chunks", arr)
      map.putBoolean("alive", obj.optBoolean("alive", false))
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("linux_term_drain", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermReplay(promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermReplay())
      val map = Arguments.createMap()
      map.putString("chunk", obj.optString("chunk", ""))
      map.putBoolean("alive", obj.optBoolean("alive", false))
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("linux_term_replay", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermResize(cols: Int, rows: Int, promise: Promise) {
    try {
      ensureReady()
      MochNative.nativeLinuxTermResize(cols, rows)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("linux_term_resize", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermKill(promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermKill())
      promise.resolve(obj.optBoolean("ok", false))
    } catch (e: Exception) {
      promise.reject("linux_term_kill", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermStartSession(
      sessionId: String,
      cwd: String?,
      cols: Int,
      rows: Int,
      promise: Promise,
  ) {
    Thread {
      try {
        ensureReady()
        val obj =
            org.json.JSONObject(
                MochNative.nativeLinuxTermStartSession(sessionId, cwd, cols, rows))
        val map = Arguments.createMap()
        map.putBoolean("ok", obj.optBoolean("ok", false))
        map.putBoolean("alreadyRunning", obj.optBoolean("already_running", false))
        if (obj.has("error")) map.putString("error", obj.optString("error"))
        promise.resolve(map)
      } catch (e: Exception) {
        promise.reject("linux_term_start_session", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun linuxTermWriteSession(sessionId: String, dataB64: String, promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermWriteSession(sessionId, dataB64))
      if (obj.optBoolean("ok", false)) promise.resolve(true)
      else promise.reject("linux_term_write_session", obj.optString("error", "write failed"))
    } catch (e: Exception) {
      promise.reject("linux_term_write_session", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermDrainSession(sessionId: String, promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermDrainSession(sessionId))
      val map = Arguments.createMap()
      val arr = Arguments.createArray()
      val raw = obj.optJSONArray("chunks")
      if (raw != null) {
        for (i in 0 until raw.length()) arr.pushString(raw.optString(i))
      }
      map.putArray("chunks", arr)
      map.putBoolean("alive", obj.optBoolean("alive", false))
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("linux_term_drain_session", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermReplaySession(sessionId: String, promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermReplaySession(sessionId))
      val map = Arguments.createMap()
      map.putString("chunk", obj.optString("chunk", ""))
      map.putBoolean("alive", obj.optBoolean("alive", false))
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("linux_term_replay_session", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermClearSession(sessionId: String, promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermClearSession(sessionId))
      promise.resolve(obj.optBoolean("ok", false))
    } catch (e: Exception) {
      promise.reject("linux_term_clear_session", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermResizeSession(sessionId: String, cols: Int, rows: Int, promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermResizeSession(sessionId, cols, rows))
      promise.resolve(obj.optBoolean("ok", false))
    } catch (e: Exception) {
      promise.reject("linux_term_resize_session", e.message, e)
    }
  }

  @ReactMethod
  fun linuxTermKillSession(sessionId: String, promise: Promise) {
    try {
      ensureReady()
      val obj = org.json.JSONObject(MochNative.nativeLinuxTermKillSession(sessionId))
      promise.resolve(obj.optBoolean("ok", false))
    } catch (e: Exception) {
      promise.reject("linux_term_kill_session", e.message, e)
    }
  }
}
