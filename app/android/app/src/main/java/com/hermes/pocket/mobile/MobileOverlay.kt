package com.hermes.pocket.mobile

import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject

/**
 * The accessibility-overlay HUD.
 *
 * Everything here is `TYPE_ACCESSIBILITY_OVERLAY` (never
 * SYSTEM_ALERT_WINDOW): the tap reticle, the draggable Stop + push-to-talk
 * pill, and the blocking approval card used when the app is in the background.
 *
 * All window mutations run on the main looper. The service calls [attach] /
 * [detach]; the relay can call [showReticle] from its worker thread.
 */
object MobileOverlay {
  private val main = Handler(Looper.getMainLooper())
  @Volatile private var service: MochAccessibilityService? = null
  @Volatile private var wm: WindowManager? = null
  private var pill: View? = null
  private var reticle: View? = null
  private var approval: View? = null
  private var approvalId: String? = null

  private fun dp(context: Context, value: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), context.resources.displayMetrics).toInt()

  fun isPillVisible(): Boolean = pill != null

  fun attach(service: MochAccessibilityService) {
    this.service = service
    this.wm = service.getSystemService(WindowManager::class.java)
    main.post { refreshPill() }
  }

  fun detach() {
    main.post {
      removeReticle()
      removeApproval()
      removePill()
    }
    service = null
    wm = null
  }

  /** Re-evaluate the pill visibility after a settings toggle. */
  fun refreshPill() {
    main.post {
      val s = service ?: return@post
      if (MobilePrefs.enabled(s) && MobilePrefs.overlayEnabled(s)) showPillOnMain(s) else removePill()
    }
  }

  private fun removeView(view: View?) {
    if (view == null) return
    try {
      wm?.removeView(view)
    } catch (_: Exception) {
    }
  }

  private fun removeReticle() {
    removeView(reticle)
    reticle = null
  }

  fun removePill() {
    removeView(pill)
    pill = null
  }

  private fun removeApproval() {
    removeView(approval)
    approval = null
    approvalId = null
  }

  private fun overlayParams(w: Int, h: Int, focusable: Boolean = false, touchable: Boolean = true): WindowManager.LayoutParams {
    var flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
      WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
      WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
    if (!touchable) flags = flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
    return WindowManager.LayoutParams(
      w, h, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY, flags, PixelFormat.TRANSLUCENT,
    ).also { it.gravity = Gravity.TOP or Gravity.START }
  }

  /** Brief non-focusable, non-touchable ripple right before a tap/swipe. */
  fun showReticle(x: Float, y: Float) {
    main.post {
      val s = service ?: return@post
      val manager = wm ?: return@post
      removeReticle()
      val size = dp(s, 42)
      val ring = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(Color.parseColor("#33FFFFFF"))
        setStroke(dp(s, 2), Color.parseColor("#FFF06A3A"))
      }
      val v = View(s).apply { background = ring }
      val params = overlayParams(size, size, touchable = false)
      params.x = (x - size / 2f).toInt()
      params.y = (y - size / 2f).toInt()
      try {
        manager.addView(v, params)
        reticle = v
        main.postDelayed({ if (reticle === v) removeReticle() }, 220L)
      } catch (_: Exception) {
      }
    }
  }

  // ── Floating Stop + push-to-talk pill ────────────────────────────────────

  private fun showPillOnMain(s: MochAccessibilityService) {
    if (pill != null) return
    val manager = wm ?: return
    val context = s

    val card = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(context, 10), dp(context, 6), dp(context, 8), dp(context, 6))
      background = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(context, 22).toFloat()
        setColor(Color.parseColor("#E6141A22"))
        setStroke(dp(context, 1), Color.parseColor("#66FFFFFF"))
      }
      elevation = dp(context, 6).toFloat()
    }

    val handle = TextView(context).apply {
      text = "⋮⋮"
      setTextColor(Color.parseColor("#9AA6B2"))
      textSize = 12f
      setPadding(dp(context, 4), dp(context, 4), dp(context, 8), dp(context, 4))
      contentDescription = "Drag Moch controls"
    }
    val stop = TextView(context).apply {
      text = "STOP"
      setTextColor(Color.WHITE)
      textSize = 11f
      setTypeface(typeface, android.graphics.Typeface.BOLD)
      setPadding(dp(context, 8), dp(context, 5), dp(context, 8), dp(context, 5))
      background = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(context, 12).toFloat()
        setColor(Color.parseColor("#FFC73838"))
      }
      contentDescription = "Emergency stop Moch"
      isClickable = true
      setOnClickListener { MobileRuntime.requestStop() }
    }
    val mic = TextView(context).apply {
      text = "🎙"
      setTextColor(Color.WHITE)
      textSize = 16f
      setPadding(dp(context, 8), dp(context, 4), dp(context, 6), dp(context, 4))
      contentDescription = "Hold to talk to Moch"
      isClickable = true
      setOnTouchListener(object : View.OnTouchListener {
        private var down = false
        override fun onTouch(v: View, event: MotionEvent): Boolean {
          when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
              down = true
              MobileEvents.emit("mochMobilePttDown", JSONObject())
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
              if (down) {
                down = false
                MobileEvents.emit("mochMobilePttUp", JSONObject())
              }
            }
          }
          return true
        }
      })
    }
    card.addView(handle)
    card.addView(stop)
    card.addView(mic)

    val params = overlayParams(
      ViewGroup.LayoutParams.WRAP_CONTENT,
      ViewGroup.LayoutParams.WRAP_CONTENT,
    ).also {
      it.x = dp(context, 16)
      it.y = dp(context, 96)
    }

    handle.setOnTouchListener(object : View.OnTouchListener {
      private var startX = 0
      private var startY = 0
      private var startTouchX = 0f
      private var startTouchY = 0f
      override fun onTouch(v: View, event: MotionEvent): Boolean {
        when (event.actionMasked) {
          MotionEvent.ACTION_DOWN -> {
            startX = params.x
            startY = params.y
            startTouchX = event.rawX
            startTouchY = event.rawY
            return true
          }
          MotionEvent.ACTION_MOVE -> {
            params.x = startX + (event.rawX - startTouchX).toInt()
            params.y = startY + (event.rawY - startTouchY).toInt()
            try {
              manager.updateViewLayout(card, params)
            } catch (_: Exception) {
            }
            return true
          }
          MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> return true
        }
        return false
      }
    })

    try {
      manager.addView(card, params)
      pill = card
    } catch (_: Exception) {
    }
  }

  // ── Blocking approval card (background / no RN UI) ───────────────────────

  /**
   * Show a full-screen dim card that blocks touches and resolves the gate.
   * [onDecision] is invoked at most once; the gate's own latch is the
   * exactly-once authority, this is only the presentation.
   */
  fun showApproval(pending: ApprovalGate.Pending, onDecision: (Boolean) -> Unit) {
    main.post {
      val s = service ?: return@post
      val manager = wm ?: return@post
      removeApproval()
      // Wrap-height: the card only intercepts touches on itself, so the
      // floating Stop pill stays reachable as an emergency kill switch.
      val root = FrameLayout(s).apply {
        isClickable = true
      }
      val card = LinearLayout(s).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(s, 20), dp(s, 16), dp(s, 20), dp(s, 14))
        background = GradientDrawable().apply {
          shape = GradientDrawable.RECTANGLE
          cornerRadius = dp(s, 16).toFloat()
          setColor(Color.parseColor("#FF1C2430"))
          setStroke(dp(s, 1), Color.parseColor("#3A4654"))
        }
        layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
          Gravity.CENTER,
        ).apply {
          marginStart = dp(s, 20)
          marginEnd = dp(s, 20)
        }
      }
      val title = TextView(s).apply {
        text = if (pending.mode == ApprovalGate.Mode.TAKEOVER) "Moch needs you to take over" else "Approve this action?"
        setTextColor(Color.WHITE)
        textSize = 16f
        setTypeface(typeface, android.graphics.Typeface.BOLD)
      }
      val risk = TextView(s).apply {
        text = pending.riskLevel.replace('_', ' ')
        setTextColor(Color.parseColor("#FFB35C"))
        textSize = 10f
        setPadding(0, dp(s, 4), 0, 0)
      }
      val reason = TextView(s).apply {
        text = pending.reason
        setTextColor(Color.parseColor("#C7D2DE"))
        textSize = 13f
        setPadding(0, dp(s, 8), 0, dp(s, 14))
        maxLines = 6
      }
      val row = LinearLayout(s).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.END
      }
      val cancel = TextView(s).apply {
        text = if (pending.mode == ApprovalGate.Mode.TAKEOVER) "Not now" else "Cancel"
        setTextColor(Color.parseColor("#C7D2DE"))
        textSize = 13f
        setPadding(dp(s, 16), dp(s, 10), dp(s, 16), dp(s, 10))
        isClickable = true
      }
      val accept = TextView(s).apply {
        text = if (pending.mode == ApprovalGate.Mode.TAKEOVER) "Take over" else "Approve"
        setTextColor(Color.WHITE)
        textSize = 13f
        setTypeface(typeface, android.graphics.Typeface.BOLD)
        background = GradientDrawable().apply {
          shape = GradientDrawable.RECTANGLE
          cornerRadius = dp(s, 11).toFloat()
          setColor(Color.parseColor("#FFE7662B"))
        }
        setPadding(dp(s, 18), dp(s, 10), dp(s, 18), dp(s, 10))
        isClickable = true
      }
      // Exactly-once in the presentation too: disable both buttons on the first tap.
      fun finish(ok: Boolean) {
        cancel.isEnabled = false
        accept.isEnabled = false
        onDecision(ok)
        main.post { removeApprovalById(pending.requestId) }
      }
      cancel.setOnClickListener { finish(false) }
      accept.setOnClickListener { finish(true) }
      row.addView(cancel)
      row.addView(accept)
      card.addView(title)
      card.addView(risk)
      card.addView(reason)
      card.addView(row)
      root.addView(card)

      val params = WindowManager.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
        PixelFormat.TRANSLUCENT,
      ).also { it.gravity = Gravity.CENTER }
      try {
        manager.addView(root, params)
        approval = root
        approvalId = pending.requestId
        // If the gate times out, the card must not remain blocking the phone.
        main.postDelayed({
          if (approvalId == pending.requestId) removeApprovalById(pending.requestId)
        }, pending.timeoutMs + 500L)
      } catch (_: Exception) {
      }
    }
  }

  fun hideApproval(requestId: String? = null) {
    main.post { removeApprovalById(requestId) }
  }

  private fun removeApprovalById(requestId: String?) {
    if (requestId != null && approvalId != null && approvalId != requestId) return
    removeApproval()
  }
}
