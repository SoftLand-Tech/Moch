/**
 * Unit tests for the OpenCode launch decision (src/lib/ocLaunch.ts) — no
 * bridge, no network.
 *
 * The launch is typed into the user's terminal and must never happen twice
 * into a port a slow or hung server still holds: the second attempt fails
 * with "port in use" and wipes the first server's log. These pin the rule
 * that decides between starting, waiting and replacing.
 *
 * Run: cd app && npx tsx scripts/test-oc-launch.ts
 */
import {
  OC_BINARY_PROBE,
  OC_LAUNCH_COOLDOWN_MS,
  OC_PROBE_TIMEOUT_MS,
  OC_STARTUP_GRACE_MS,
  classifyOcProbeFailure,
  decideOcLaunch,
  describeOcEnsureFailure,
  type OcProbe,
} from '../src/lib/ocLaunch'

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

/** A failed probe as ocFetch reports it: a status on the error, 0 for a network failure. */
const ocError = (status: number) => Object.assign(new Error(`status ${status}`), { status })

// ── OC_BINARY_PROBE ─────────────────────────────────────────────────────────
// PATH-only probing missed installer locations (~/.opencode/bin from the
// official installer, reached via .bashrc in interactive shells only) and
// re-downloaded our own copy over a terminal-installed binary.
check('binary probe tries PATH first', OC_BINARY_PROBE.includes('command -v opencode'))
for (const p of ['/usr/local/bin/opencode', '/root/.opencode/bin/opencode', '/root/.local/bin/opencode', '/opt/opencode/bin/opencode', '/usr/bin/opencode']) {
  check(`binary probe checks ${p}`, OC_BINARY_PROBE.includes(p))
}
check('binary probe verifies with --version only when found', OC_BINARY_PROBE.includes('--version'))

// ── classifyOcProbeFailure ──────────────────────────────────────────────────

check('a rejected password is unauthorized (401)', classifyOcProbeFailure(ocError(401), 20) === 'unauthorized')
check('a rejected password is unauthorized (403)', classifyOcProbeFailure(ocError(403), 20) === 'unauthorized')
check('any other HTTP status means something answered (500)', classifyOcProbeFailure(ocError(500), 20) === 'unresponsive')
check('any other HTTP status means something answered (404)', classifyOcProbeFailure(ocError(404), 20) === 'unresponsive')
check('a network failure at once is a free port', classifyOcProbeFailure(ocError(0), 20) === 'refused')
check(
  'a network failure well before the deadline is a free port',
  classifyOcProbeFailure(ocError(0), OC_PROBE_TIMEOUT_MS * 0.5) === 'refused',
)
check(
  'a network failure at the deadline is a port that is held but not answering',
  classifyOcProbeFailure(ocError(0), OC_PROBE_TIMEOUT_MS) === 'unresponsive',
)
check(
  'the boundary is four fifths of the probe wait',
  classifyOcProbeFailure(ocError(0), OC_PROBE_TIMEOUT_MS * 0.8) === 'unresponsive' &&
    classifyOcProbeFailure(ocError(0), OC_PROBE_TIMEOUT_MS * 0.8 - 1) === 'refused',
)
check(
  'a throw with no status at all is classified by time too',
  classifyOcProbeFailure(new Error('aborted'), 10) === 'refused' &&
    classifyOcProbeFailure(new Error('aborted'), OC_PROBE_TIMEOUT_MS) === 'unresponsive',
)
check('a null throw does not crash the classifier', classifyOcProbeFailure(null, 5) === 'refused')
check(
  'a shorter probe wait (the test seam) moves the boundary with it',
  classifyOcProbeFailure(ocError(0), 900, 1_000) === 'unresponsive' &&
    classifyOcProbeFailure(ocError(0), 500, 1_000) === 'refused',
)

// ── decideOcLaunch ──────────────────────────────────────────────────────────

