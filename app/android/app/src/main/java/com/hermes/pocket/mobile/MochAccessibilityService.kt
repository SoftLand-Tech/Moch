package com.hermes.pocket.mobile

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import java.io.ByteArrayOutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The accessibility service behind Moch Mobile Control.
 *
 * Reads a pruned label-first tree, executes label-matched taps/types/scrolls
 * and gestures, and enforces the OS-side safety gate. The relay calls the
 * public `perform*` / `snapshot` methods from its worker thread; anything
 * touching windows is posted back to the main looper.
 */
class MochAccessibilityService : AccessibilityService() {

  data class SnapshotResult(
    val ok: Boolean,
    val app: String,
    val lines: List<String>,
    val flagSecure: Boolean,
    val sensitive: Boolean,
    val allowed: Boolean,
    val hasPassword: Boolean,
    val width: Int,
    val height: Int,
    val ownApp: Boolean = false,
    val message: String? = null,
  )

  data class ActResult(val ok: Boolean, val message: String)

  companion object {
    private const val TAG = "MochA11y"
    @Volatile var instance: MochAccessibilityService? = null
      private set

    fun current(): MochAccessibilityService? = instance
  }

  private val main = Handler(Looper.getMainLooper())
  private val gate = MobileSafetyGate
  private val shotLock = Any()
  private var lastShotAt = 0L
  private var lastShotSecure = false
  private var lastShotPng: String? = null

  override fun onServiceConnected() {
    super.onServiceConnected()
    instance = this
    MobileRuntime.onStop = {
      MobileSafetyGate.stopAll()
      MobileOverlay.hideApproval()
    }
    MobileOverlay.attach(this)
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    // The controller is pull-based (phone_snapshot); no event stream needed.
  }

  override fun onInterrupt() {}

  override fun onUnbind(intent: Intent?): Boolean {
    detachSelf()
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    detachSelf()
    super.onDestroy()
  }

  private fun detachSelf() {
    if (instance === this) instance = null
    MobileOverlay.detach()
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private fun metrics(): DisplayMetrics = resources.displayMetrics

  private fun onMain(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) block() else main.post(block)
  }

  private fun <T> onMainResult(timeoutMs: Long = 8_000, block: () -> T): T? {
    if (Looper.myLooper() == Looper.getMainLooper()) return block()
    val future = CompletableFuture<T>()
    main.post {
      try {
        future.complete(block())
      } catch (t: Throwable) {
        future.completeExceptionally(t)
      }
    }
    return try {
      future.get(timeoutMs, TimeUnit.MILLISECONDS)
    } catch (_: Throwable) {
      null
    }
  }

  private data class WindowProbe(
    val window: AccessibilityWindowInfo,
    val root: AccessibilityNodeInfo?,
    val pkg: String,
  )

  private data class RootProbe(val root: AccessibilityNodeInfo?, val detail: String)

  private fun activeRoot(): AccessibilityNodeInfo? {
    // On MIUI 14 with flagRetrieveInteractiveWindows, both rootInActiveWindow
    // and windows() can keep returning com.hermes.pocket (the floating pill or
    // a stale MainActivity entry) even after Home or another app is on screen.
    // When our Activity is not resumed, skip any own-package root strictly.
    val skipOwn = MobileSafetyGate.isLifecycleTracked() && !MobileSafetyGate.isActivityResumed()
    // Accessibility window APIs are read on the main looper. The relay calls
    // us from a worker thread, and MIUI 14 can return an empty/stale window
    // list off-main (especially during the Home transition).
    val probe = if (Looper.myLooper() == Looper.getMainLooper()) {
      probeActiveRoot(skipOwn)
    } else {
      onMainResult(timeoutMs = 4_000) { probeActiveRoot(skipOwn) }
    }
    if (probe == null) {
      Log.w(
        TAG,
        "activeRoot probe timed out on main looper: skipOwn=$skipOwn tracked=${MobileSafetyGate.isLifecycleTracked()} resumed=${MobileSafetyGate.isActivityResumed()}",
      )
      return null
    }
    if (probe.root == null) {
      Log.i(TAG, "activeRoot=null ${probe.detail}")
    }
    return probe.root
  }

