/**
 * When to start the OpenCode server, and when not to. The decision behind
 * `ocEnsureServer` lives here so it is pure and pinned offline.
 *
 * The launch is typed into the user's terminal. A second launch while the
 * first server is still starting, or hanging, does real damage: it fails with
 * "Failed to start server. Is port 4096 in use?", leaves a dead process
 * behind, and, because every launch truncates /root/opencode.log, wipes the
 * first server's log, so the only line left is that error.
 *
 * The old rule was a flat 15 s cooldown. The runtime's own health wait gives
 * up after 45 s, so a server that took longer to come up was launched again on
 * the very next attempt, and a server that was up but not answering this app
 * was relaunched at forever.
 *
 * The decision needs two facts: what the probe saw on the port, and how long
 * ago the app last typed a launch.
 */

/** How long the liveness probe waits before calling the port unresponsive. */
export const OC_PROBE_TIMEOUT_MS = 6_000

/** Never type two launches closer together than this (crash-loop guard). */
export const OC_LAUNCH_COOLDOWN_MS = 15_000

/**
 * How long a typed launch gets to answer before it counts as hung and is
 * replaced. Bun under proot is slow to come up, and the runtime's own health
 * wait gives up after 45 s, well inside this window: a slow start is waited
 * for and never launched a second time.
 */
export const OC_STARTUP_GRACE_MS = 120_000

/**
 * When the app last typed a launch, as an epoch-ms string. Persisted, so an
 * app restart during a slow start does not launch a second server either.
 */
export const OC_LAST_LAUNCH_KEY = 'hermes.opencode.lastLaunch.v1'

/** What the probe found on the server port. */
export type OcProbe =
  /** The server answered this app. */
  | 'ok'
  /** Nothing is listening. */
  | 'refused'
  /** Something answered but rejected this app's password: a stale or foreign server. */
  | 'unauthorized'
  /** Something is listening but did not answer properly: starting, hung, or broken. */
  | 'unresponsive'

/**
 * - `none`: the server answered, nothing to do.
 * - `wait`: a launch may still be in flight; let the health wait run, type nothing.
 * - `launch`: the port is free; type the launch.
 * - `replace`: something stale holds the port; stop it, then type the launch.
 */
export type OcLaunchAction = 'none' | 'wait' | 'launch' | 'replace'

export interface OcLaunchDecision {
  action: OcLaunchAction
  /** Why, for the log line. */
  reason: string
}

/**
 * Classify a failed probe. `ocFetch` reports an HTTP status on its error and
 * 0 for a network failure. A refused connection fails at once, while a port
 * that is held but not answering only fails when the probe gives up, so the
 * elapsed time tells the two apart. The status is read structurally so this
 * module stays free of the transport's imports.
 */
export function classifyOcProbeFailure(err: unknown, elapsedMs: number, timeoutMs = OC_PROBE_TIMEOUT_MS): OcProbe {
  const status = (err as { status?: unknown } | null)?.status
  if (status === 401 || status === 403) return 'unauthorized'
  // Any other HTTP status means something did answer on the port.
  if (typeof status === 'number' && status !== 0) return 'unresponsive'
  return elapsedMs >= timeoutMs * 0.8 ? 'unresponsive' : 'refused'
}

export function decideOcLaunch(input: { probe: OcProbe; msSinceLaunch: number | null }): OcLaunchDecision {
  // A negative age means the clock moved backwards; it says nothing about the launch.
  const since = input.msSinceLaunch !== null && input.msSinceLaunch >= 0 ? input.msSinceLaunch : null
  const cooled = since === null || since >= OC_LAUNCH_COOLDOWN_MS
  switch (input.probe) {
    case 'ok':
      return { action: 'none', reason: 'the server answered' }
    case 'refused':
      // Nothing is listening: the server crashed, or none was ever started.
      return cooled
        ? { action: 'launch', reason: 'nothing is listening on the port' }
        : { action: 'wait', reason: 'a launch was typed moments ago' }
    case 'unauthorized':
      // Relaunching into that port fails every time; the stale server has to go first.
      return cooled
        ? { action: 'replace', reason: 'a server with another password holds the port' }
        : { action: 'wait', reason: 'a launch was typed moments ago and the port still refuses this app' }
    case 'unresponsive':
      return since !== null && since < OC_STARTUP_GRACE_MS
        ? { action: 'wait', reason: 'the last launch may still be starting' }
        : { action: 'replace', reason: 'the server on the port stopped answering' }
  }
}

/**
 * What the user is told when the server did not come up. The runtime's
 * message ("did not answer") is right whenever nothing answered. When the
 * probe found a server that rejects this app, the real problem is that server,
 * and relaunching could never have fixed it.
 */
export function describeOcEnsureFailure(probe: OcProbe, error: string | undefined, port: number): string | undefined {
  if (probe === 'unauthorized') {
    return `Another server is using port ${port} with a different password and could not be stopped.`
  }
  return error
}

/**
 * Guest-shell probe for a working opencode binary. `command -v` alone is
 * NOT enough: the official installer's `~/.opencode/bin` reaches the user's
 * interactive terminal PATH via .bashrc, but app probes run a non-interactive
 * `sh -c` that never sources it — PATH-only probing missed a working install
 * ("opencode" in a terminal takes 3 s) and re-downloaded our own copy
 * (~90 MB, over a minute on slow links). Check the known drop locations
 * explicitly; verify with --version only when something was found.
 * Mirrored in rust-runtime/src/opencode_sup.rs (ensure_server's probe).
 */
export const OC_BINARY_PROBE =
  'p=$(command -v opencode 2>/dev/null); ' +
  '[ -z "$p" ] && for d in /usr/local/bin/opencode /root/.opencode/bin/opencode /root/.local/bin/opencode /opt/opencode/bin/opencode /usr/bin/opencode; do [ -x "$d" ] && p="$d" && break; done; ' +
  '[ -n "$p" ] && "$p" --version 2>/dev/null | head -1'