const MIN = 60_000
const decided = (probe: OcProbe, msSinceLaunch: number | null, expected: string, name: string) => {
  const d = decideOcLaunch({ probe, msSinceLaunch })
  check(name, d.action === expected && d.reason.length > 0, `probe=${probe} since=${msSinceLaunch} -> ${d.action} (${d.reason})`)
}

decided('ok', null, 'none', 'a server that answered is left alone')
decided('ok', 5 * MIN, 'none', 'a server that answered is left alone, however old the last launch')

decided('refused', null, 'launch', 'a free port is launched when the app never launched before')
decided('refused', 0, 'wait', 'a free port right after a launch is a crash: wait, do not launch again at once')
decided('refused', OC_LAUNCH_COOLDOWN_MS - 1, 'wait', 'the crash guard holds until the cooldown is over')
decided('refused', OC_LAUNCH_COOLDOWN_MS, 'launch', 'once the cooldown is over a crashed server is launched again')
decided('refused', 5 * MIN, 'launch', 'a free port long after a launch is launched')

decided('unauthorized', null, 'replace', 'a server with another password is replaced')
decided('unauthorized', 0, 'wait', 'another password right after a launch is given time')
decided('unauthorized', OC_LAUNCH_COOLDOWN_MS, 'replace', 'after the cooldown a server with another password is replaced')
decided('unauthorized', 10 * MIN, 'replace', 'an old server with another password is replaced')

decided('unresponsive', 0, 'wait', 'a launch typed just now may still be starting: wait for it')
decided('unresponsive', 45_000, 'wait', 'a launch 45 s old may still be starting: the runtime health wait gives up here, the app must not')
decided('unresponsive', OC_STARTUP_GRACE_MS - 1, 'wait', 'the startup grace is waited out to its last millisecond')
decided('unresponsive', OC_STARTUP_GRACE_MS, 'replace', 'a launch that never answered within the grace is hung and is replaced')
decided('unresponsive', null, 'replace', 'a held port with no launch on record is replaced')
decided('unresponsive', -5_000, 'replace', 'a clock that moved backwards is no recent launch')

// ── invariants ──────────────────────────────────────────────────────────────

{
  const probes: OcProbe[] = ['ok', 'refused', 'unauthorized', 'unresponsive']
  const ages: Array<number | null> = [null, -1, 0, 1, 14_999, 15_000, 44_999, 119_999, 120_000, 10 * MIN]
  let plainLaunchOk = true
  let replaceOk = true
  for (const probe of probes) {
    for (const age of ages) {
      const { action } = decideOcLaunch({ probe, msSinceLaunch: age })
      // A port that is not free is never simply launched into: that is the
      // duplicate launch this module exists to prevent.
      if ((probe === 'unauthorized' || probe === 'unresponsive') && action === 'launch') plainLaunchOk = false
      // A healthy server never triggers anything.
      if (probe === 'ok' && action !== 'none') replaceOk = false
      // Nothing is ever started while the cooldown runs.
      if (age !== null && age >= 0 && age < OC_LAUNCH_COOLDOWN_MS && action !== 'none' && action !== 'wait') replaceOk = false
    }
  }
  check('a port that is not free is never launched into without replacing first', plainLaunchOk)
  check('a healthy server triggers nothing, and nothing starts during the cooldown', replaceOk)
}

// ── describeOcEnsureFailure ─────────────────────────────────────────────────

{
  const stale = describeOcEnsureFailure('unauthorized', 'OpenCode did not answer on 127.0.0.1:4096', 4096) ?? ''
  check(
    'a server with another password is named as the problem, not "did not answer"',
    stale.includes('4096') && stale.includes('different password') && !stale.includes('did not answer'),
    stale,
  )
  check(
    'every other failure passes the runtime message through untouched',
    describeOcEnsureFailure('refused', 'the runtime said this', 4096) === 'the runtime said this' &&
      describeOcEnsureFailure('unresponsive', 'the runtime said that', 4096) === 'the runtime said that' &&
      describeOcEnsureFailure('refused', undefined, 4096) === undefined,
  )
}

console.log(`\nSummary: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
