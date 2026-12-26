package com.hermes.pocket.hermes

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Native side of the host-side `moch-theme` MCP server (Rust -> Kotlin -> RN).
 *
 * The Rust server calls `MochNative.themeRpc(requestJson)` over JNI. This
 * singleton emits a `mochThemeRpc` event `{id, payload}` to JS and blocks up
 * to 4 s for `ThemeBridgeModule.reply(id, responseJson)`. If the app has no
 * active JS context the request returns a clear error envelope instead of
 * crashing or hanging.
 */
object ThemeBridge {
  private const val TIMEOUT_MS = 4000L
  private const val TIMEOUT_ENVELOPE =
      "{\"text\":\"The Moch app did not answer the theme request. Ask the user to keep the Moch app open and retry.\",\"is_error\":true}"
  private const val UNAVAILABLE_ENVELOPE =
      "{\"text\":\"The Moch theme bridge is unavailable. Ask the user to keep the Moch app open and retry.\",\"is_error\":true}"

  private val seq = AtomicLong(0)
  private val pending = ConcurrentHashMap<String, Pending>()

  private class Pending {
    val latch = CountDownLatch(1)
    @Volatile var response: String? = null

    fun complete(value: String) {
      if (response == null) {
        response = value
        latch.countDown()
      }
    }
  }

  fun interface Sink {
    fun emit(id: String, payload: String)
  }

  @Volatile private var sink: Sink? = null

  @JvmStatic
  fun setEmitter(next: Sink?) {
    sink = next
  }

  @JvmStatic
  fun reply(id: String, responseJson: String) {
    pending.remove(id)?.complete(responseJson)
  }

  @JvmStatic
  fun request(payload: String): String {
    val emitter = sink ?: return UNAVAILABLE_ENVELOPE
    val id = "theme-${System.currentTimeMillis()}-${seq.incrementAndGet()}"
    val waiter = Pending()
    pending[id] = waiter
    return try {
      emitter.emit(id, payload)
      if (!waiter.latch.await(TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
        TIMEOUT_ENVELOPE
      } else {
        waiter.response ?: TIMEOUT_ENVELOPE
      }
    } catch (e: Throwable) {
      val json = JSONObject()
      json.put(
          "text",
          "The Moch theme bridge failed: ${e.message ?: e.javaClass.simpleName}. Ask the user to keep the Moch app open and retry.",
      )
      json.put("is_error", true)
      json.toString()
    } finally {
      pending.remove(id)
    }
  }
}

/** RN bridge module: installs the emitter sink and receives JS replies. */
class ThemeBridgeModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

  override fun getName() = "ThemeBridge"

  init {
    ThemeBridge.setEmitter { id, payload -> emitToJs(id, payload) }
  }

  private fun emitToJs(id: String, payload: String) {
    try {
      val map = Arguments.createMap()
      map.putString("id", id)
      map.putString("payload", payload)
      reactApplicationContext
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("mochThemeRpc", map)
    } catch (_: Throwable) {
      // No live JS context: request() will time out and return the error envelope.
    }
  }

  @ReactMethod
  fun reply(id: String, responseJson: String) {
    ThemeBridge.reply(id, responseJson)
  }
}
