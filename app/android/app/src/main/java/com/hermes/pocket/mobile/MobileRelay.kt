package com.hermes.pocket.mobile

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Loopback relay for the accessibility service — the `CdpRelay.kt` pattern
 * applied to phone control.
 *
 * `127.0.0.1:9338/<token>/…` with the token minted once per install and
 * persisted at `<HERMES_HOME>/mobile/relay.json`. The Rust MCP server and the
 * React Native controller both speak this JSON protocol. The relay never
 * exposes a wildcard bind; another app on the phone is rejected by the token.
 */
object MobileRelay {
  private const val TAG = "MochMobileRelay"
  private const val PREFERRED_PORT = 9338
  private const val MAX_LINE = 64 * 1024
  private const val MAX_BODY = 4 * 1024 * 1024

  data class Status(
    val running: Boolean,
    val port: Int,
    val token: String?,
    val lastError: String?,
  )

  private val running = AtomicBoolean(false)
  private var server: ServerSocket? = null
  @Volatile private var appContext: Context? = null
  @Volatile private var port: Int = 0
  @Volatile private var token: String = ""
  @Volatile private var lastError: String? = null
  private val actionLock = Any()

  fun status(): Status = Status(running.get(), port, token.ifEmpty { null }, lastError)

  fun start(context: Context, preferPort: Int = PREFERRED_PORT) {
    if (running.get()) return
    appContext = context.applicationContext
    lastError = null
    val srv = ServerSocket()
    val loopback = InetAddress.getByName("127.0.0.1")
    try {
      srv.reuseAddress = true
      srv.bind(InetSocketAddress(loopback, preferPort), 16)
    } catch (e: Exception) {
      try {
        srv.bind(InetSocketAddress(loopback, 0), 16)
      } catch (e2: Exception) {
        lastError = "bind failed: $e2"
        log("bind failed on $preferPort and ephemeral: $e2")
        return
      }
    }
    server = srv
    port = srv.localPort
    token = loadOrCreateToken()
    writeState(pid = android.os.Process.myPid())
    running.set(true)
    Thread({
      while (running.get()) {
        val client = try {
          srv.accept()
        } catch (e: Exception) {
          if (running.get()) {
            lastError = "accept failed: $e"
            log("accept failed: $e")
          }
          break
        }
        Thread({ handleConnection(client) }, "mobile-relay-conn").apply {
          isDaemon = true
          start()
        }
      }
    }, "mobile-relay-accept").apply {
      isDaemon = true
      start()
    }
    log("relay up on 127.0.0.1:$port")
  }

  fun stop() {
    MobileSafetyGate.stopAll()
    running.set(false)
    try {
      server?.close()
    } catch (_: Exception) {
    }
    server = null
    if (appContext != null) writeState(pid = 0)
    log("relay stopped")
  }

  private fun hermesHome(): File {
    val env = System.getenv("HERMES_HOME")
    return if (!env.isNullOrBlank()) File(env) else File(appContext!!.filesDir, ".hermes")
  }

  private fun stateFile(): File {
    val dir = File(hermesHome(), "mobile")
    dir.mkdirs()
    return File(dir, "relay.json")
  }

  private fun loadOrCreateToken(): String {
    val f = stateFile()
    try {
      val existing = JSONObject(f.readText()).optString("token", "")
      if (existing.isNotEmpty()) return existing
    } catch (_: Exception) {
    }
    val fresh = UUID.randomUUID().toString().replace("-", "")
    try {
      f.writeText(JSONObject().put("token", fresh).toString())
    } catch (e: Exception) {
      lastError = "token persist failed: $e"
    }
    return fresh
  }

  private fun writeState(pid: Int) {
    try {
      stateFile().writeText(
        JSONObject()
          .put("token", token)
          .put("port", port)
          .put("pid", pid)
          .toString(),
      )
    } catch (e: Exception) {
      lastError = "state write failed: $e"
    }
  }