  private fun probeActiveRoot(skipOwn: Boolean): RootProbe {
    val allWindows: List<AccessibilityWindowInfo> = try {
      windows.orEmpty()
    } catch (t: Throwable) {
      Log.w(TAG, "windows() failed: ${t.message}")
      emptyList()
    }
    val probes = allWindows.map { window ->
      val root = try {
        window.root
      } catch (_: Throwable) {
        null
      }
      WindowProbe(window, root, packageOf(root))
    }
    val appProbes = probes.filter { it.window.type == AccessibilityWindowInfo.TYPE_APPLICATION }
    val ordered = appProbes.sortedWith(
      compareByDescending<WindowProbe> { it.window.isFocused }
        .thenByDescending { it.window.isActive }
        .thenByDescending { it.window.layer },
    )
    var skippedOwn = 0
    var nullRoots = 0
    for (probe in ordered) {
      val root = probe.root
      if (root == null) {
        nullRoots++
        continue
      }
      // Ask the system for the current tree before inspecting the package;
      // MIUI can hand back a node cached from before the Home transition.
      try {
        root.refresh()
      } catch (_: Throwable) {
      }
      val pkg = packageOf(root)
      if (skipOwn && pkg == packageName) {
        skippedOwn++
        continue
      }
      return RootProbe(root, "")
    }
    var fallback = try {
      rootInActiveWindow
    } catch (_: Throwable) {
      null
    }
    if (fallback != null) {
      try {
        fallback.refresh()
      } catch (_: Throwable) {
      }
    }
    val fallbackPkg = packageOf(fallback)
    if (fallback != null && !(skipOwn && fallbackPkg == packageName)) {
      return RootProbe(fallback, "")
    }
    // Nothing usable came back. Emit a self-contained diagnostic describing
    // exactly what MIUI returned so the next live run can pin the cause:
    // missing app windows, null roots, or own-package roots filtered out.
    val windowsDesc = probes.joinToString(", ") { p ->
      "${p.window.type}:${p.window.isFocused}:${p.window.isActive}:${p.window.layer}:${p.pkg.ifEmpty { "?" }}"
    }
    val detail = buildString {
      append("skipOwn=").append(skipOwn)
      append(" tracked=").append(MobileSafetyGate.isLifecycleTracked())
      append(" resumed=").append(MobileSafetyGate.isActivityResumed())
      append(" appWindows=").append(appProbes.size)
      append(" skippedOwn=").append(skippedOwn)
      append(" nullRoots=").append(nullRoots)
      append(" rootInActiveWindow=").append(fallbackPkg.ifEmpty { "(none)" })
      append(" windows=[").append(windowsDesc).append("]")
    }
    return RootProbe(null, detail)
  }

  private fun packageOf(root: AccessibilityNodeInfo?): String =
    try {
      root?.packageName?.toString().orEmpty()
    } catch (_: Throwable) {
      ""
    }

  /** True when the active window belongs to Moch itself (settings, handoff, chat). */
  private fun isOwnPackage(pkg: String): Boolean = pkg == packageName

  private fun policyAllowed(pkg: String): Boolean =
    MobileSafety.isAllowedByPolicy(pkg, MobilePrefs.policyMode(this), MobilePrefs.policyPackages(this))

