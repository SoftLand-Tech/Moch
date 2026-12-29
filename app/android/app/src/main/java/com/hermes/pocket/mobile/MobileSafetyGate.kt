package com.hermes.pocket.mobile

import android.app.ActivityManager
import android.content.Context
import android.os.Process
import org.json.JSONObject

/**
 * The single Android-side safety boundary.
 *
 * `awaitApproval` blocks the relay worker on an [ApprovalGate] latch while the
 * human answers. When Moch is visible the request goes to the React Native
 * `MobileHandoffPrompt` modal (`mochMobileHandoff`); when another app owns the
 * screen it goes to the blocking `TYPE_ACCESSIBILITY_OVERLAY` card. Stop, a
 * timeout, Cancel and a second concurrent request all resolve as denied.
 */
object MobileSafetyGate {
  const val TAKEOVER_TIMEOUT_MS = 90_000L
  const val APPROVE_TIMEOUT_MS = 60_000L

  private val gate = ApprovalGate()

  /** RN ack (MobileControlModule.handoffAck). */
  fun ack(requestId: String, accepted: Boolean): Boolean = gate.ack(requestId, accepted)

  fun currentId(): String? = gate.current()?.requestId

  /** Ask a human to take over (the model's phone_request_handoff). */
  fun requestTakeover(context: Context, reason: String, riskLevel: String): Boolean =
    awaitApproval(context, reason.ifBlank { "Moch needs your help on the phone." }, riskLevel, ApprovalGate.Mode.TAKEOVER)

  /** Automatic gate before an action that the policy classifies as risky. */
  fun approveAction(context: Context, risk: MobileSafety.Risk, action: String, label: String?): Boolean {
    if (risk == MobileSafety.Risk.NONE) return true
    val reason = MobileSafety.reasonFor(risk, action, label)
    return awaitApproval(context, reason, risk.wire, ApprovalGate.Mode.APPROVE)
  }

  private fun awaitApproval(context: Context, reason: String, riskLevel: String, mode: ApprovalGate.Mode): Boolean {
    val timeout = if (mode == ApprovalGate.Mode.TAKEOVER) TAKEOVER_TIMEOUT_MS else APPROVE_TIMEOUT_MS
    val pending = gate.begin(reason, riskLevel, mode, timeout) ?: return false
    val payload = JSONObject()
      .put("requestId", pending.requestId)
      .put("reason", pending.reason)
      .put("riskLevel", pending.riskLevel)
      .put("mode", mode.wire)
      .put("timeoutMs", pending.timeoutMs)
    val onRn = MobileEvents.sink != null && appVisible(context)
    if (onRn) {
      MobileEvents.emit("mochMobileHandoff", payload)
    } else {
      MobileOverlay.showApproval(pending) { accepted -> gate.ack(pending.requestId, accepted) }
    }
    val accepted = pending.await(pending.timeoutMs)
    if (!pending.settled) {
      // Timeout or Stop: close every presentation and settle the latch so a
      // late answer from the modal cannot flip a timed-out request.
      gate.ack(pending.requestId, false)
      if (!onRn) MobileOverlay.hideApproval(pending.requestId)
    }
    if (onRn) {
      MobileEvents.emit(
        "mochMobileHandoffResolved",
        JSONObject().put("requestId", pending.requestId).put("accepted", accepted && pending.settled),
      )
    }
    gate.finish(pending)
    return accepted && pending.settled
  }

  private fun appVisible(context: Context): Boolean {
    return try {
      val am = context.getSystemService(ActivityManager::class.java) ?: return false
      val info = am.runningAppProcesses?.firstOrNull { it.pid == Process.myPid() } ?: return false
      info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
    } catch (_: Throwable) {
      false
    }
  }

  /** Stop pill / relay stop: deny the pending request and remove its card. */
  fun stopAll() {
    val id = gate.current()?.requestId
    gate.cancel()
    if (id != null) MobileOverlay.hideApproval(id)
  }
}
