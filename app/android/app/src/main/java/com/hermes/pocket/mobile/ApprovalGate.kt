package com.hermes.pocket.mobile

import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * One-at-a-time human-approval latch — the mobile analogue of CdpRelay's
 * handoff `CountDownLatch`.
 *
 * A relay action that trips the safety gate creates a Pending, publishes it
 * (React Native modal or native accessibility overlay), then blocks on
 * [Pending.await]. Exactly one answer wins: a second ack, Stop, or the timeout
 * cannot flip an already-resolved decision. A concurrent request is refused
 * rather than queued behind an invisible dialog.
 *
 * Pure JVM: the Android layer only adds the presentation.
 */
class ApprovalGate {

  enum class Mode(val wire: String) {
    /** `phone_request_handoff`: accept = the human takes over, controller stops. */
    TAKEOVER("takeover"),
    /** Automatic gate on a risky tap/type/launch: accept = proceed with the action. */
    APPROVE("approve"),
  }

  class Pending(
    val requestId: String,
    val reason: String,
    val riskLevel: String,
    val mode: Mode,
    val timeoutMs: Long,
  ) {
    private val latch = CountDownLatch(1)
    @Volatile var accepted: Boolean = false
      private set
    @Volatile var settled: Boolean = false
      private set

    /** First answer wins. Returns false when this request was already settled. */
    fun resolve(accept: Boolean): Boolean {
      if (settled) return false
      synchronized(this) {
        if (settled) return false
        accepted = accept
        settled = true
        latch.countDown()
        return true
      }
    }

    fun await(timeoutMs: Long): Boolean {
      val done = latch.await(timeoutMs.coerceAtLeast(0), TimeUnit.MILLISECONDS)
      return done && accepted
    }
  }

  private val lock = Any()
  private var pending: Pending? = null

  /** Reserve the single slot; null when another request is still live. */
  fun begin(reason: String, riskLevel: String, mode: Mode, timeoutMs: Long): Pending? {
    synchronized(lock) {
      val cur = pending
      if (cur != null && !cur.settled) return null
      val p = Pending(
        requestId = UUID.randomUUID().toString(),
        reason = reason,
        riskLevel = riskLevel,
        mode = mode,
        timeoutMs = timeoutMs.coerceIn(1_000L, 120_000L),
      )
      pending = p
      return p
    }
  }

  /** Acknowledge by id; stale / foreign ids are ignored. */
  fun ack(requestId: String, accept: Boolean): Boolean {
    val cur = synchronized(lock) { pending?.takeIf { it.requestId == requestId } }
    return cur?.resolve(accept) ?: false
  }

  /** Stop / teardown: deny the live request if any. */
  fun cancel(): Boolean {
    val cur = synchronized(lock) { pending }
    val resolved = cur?.resolve(false) ?: false
    synchronized(lock) { if (pending === cur) pending = null }
    return resolved
  }

  /** Drop the slot once the caller has consumed the decision. */
  fun finish(p: Pending) {
    synchronized(lock) { if (pending === p) pending = null }
  }

  fun current(): Pending? = synchronized(lock) { pending }
}