  private fun dispatchSwipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): Boolean {
    return try {
      val path = Path().apply {
        moveTo(x1, y1)
        lineTo(x2, y2)
      }
      val gesture = GestureDescription.Builder()
        .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs.coerceAtLeast(16)))
        .build()
      val latch = CountDownLatch(1)
      val completed = AtomicBoolean(false)
      val accepted = dispatchGesture(
        gesture,
        object : AccessibilityService.GestureResultCallback() {
          override fun onCompleted(g: GestureDescription?) {
            completed.set(true)
            latch.countDown()
          }
          override fun onCancelled(g: GestureDescription?) {
            latch.countDown()
          }
        },
        main,
      )
      if (!accepted) return false
      latch.await(durationMs + 2_000, TimeUnit.MILLISECONDS)
      completed.get()
    } catch (_: Throwable) {
      false
    }
  }

  private fun clickNodeThenGesture(node: AccessibilityNodeInfo, x: Float, y: Float): Boolean {
    val clicked = try {
      node.isClickable && node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
    } catch (_: Throwable) {
      false
    }
    if (clicked) return true
    return dispatchSwipe(x, y, x, y, 60)
  }

  /** Wait a beat so the overlay reticle is visibly painted before the gesture. */
  private fun withReticle(x: Float, y: Float, block: () -> Boolean): Boolean {
    MobileOverlay.showReticle(x, y)
    Thread.sleep(160)
    return block()
  }

  // ── Screenshot probe / capture (API 30+) ──────────────────────────────────

  data class Capture(
    val flagSecure: Boolean,
    val png: String?,
    val width: Int,
    val height: Int,
    val errorCode: Int?,
    val error: String?,
  )

  private fun captureOnce(wantPng: Boolean): Capture {
    if (Build.VERSION.SDK_INT < 30) {
      return Capture(false, null, 0, 0, null, "screenshot requires Android 11+")
    }
    val latch = CountDownLatch(1)
    var code: Int? = null
    var bitmap: Bitmap? = null
    var failure: String? = null
    val direct = Executor { command -> command.run() }
    try {
      takeScreenshot(
        Display.DEFAULT_DISPLAY,
        direct,
        object : AccessibilityService.TakeScreenshotCallback {
          override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
            val buffer = screenshot.hardwareBuffer
            try {
              bitmap = Bitmap.wrapHardwareBuffer(buffer, screenshot.colorSpace)
                ?.copy(Bitmap.Config.ARGB_8888, false)
            } catch (t: Throwable) {
              failure = "screenshot decode: ${t.message}"
            } finally {
              try {
                buffer.close()
              } catch (_: Throwable) {
              }
              latch.countDown()
            }
          }

          override fun onFailure(errorCode: Int) {
            code = errorCode
            latch.countDown()
          }
        },
      )
      if (!latch.await(4, TimeUnit.SECONDS)) return Capture(false, null, 0, 0, null, "screenshot timed out")
    } catch (t: Throwable) {
      return Capture(false, null, 0, 0, null, "screenshot failed: ${t.message}")
    }
    val err = code
    if (err != null) {
      if (err == ERROR_TAKE_SCREENSHOT_SECURE_WINDOW) {
        return Capture(true, null, 0, 0, err, null)
      }
      return Capture(false, null, 0, 0, err, "screenshot error $err")
    }
    val bmp = bitmap ?: return Capture(false, null, 0, 0, null, failure ?: "no screenshot bitmap")
    val secure = looksBlack(bmp)
    val w = bmp.width
    val h = bmp.height
    var png: String? = null
    if (wantPng && !secure) {
      png = try {
        encodePng(bmp)
      } catch (_: Throwable) {
        null
      }
    }
    try {
      bmp.recycle()
    } catch (_: Throwable) {
    }
    return Capture(secure, png, w, h, null, null)
  }

  /**
   * A FLAG_SECURE window is excluded from `takeScreenshot`: older Android
   * versions hand back an all-black buffer instead of an error code. Treat a
   * fully black capture as protected. False positives only hide a screen —
   * the safe direction.
   */
  private fun looksBlack(bitmap: Bitmap): Boolean {
    if (bitmap.width <= 0 || bitmap.height <= 0) return true
    val cols = 16
    val rows = 16
    for (r in 0 until rows) {
      val y = (bitmap.height - 1).toFloat() * r / (rows - 1)
      for (c in 0 until cols) {
        val x = (bitmap.width - 1).toFloat() * c / (cols - 1)
        val pixel = bitmap.getPixel(x.toInt(), y.toInt())
        val red = (pixel shr 16) and 0xFF
        val green = (pixel shr 8) and 0xFF
        val blue = pixel and 0xFF
        if (red > 8 || green > 8 || blue > 8) return false
      }
    }
    return true
  }

  private fun encodePng(source: Bitmap): String {
    val maxSide = 1024
    val scale = minOf(1.0, maxSide.toDouble() / maxOf(source.width, source.height).toDouble())
    val bmp = if (scale < 1.0) {
      Bitmap.createScaledBitmap(
        source,
        (source.width * scale).toInt().coerceAtLeast(1),
        (source.height * scale).toInt().coerceAtLeast(1),
        true,
      )
    } else {
      source
    }
    val out = ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
    if (bmp !== source) bmp.recycle()
    return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
  }

  /**
   * Capture with a tiny cache + one retry when the platform throttles
   * screenshots. `wantPng` returns null when the window is secure.
   */
  private fun screenshot(wantPng: Boolean): Capture {
    synchronized(shotLock) {
      val now = SystemClock.elapsedRealtime()
      if (lastShotAt > 0 && now - lastShotAt < 550) {
        if (!wantPng || lastShotPng != null) {
          return Capture(lastShotSecure, if (wantPng) lastShotPng else null, 0, 0, null, null)
        }
      }
      var attempt = 0
      var cap: Capture
      while (true) {
        cap = captureOnce(wantPng)
        if (cap.errorCode == ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT && attempt == 0) {
          attempt++
          try {
            Thread.sleep(400)
          } catch (_: Throwable) {
          }
          continue
        }
        break
      }
      lastShotAt = SystemClock.elapsedRealtime()
      if (cap.flagSecure) {
        lastShotSecure = true
        lastShotPng = null
      } else if (cap.error == null) {
        lastShotSecure = false
        if (wantPng) lastShotPng = cap.png
      }
      return cap
    }
  }

  // ── Snapshot ─────────────────────────────────────────────────────────────

  fun snapshot(full: Boolean): SnapshotResult {
    val root = activeRoot()
    val pkg = packageOf(root)
    val m = metrics()
    val own = isOwnPackage(pkg)
    if (!policyAllowed(pkg)) {
      return SnapshotResult(
        ok = true, app = pkg, lines = listOf(ScreenScanner.HIDDEN_LINE),
        flagSecure = false, sensitive = MobileSafety.isSensitivePackage(pkg), allowed = false,
        hasPassword = false, width = m.widthPixels, height = m.heightPixels, ownApp = own,
      )
    }
    if (!own && MobileSafety.isSensitivePackage(pkg)) {
      return SnapshotResult(
        ok = true, app = pkg, lines = listOf(ScreenScanner.HIDDEN_LINE),
        flagSecure = false, sensitive = true, allowed = true,
        hasPassword = false, width = m.widthPixels, height = m.heightPixels, ownApp = own,
      )
    }
    val shot = screenshot(false)
    if (shot.flagSecure) {
      return SnapshotResult(
        ok = true, app = pkg, lines = listOf(ScreenScanner.HIDDEN_LINE),
        flagSecure = true, sensitive = false, allowed = true,
        hasPassword = false, width = m.widthPixels, height = m.heightPixels, ownApp = own,
      )
    }
    if (root == null) {
      return SnapshotResult(
        ok = false, app = pkg, lines = emptyList(), flagSecure = false, sensitive = false,
        allowed = true, hasPassword = false, width = m.widthPixels, height = m.heightPixels,
        ownApp = own,
        message = "No active accessibility window — is Moch Mobile Control enabled?",
      )
    }
    val scan = ScreenScanner.scan(root, full)
    // Moch's own settings screen contains the Groq key field (isPassword).
    // A password field there holds no screen-app secret and the text is never
    // read, so it must not turn the user's own control screen into a
    // "protected screen" that blocks every run.
    return SnapshotResult(
      ok = true, app = pkg, lines = scan.lines, flagSecure = false, sensitive = false,
      allowed = true, hasPassword = if (own) false else scan.hasPassword,
      width = m.widthPixels, height = m.heightPixels, ownApp = own,
    )
  }

  fun screenshotBase64(): ActResult {
    val shot = screenshot(true)
    if (shot.flagSecure) return ActResult(false, "FLAG_SECURE: screenshot hidden")
    val png = shot.png ?: return ActResult(false, shot.error ?: "screenshot unavailable")
    return ActResult(true, png)
  }

  // ── Target resolution ─────────────────────────────────────────────────────

  private fun stronger(a: MobileSafety.Risk, b: MobileSafety.Risk): MobileSafety.Risk =
    if (a.ordinal >= b.ordinal) a else b

  private data class TapPlan(
    val entry: ScreenScanner.Entry?,
    val label: String?,
    val x: Float,
    val y: Float,
    val riskLabel: String?,
    val screenRisk: MobileSafety.Risk,
  )

  private fun planTap(target: String?, x: Double?, y: Double?): TapPlan? {
    val root = activeRoot() ?: return null
    val scan = ScreenScanner.scan(root, false, maxLines = 200)
    val entries = scan.entries.filter {
      it.type in setOf("Row", "Button", "Switch", "Tab", "FAB", "Input", "Dialog") &&
        (it.clickable || it.editable || it.checkable)
    }
    val screenRisk = MobileSafety.riskForScreen(scan.lines)
    if (!target.isNullOrBlank()) {
      val match = TargetMatcher.best(target, entries.map { it.label })
      if (match != null) {
        val e = entries[match.index]
        val riskLabel = if (e.password) "${e.label} (isPassword=true)" else e.label
        return TapPlan(e, e.label, e.centerX, e.centerY, riskLabel, screenRisk)
      }
    }
    if (x != null && y != null && x in 0.0..1.0 && y in 0.0..1.0) {
      // Coordinates are a canvas/WebView fallback only: refuse when the screen
      // actually exposed labelled controls.
      if (entries.isEmpty()) {
        val m = metrics()
        return TapPlan(null, target, (x * m.widthPixels).toFloat(), (y * m.heightPixels).toFloat(), target, screenRisk)
      }
    }
    return null
  }

  private fun protectedNow(pkg: String): Pair<Boolean, Boolean> {
    val sensitive = MobileSafety.isSensitivePackage(pkg)
    if (sensitive) return true to true
    val shot = screenshot(false)
    return shot.flagSecure to false
  }

  // ── Actions ───────────────────────────────────────────────────────────────

  fun tap(target: String?, x: Double?, y: Double?): ActResult {
    val root = activeRoot() ?: return ActResult(false, "No active screen")
    val pkg = packageOf(root)
    if (!policyAllowed(pkg)) return ActResult(false, "App is blocked by Mobile Control settings")
    val (isProtected, sensitive) = protectedNow(pkg)
    if (isProtected) {
      // A FLAG_SECURE / sensitive screen has no readable tree. A coordinate tap
      // is still possible after human approval; a label tap would require
      // reading the protected tree, so send the model to handoff instead.
      if (!target.isNullOrBlank()) {
        return ActResult(false, "Protected screen: content is hidden. Call phone_request_handoff — do not read or tap by label.")
      }
      if (x == null || y == null || x !in 0.0..1.0 || y !in 0.0..1.0) {
        return ActResult(false, "Protected screen: only normalized coordinates are possible, after approval")
      }
      val ok = gate.approveAction(this, MobileSafety.Risk.SECURE_SCREEN, "tap", null)
      if (!ok) return ActResult(false, "User did not approve the protected-screen tap")
      val m = metrics()
      val px = (x * m.widthPixels).toFloat()
      val py = (y * m.heightPixels).toFloat()
      val done = withReticle(px, py) { dispatchSwipe(px, py, px, py, 60) }
      return if (done) ActResult(true, "Tapped protected screen at normalized coordinates")
      else ActResult(false, "Gesture failed on protected screen")
    }

    val plan1 = planTap(target, x, y)
    if (plan1 == null) {
      val why = if (target.isNullOrBlank()) "phone_tap needs a target label or normalized x,y"
      else if (x != null && y != null) "target '$target' not found; labelled controls exist on this screen so coordinates were not used"
      else "Target '$target' not found on the current screen. Take a fresh phone_snapshot and use an exact label."
      return ActResult(false, why)
    }
    val risk = stronger(MobileSafety.riskForTap(plan1.riskLabel, pkg, false), plan1.screenRisk)
    if (risk != MobileSafety.Risk.NONE) {
      if (!gate.approveAction(this, risk, "tap", plan1.label)) {
        return ActResult(false, "The user denied the tap on '${plan1.label ?: "coordinates"}' — action not executed.")
      }
      if (target.isNullOrBlank()) {
        // Coordinates need no re-resolution; the human may have changed the
        // screen while approving, so re-check only the protected state.
      } else {
        val root2 = activeRoot() ?: return ActResult(false, "Screen changed while waiting for approval")
        val pkg2 = packageOf(root2)
        if (!policyAllowed(pkg2)) return ActResult(false, "App changed to a blocked app while waiting")
        val (p2, _) = protectedNow(pkg2)
        if (p2) return ActResult(false, "Screen became protected while waiting; not tapping")
        val again = planTap(target, null, null)
          ?: return ActResult(false, "Target '$target' disappeared while waiting for approval")
        val done = executeTapPlan(again, pkg2)
        return if (done) ActResult(true, "Tapped '${again.label}'") else ActResult(false, "Tap failed for '${again.label}'")
      }
    }
    val done = executeTapPlan(plan1, pkg)
    return if (done) ActResult(true, if (plan1.label != null) "Tapped '${plan1.label}'" else "Tapped at normalized coordinates")
    else ActResult(false, "Tap failed for '${plan1.label ?: "coordinates"}'")
  }

  private fun executeTapPlan(plan: TapPlan, pkg: String): Boolean {
    return withReticle(plan.x, plan.y) {
      val entry = plan.entry
      if (entry != null) {
        clickNodeThenGesture(entry.node, plan.x, plan.y)
      } else {
        dispatchSwipe(plan.x, plan.y, plan.x, plan.y, 60)
      }
    }
  }

  private data class InputPlan(
    val entry: ScreenScanner.Entry?,
    val riskLabel: String,
    val screenRisk: MobileSafety.Risk,
  )

  private fun planInput(target: String): InputPlan? {
    val root = activeRoot() ?: return null
    val scan = ScreenScanner.scan(root, false, maxLines = 200)
    val entries = scan.entries.filter { it.editable }
    val match = TargetMatcher.best(target, entries.map { it.label }) ?: return null
    val e = entries[match.index]
    val riskLabel = if (e.password) "${e.label} (isPassword=true)" else e.label
    return InputPlan(e, riskLabel, MobileSafety.riskForScreen(scan.lines))
  }

  private fun setNodeText(node: AccessibilityNodeInfo, text: String): Boolean {
    return try {
      val args = Bundle()
      args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
      node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    } catch (_: Throwable) {
      false
    }
  }

  private fun performImeEnter(node: AccessibilityNodeInfo?): Boolean {
    if (node == null) return false
    if (Build.VERSION.SDK_INT < 30) return false
    return try {
      node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
    } catch (_: Throwable) {
      false
    }
  }

  fun typeText(target: String, text: String, submit: Boolean, clear: Boolean): ActResult {
    val root = activeRoot() ?: return ActResult(false, "No active screen")
    val pkg = packageOf(root)
    if (!policyAllowed(pkg)) return ActResult(false, "App is blocked by Mobile Control settings")
    val (isProtected, _) = protectedNow(pkg)
    if (isProtected) return ActResult(false, "Protected screen: typing is blocked. Call phone_request_handoff.")
    val plan = planInput(target)
      ?: return ActResult(false, "Input '$target' not found. Take a fresh phone_snapshot and use the Input: label.")
    val risk = stronger(MobileSafety.riskForType(plan.riskLabel, text, pkg, false), plan.screenRisk)
    var entry = plan.entry
    if (risk != MobileSafety.Risk.NONE) {
      if (!gate.approveAction(this, risk, "type", plan.entry?.label)) {
        return ActResult(false, "The user denied typing into '${plan.entry?.label}' — action not executed.")
      }
      val again = planInput(target)
        ?: return ActResult(false, "Input '$target' disappeared while waiting for approval")
      entry = again.entry
    }
    val node = entry?.node ?: return ActResult(false, "Input '$target' not available")
    try {
      node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
    } catch (_: Throwable) {
    }
    val existing = if (!node.isPassword) node.text?.toString().orEmpty() else ""
    val replacement = if (!clear && existing.isNotEmpty() && !node.isPassword) existing + text else text
    val set = setNodeText(node, replacement)
    if (!set) return ActResult(false, "Could not set text in '$target'")
    var submitted = false
    if (submit) {
      submitted = performImeEnter(node)
      if (!submitted) {
        val focused = try {
          root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        } catch (_: Throwable) {
          null
        }
        submitted = performImeEnter(focused)
      }
    }
    return if (submit && !submitted) {
      ActResult(true, "Typed into '$target' (submit needs Android 11+)")
    } else {
      ActResult(true, if (submit) "Typed into '$target' and submitted" else "Typed into '$target'")
    }
  }

  fun scroll(direction: String, amount: String): ActResult {
    val root = activeRoot() ?: return ActResult(false, "No active screen")
    val pkg = packageOf(root)
    if (!policyAllowed(pkg)) return ActResult(false, "App is blocked by Mobile Control settings")
    val m = metrics()
    val fraction = when (amount.lowercase()) {
      "small" -> 0.35f
      "large" -> 0.78f
      else -> 0.56f
    }
    val w = m.widthPixels.toFloat()
    val h = m.heightPixels.toFloat()
    val cx = w / 2f
    val cy = h / 2f
    val halfV = h * fraction / 2f
    val halfH = w * fraction / 2f
    // "down" means reveal content below the fold: the finger swipes up.
    val (x1, y1, x2, y2) = when (direction.lowercase()) {
      "down" -> floatArrayOf(cx, cy + halfV, cx, cy - halfV)
      "up" -> floatArrayOf(cx, cy - halfV, cx, cy + halfV)
      "right" -> floatArrayOf(cx + halfH, cy, cx - halfH, cy)
      "left" -> floatArrayOf(cx - halfH, cy, cx + halfH, cy)
      else -> return ActResult(false, "Unknown scroll direction: $direction")
    }
    val ok = withReticle(cx, cy) { dispatchSwipe(x1, y1, x2, y2, 260) }
    return if (ok) ActResult(true, "Scrolled $direction ($amount)")
    else ActResult(false, "Scroll gesture failed")
  }

  fun back(): ActResult = global(AccessibilityService.GLOBAL_ACTION_BACK, "Pressed Back")

  fun home(): ActResult = global(AccessibilityService.GLOBAL_ACTION_HOME, "Went Home")

  private fun global(action: Int, okMessage: String): ActResult {
    val ok = try {
      performGlobalAction(action)
    } catch (_: Throwable) {
      false
    }
    return if (ok) ActResult(true, okMessage) else ActResult(false, "System action failed")
  }

  fun press(key: String): ActResult {
    return when (key.lowercase()) {
      "back" -> back()
      "home" -> home()
      "recent_apps", "recents" -> global(AccessibilityService.GLOBAL_ACTION_RECENTS, "Opened recent apps")
      "notifications" -> global(AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS, "Opened notifications")
      "quick_settings" -> global(AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS, "Opened quick settings")
      "enter" -> pressEnter()
      "delete", "backspace" -> pressDelete()
      else -> ActResult(false, "Unknown key: $key")
    }
  }

  private fun pressEnter(): ActResult {
    val root = activeRoot() ?: return ActResult(false, "No active screen")
    val pkg = packageOf(root)
    val (isProtected, _) = protectedNow(pkg)
    if (isProtected) return ActResult(false, "Protected screen: call phone_request_handoff before sending keys")
    val focused = try {
      root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    } catch (_: Throwable) {
      null
    }
    if (focused == null) return ActResult(false, "No focused input to submit")
    val screenRisk = MobileSafety.riskForScreen(ScreenScanner.scan(root, false, maxLines = 200).lines)
    if (screenRisk != MobileSafety.Risk.NONE && !gate.approveAction(this, screenRisk, "press", "Enter")) {
      return ActResult(false, "The user did not approve pressing Enter on a sensitive screen")
    }
    if (performImeEnter(focused)) return ActResult(true, "Pressed Enter")
    if (Build.VERSION.SDK_INT < 30) return ActResult(false, "Enter key requires Android 11+; tap the Search/Send button instead")
    return ActResult(false, "The focused input rejected the IME enter action")
  }

  private fun pressDelete(): ActResult {
    val root = activeRoot() ?: return ActResult(false, "No active screen")
    val pkg = packageOf(root)
    val (isProtected, _) = protectedNow(pkg)
    if (isProtected) return ActResult(false, "Protected screen: delete is blocked — call phone_request_handoff")
    val focused = try {
      root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
    } catch (_: Throwable) {
      null
    }
    if (focused == null || !focused.isEditable) return ActResult(false, "No focused editable field")
    if (focused.isPassword) return ActResult(false, "Password field: text is not readable, so delete cannot be done safely")
    val screenRisk = MobileSafety.riskForScreen(ScreenScanner.scan(root, false, maxLines = 200).lines)
    if (screenRisk != MobileSafety.Risk.NONE && !gate.approveAction(this, screenRisk, "press", "Delete")) {
      return ActResult(false, "The user did not approve deleting on a sensitive screen")
    }
    val current = focused.text?.toString().orEmpty()
    if (current.isEmpty()) return ActResult(true, "Nothing to delete")
    val ok = setNodeText(focused, current.dropLast(1))
    return if (ok) ActResult(true, "Deleted one character") else ActResult(false, "Could not update the focused field")
  }

  // ── App launch ────────────────────────────────────────────────────────────

  private data class AppInfo(val label: String, val pkg: String)

  private fun launchables(): List<AppInfo> {
    val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    val list = try {
      packageManager.queryIntentActivities(intent, 0)
    } catch (_: Throwable) {
      emptyList()
    }
    val byPkg = LinkedHashMap<String, AppInfo>()
    for (ri in list) {
      val pkg = ri.activityInfo?.applicationInfo?.packageName ?: continue
      if (byPkg.containsKey(pkg)) continue
      val label = try {
        ri.activityInfo.applicationInfo.loadLabel(packageManager).toString().trim()
      } catch (_: Throwable) {
        pkg
      }
      if (label.isNotEmpty()) byPkg[pkg] = AppInfo(label, pkg)
    }
    return byPkg.values.sortedBy { it.label.lowercase() }
  }

  private fun aliasTargets(): Map<String, String> = mapOf(
    "settings" to "com.android.settings",
    "الاعدادات" to "com.android.settings",
    "الضبط" to "com.android.settings",
    "youtube" to "com.google.android.youtube",
    "يوتيوب" to "com.google.android.youtube",
    "maps" to "com.google.android.apps.maps",
    "google maps" to "com.google.android.apps.maps",
    "الخرائط" to "com.google.android.apps.maps",
    "whatsapp" to "com.whatsapp",
    "واتساب" to "com.whatsapp",
    "chrome" to "com.android.chrome",
    "google chrome" to "com.android.chrome",
    "كروم" to "com.android.chrome",
    "gmail" to "com.google.android.gm",
    "جيميل" to "com.google.android.gm",
    "play store" to "com.android.vending",
    "google play" to "com.android.vending",
    "متجر بلاي" to "com.android.vending",
    "instagram" to "com.instagram.android",
    "انستقرام" to "com.instagram.android",
    "telegram" to "org.telegram.messenger",
    "تليجرام" to "org.telegram.messenger",
    "facebook" to "com.facebook.katana",
    "فيسبوك" to "com.facebook.katana",
    "tiktok" to "com.zhiliaoapp.musically",
    "تيك توك" to "com.zhiliaoapp.musically",
    "snapchat" to "com.snapchat.android",
    "سناب شات" to "com.snapchat.android",
    "calendar" to "com.google.android.calendar",
    "التقويم" to "com.google.android.calendar",
    "calculator" to "com.google.android.calculator",
    "الاله الحاسبه" to "com.google.android.calculator",
  )

  fun launchApp(appName: String): ActResult {
    val name = appName.trim()
    if (name.isEmpty()) return ActResult(false, "phone_launch_app needs an app_name")
    val apps = launchables()
    val aliases = aliasTargets()
    val normName = TargetMatcher.normalize(name)
    var pkg: String? = aliases[normName]
    var label: String = name
    if (pkg == null) {
      // Aliases may appear inside a longer phrase ("open settings"); try a
      // token-aware fallback too.
      for ((alias, targetPkg) in aliases) {
        if (normName.contains(alias) && packageManager.getLaunchIntentForPackage(targetPkg) != null) {
          pkg = targetPkg
          label = alias
          break
        }
      }
    }
    if (pkg != null && packageManager.getLaunchIntentForPackage(pkg) == null) pkg = null
    if (pkg == null) {
      val match = TargetMatcher.best(name, apps.map { it.label })
      if (match != null) {
        pkg = apps[match.index].pkg
        label = apps[match.index].label
      }
    }
    val chosen = pkg ?: return ActResult(false, "App '$name' not found among installed launcher apps")
    if (!policyAllowed(chosen)) return ActResult(false, "App '$label' is blocked by Mobile Control settings")
    val risk = MobileSafety.riskForLaunch(name, chosen)
    if (risk != MobileSafety.Risk.NONE) {
      if (!gate.approveAction(this, risk, "launch_app", label)) {
        return ActResult(false, "The user denied opening '$label'")
      }
    }
    val launch = packageManager.getLaunchIntentForPackage(chosen)
      ?: return ActResult(false, "No launch intent for '$label'")
    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
    try {
      startActivity(launch)
    } catch (t: Throwable) {
      return ActResult(false, "Could not open '$label': ${t.message}")
    }
    // Android 10+ blocks background activity starts unless the app is visible
    // or holds SYSTEM_ALERT_WINDOW ("Display over other apps"). The blocked
    // call returns normally, so verify the app actually came to the front.
    if (awaitForegroundPackage(chosen, 1800)) return ActResult(true, "Opened $label")
    // Fallback: when the launcher is in front, tapping the app icon is a
    // user-visible launch the BAL rule allows; no extra permission needed.
    if (launchViaLauncherIcon(label, chosen)) return ActResult(true, "Opened $label (launcher icon)")
    val overlay = try { Settings.canDrawOverlays(this) } catch (_: Throwable) { false }
    val hint = if (!overlay) {
      " Android blocked the background launch. Grant 'Display over other apps' to Moch in Settings → Mobile Control, then retry."
    } else {
      " Android blocked the background launch on this device."
    }
    return ActResult(false, "Could not open '$label'.$hint")
  }

  /** Poll the active window package until the target app is really in front. */
  private fun awaitForegroundPackage(expected: String, timeoutMs: Long): Boolean {
    val deadline = SystemClock.elapsedRealtime() + timeoutMs
    while (SystemClock.elapsedRealtime() < deadline) {
      if (packageOf(activeRoot()) == expected) return true
      try {
        Thread.sleep(120)
      } catch (_: InterruptedException) {
        return false
      }
    }
    return false
  }

  /**
   * Last-resort launch: on the launcher, click the app icon whose label matches.
   * Only used when startActivity was silently dropped by background-launch
   * restrictions and the launcher is the active window.
   */
  private fun launchViaLauncherIcon(label: String, expectedPackage: String): Boolean {
    val root = activeRoot() ?: return false
    val active = packageOf(root)
    val homeIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
    val homePkg = try {
      packageManager.resolveActivity(homeIntent, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
    } catch (_: Throwable) {
      null
    }
    if (active.isEmpty() || (homePkg != null && active != homePkg)) return false
    val entries = ScreenScanner.scan(root, false, maxLines = 300).entries.filter { it.clickable }
    val match = TargetMatcher.best(label, entries.map { it.label }) ?: return false
    val entry = entries[match.index]
    val clicked = try {
      entry.node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
    } catch (_: Throwable) {
      false
    }
    if (!clicked) return false
    return awaitForegroundPackage(expectedPackage, 2500)
  }

  fun waitSeconds(seconds: Double): ActResult {
    val clamped = seconds.coerceIn(0.5, 10.0)
    val end = SystemClock.elapsedRealtime() + (clamped * 1000).toLong()
    while (SystemClock.elapsedRealtime() < end) {
      if (MobileRuntime.isStopped()) return ActResult(false, "Stopped by the user")
      val left = end - SystemClock.elapsedRealtime()
      try {
        Thread.sleep(minOf(left, 100L).coerceAtLeast(10L))
      } catch (_: InterruptedException) {
        return ActResult(false, "Stopped by the user")
      }
    }
    return ActResult(true, "Waited ${String.format("%.1f", clamped)}s")
  }

  fun requestHandoff(reason: String, riskLevel: String): Boolean {
    val risk = when (riskLevel.trim().lowercase()) {
      "sensitive" -> "sensitive"
      "secure_screen" -> "secure_screen"
      else -> "confirm"
    }
    return MobileSafetyGate.requestTakeover(this, reason, risk)
  }
}