  private fun log(message: String) {
    try {
      Log.i(TAG, message)
    } catch (_: Throwable) {
    }
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────

  private class Head(
    val method: String,
    val path: String,
    val headers: Map<String, String>,
    val body: ByteArray,
  )

  private fun handleConnection(client: Socket) {
    try {
      client.soTimeout = 30_000
      client.tcpNoDelay = true
      val input = BufferedInputStream(client.getInputStream(), 16 * 1024)
      val out = client.getOutputStream()
      val head = readHead(input)
      val segs = head.path.trimStart('/').split('/')
      if (token.isEmpty() || segs.firstOrNull() != token) {
        writeJsonStatus(out, 403, JSONObject().put("ok", false).put("error", "forbidden"))
        return
      }
      val inner = "/" + segs.drop(1).joinToString("/")
      route(head, inner, out)
    } catch (e: Exception) {
      try {
        writeJsonStatus(client.getOutputStream(), 400, JSONObject().put("ok", false).put("error", "bad request: ${e.message}"))
      } catch (_: Exception) {
      }
    } finally {
      try {
        client.close()
      } catch (_: Exception) {
      }
    }
  }

  private fun route(head: Head, inner: String, out: OutputStream) {
    val body = if (head.body.isEmpty()) JSONObject() else parseJson(head.body)
    when {
      inner == "/status" && head.method == "GET" ->
        writeJsonStatus(out, 200, JSONObject()
          .put("ok", true)
          .put("running", running.get())
          .put("port", port)
          .put("accessibilityEnabled", MochAccessibilityService.current() != null))
      inner == "/stop" && head.method == "POST" -> {
        MobileSafetyGate.stopAll()
        MobileRuntime.requestStop()
        writeJsonStatus(out, 200, JSONObject().put("ok", true))
      }
      inner == "/clear_stop" && head.method == "POST" -> {
        MobileRuntime.clearStop()
        writeJsonStatus(out, 200, JSONObject().put("ok", true))
      }
      inner == "/trace" && head.method == "POST" -> {
        val ctx = appContext
        if (ctx == null) {
          writeJsonStatus(out, 200, JSONObject().put("ok", false).put("error", "relay context unavailable"))
        } else {
          writeJsonStatus(out, 200, MobileTrace.append(ctx, head.body))
        }
      }
      inner in SET_OF_ACTIONS && head.method != "POST" -> {
        writeJsonStatus(out, 405, JSONObject().put("ok", false).put("error", "use POST on $inner"))
      }
      inner in SET_OF_ACTIONS -> {
        val result = synchronized(actionLock) { actionRoute(inner, body) }
        writeJsonStatus(out, 200, result)
      }
      else -> writeJsonStatus(out, 404, JSONObject().put("ok", false).put("error", "no route: $inner"))
    }
  }

  private fun actionRoute(inner: String, body: JSONObject): JSONObject {
    val svc = MochAccessibilityService.current()
      ?: return JSONObject().put("ok", false)
        .put("error", "Moch Mobile Control accessibility service is not enabled. Enable it in Settings → Mobile Control.")
    if (MobileRuntime.isStopped() && inner != "/clear_stop") {
      return JSONObject().put("ok", false).put("error", "Stopped by the user. Press Run to start a new task.")
    }
    return when (inner) {
      "/snapshot" -> {
        val r = svc.snapshot(body.optBoolean("full", false))
        val lines = JSONArray()
        r.lines.forEach { lines.put(it) }
        JSONObject()
          .put("ok", r.ok)
          .put("app", r.app)
          .put("lines", lines)
          .put("flagSecure", r.flagSecure)
          .put("sensitive", r.sensitive)
          .put("allowed", r.allowed)
          .put("hasPassword", r.hasPassword)
          .put("width", r.width)
          .put("height", r.height)
          .put("ownApp", r.ownApp)
          .put("error", r.message ?: JSONObject.NULL)
      }
      "/tap" -> {
        val target = if (body.has("target") && !body.isNull("target")) body.optString("target", "") else null
        val x = if (body.has("x") && !body.isNull("x")) body.optDouble("x", Double.NaN).takeIf { !it.isNaN() } else null
        val y = if (body.has("y") && !body.isNull("y")) body.optDouble("y", Double.NaN).takeIf { !it.isNaN() } else null
        val r = svc.tap(target, x, y)
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/type" -> {
        val r = svc.typeText(
          body.optString("target", ""),
          body.optString("text", ""),
          body.optBoolean("submit", false),
          body.optBoolean("clear", false),
        )
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/scroll" -> {
        val r = svc.scroll(body.optString("direction", "down"), body.optString("amount", "medium"))
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/back" -> {
        val r = svc.back()
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/home" -> {
        val r = svc.home()
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/launch_app" -> {
        val r = svc.launchApp(body.optString("app_name", ""))
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/press" -> {
        val r = svc.press(body.optString("key", ""))
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/wait" -> {
        val seconds = body.optDouble("seconds", 1.0).takeIf { !it.isNaN() } ?: 1.0
        val r = svc.waitSeconds(seconds)
        JSONObject().put("ok", r.ok).put("message", r.message)
      }
      "/request_handoff" -> {
        val accepted = svc.requestHandoff(
          body.optString("reason", ""),
          body.optString("risk_level", "confirm"),
        )
        JSONObject()
          .put("ok", true)
          .put("accepted", accepted)
          .put("message", if (accepted) "The human took over the phone." else "Control was NOT handed over.")
      }
      "/screenshot" -> {
        val r = svc.screenshotBase64()
        if (!r.ok) {
          JSONObject().put("ok", false).put("error", r.message).put("flagSecure", r.message.contains("FLAG_SECURE"))
        } else {
          val m = svc.resources.displayMetrics
          JSONObject().put("ok", true).put("png_base64", r.message).put("width", m.widthPixels).put("height", m.heightPixels)
        }
      }
      else -> JSONObject().put("ok", false).put("error", "unknown action: $inner")
    }
  }

  private val SET_OF_ACTIONS = setOf(
    "/snapshot", "/tap", "/type", "/scroll", "/back", "/home", "/launch_app",
    "/press", "/wait", "/request_handoff", "/screenshot",
  )

  private fun parseJson(body: ByteArray): JSONObject {
    if (body.isEmpty()) return JSONObject()
    return try {
      JSONObject(String(body, StandardCharsets.UTF_8))
    } catch (_: Exception) {
      JSONObject()
    }
  }

  private fun readHead(input: InputStream): Head {
    val requestLine = readLine(input) ?: throw EOFException("empty request")
    if (requestLine.length > MAX_LINE) throw EOFException("request line too long")
    val parts = requestLine.split(" ")
    if (parts.size < 3) throw EOFException("malformed request line")
    val headers = HashMap<String, String>()
    while (true) {
      val line = readLine(input) ?: break
      if (line.isEmpty()) break
      val idx = line.indexOf(':')
      if (idx > 0) headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
    }
    val length = headers["content-length"]?.toIntOrNull()?.coerceIn(0, MAX_BODY) ?: 0
    val body = if (length > 0) {
      val buf = ByteArray(length)
      var off = 0
      while (off < length) {
        val n = input.read(buf, off, length - off)
        if (n < 0) break
        off += n
      }
      buf.copyOf(off)
    } else {
      ByteArray(0)
    }
    return Head(parts[0].uppercase(), parts[1], headers, body)
  }

  private fun readLine(input: InputStream): String? {
    val sb = StringBuilder(80)
    while (true) {
      val b = input.read()
      if (b == -1) return if (sb.isEmpty()) null else sb.toString()
      if (b == '\n'.code) {
        if (sb.isNotEmpty() && sb[sb.length - 1] == '\r') sb.setLength(sb.length - 1)
        return sb.toString()
      }
      sb.append(b.toChar())
      if (sb.length > MAX_LINE) throw EOFException("line too long")
    }
  }

  private fun writeJsonStatus(out: OutputStream, code: Int, obj: JSONObject) {
    val bodyBytes = obj.toString().toByteArray(StandardCharsets.UTF_8)
    val head = "HTTP/1.1 $code ${reason(code)}\r\nContent-Type: application/json; charset=UTF-8\r\n" +
      "Content-Length: ${bodyBytes.size}\r\nConnection: close\r\n\r\n"
    out.write(head.toByteArray(StandardCharsets.ISO_8859_1))
    out.write(bodyBytes)
    out.flush()
  }

  private fun reason(code: Int): String = when (code) {
    200 -> "OK"
    400 -> "Bad Request"
    403 -> "Forbidden"
    404 -> "Not Found"
    405 -> "Method Not Allowed"
    500 -> "Internal Server Error"
    else -> "Error"
  }
}
