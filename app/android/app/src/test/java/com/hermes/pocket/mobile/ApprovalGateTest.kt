package com.hermes.pocket.mobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalGateTest {
  @Test fun onlyOneRequestAtATimeAndFirstAnswerWins() {
    val gate = ApprovalGate()
    val p = gate.begin("Pay 200 EGP?", "confirm", ApprovalGate.Mode.APPROVE, 5_000)
    assertNotNull(p)
    assertNull("a concurrent request is refused, not queued", gate.begin("x", "confirm", ApprovalGate.Mode.APPROVE, 5_000))
    assertTrue(gate.ack(p!!.requestId, true))
    assertFalse("a second ack cannot flip the answer", gate.ack(p.requestId, false))
    assertTrue(p.await(100))
    assertTrue(p.settled)
    gate.finish(p)
    val next = gate.begin("x", "sensitive", ApprovalGate.Mode.TAKEOVER, 5_000)
    assertNotNull(next)
  }

  @Test fun declineAndTimeoutResolveToNo() {
    val gate = ApprovalGate()
    val p = gate.begin("Delete?", "confirm", ApprovalGate.Mode.APPROVE, 5_000)!!
    assertTrue(gate.ack(p.requestId, false))
    assertFalse(p.await(100))

    val q = gate.begin("Timeout?", "confirm", ApprovalGate.Mode.APPROVE, 1_000)!!
    gate.finish(p)
    assertFalse(q.await(40))
    assertFalse(q.settled)
    assertTrue(q.resolve(false))
    assertTrue(q.settled)
  }

  @Test fun stopCancelsTheLiveRequest() {
    val gate = ApprovalGate()
    val p = gate.begin("Take over", "secure_screen", ApprovalGate.Mode.TAKEOVER, 5_000)!!
    assertTrue(gate.cancel())
    assertFalse(p.await(50))
    assertTrue(p.settled)
    assertFalse(gate.ack(p.requestId, true))
    assertFalse(gate.cancel())
  }

  @Test fun timeoutIsClampedTo1Through120Seconds() {
    val gate = ApprovalGate()
    val low = gate.begin("a", "confirm", ApprovalGate.Mode.APPROVE, 10)!!
    assertTrue(low.timeoutMs == 1_000L)
    gate.finish(low)
    val high = gate.begin("b", "confirm", ApprovalGate.Mode.APPROVE, 9_999_999)!!
    assertTrue(high.timeoutMs == 120_000L)
  }
}
