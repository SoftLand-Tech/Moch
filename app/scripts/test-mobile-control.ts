/**
 * Mobile Control contract tests.
 *
 * - the TS tool table is byte-for-byte the canonical v3.1 JSON;
 * - the TS developer prompt is the one build_dataset_v3.py trained with;
 * - the native FunctionGemma parser / schema validator round-trip every tool;
 * - the exact `Screen:` prompt shape and error cases hold.
 *
 * `npx tsx scripts/test-mobile-control.ts`
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import {
  DEVELOPER_PROMPT,
  MOBILE_TOOL_NAMES,
  MOBILE_TOOLS,
  buildMochPrompt,
  callLabel,
  formatFunctionCall,
  parseFunctionCall,
  promptAppPackage,
  simpleLaunchTarget,
  validateCall,
} from '../src/lib/mobileTools'
import { relayEndpoint, snapshotIsCanvas, snapshotIsProtected } from '../src/lib/mobileControl'

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function findMlFile(name: string): string | null {
  const candidates = [
    resolve(process.cwd(), '..', 'ml', 'functiongemma-mobile', name),
    resolve(process.cwd(), 'ml', 'functiongemma-mobile', name),
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

const contractPath = findMlFile('moch_mobile_tools_v3.json')
if (!contractPath) {
  console.log('SKIP  canonical v3.1 contract not present on this branch — parity check deferred to the contract PR')
} else {
  const canonical = JSON.parse(readFileSync(contractPath, 'utf8')) as unknown
  check('11 phone_* tools match ml/functiongemma-mobile/moch_mobile_tools_v3.json', JSON.stringify(MOBILE_TOOLS) === JSON.stringify(canonical))
  const names = MOBILE_TOOL_NAMES as readonly string[]
  check('tool-name list is exactly the 11 canonical names', names.length === 11 && names.every((n) => n.startsWith('phone_')))
}

const datasetPath = findMlFile('build_dataset_v3.py')
if (!datasetPath) {
  console.log('SKIP  build_dataset_v3.py not present on this branch — prompt parity deferred to the contract PR')
} else {
  const src = readFileSync(datasetPath, 'utf8')
  const m = /DEVELOPER_PROMPT\s*=\s*\(([\s\S]*?)\)\n/.exec(src)
  const literals = m ? Array.from(m[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)).map((x) => JSON.parse(`"${x[1]}"`) as string) : []
  const pythonPrompt = literals.join('')
  check('DEVELOPER_PROMPT matches build_dataset_v3.py verbatim', !!m && DEVELOPER_PROMPT === pythonPrompt)
}

const samples: Array<[string, Record<string, unknown>]> = [
  ['phone_tap', { target: 'Workspace settings' }],
  ['phone_tap', { target: 'الوضع الداكن (مغلق)' }],
  ['phone_tap', { x: 0.5, y: 0.5 }],
  ['phone_type', { target: 'Search settings', text: 'dark theme', submit: true, clear: false }],
  ['phone_scroll', { direction: 'down', amount: 'medium' }],
  ['phone_back', {}],
  ['phone_home', {}],
  ['phone_snapshot', { full: false }],
  ['phone_launch_app', { app_name: 'Slack' }],
  ['phone_press', { key: 'notifications' }],
  ['phone_wait', { seconds: 2 }],
  ['phone_request_handoff', { reason: 'Confirm payment.', risk_level: 'confirm' }],
  ['phone_done', { summary: 'Done.' }],
]
let roundTrip = true
for (const [name, args] of samples) {
  const text = formatFunctionCall(name, args)
  const parsed = parseFunctionCall(text)
  let same = false
  try {
    assert.deepStrictEqual(parsed?.args, args)
    same = parsed?.name === name && validateCall(name, parsed.args).length === 0
  } catch {
    same = false
  }
  if (!same) {
    roundTrip = false
    console.log(`  mismatch: ${name} ${text} -> ${JSON.stringify(parsed)}`)
  }
}
check('format/parse round-trips every v3 tool (strings, numbers, booleans, Arabic)', roundTrip)

const failureCases: Array<[string, Record<string, unknown>, string]> = [
  ['phone_unknown', {}, 'unknown_tool'],
  ['phone_tap', {}, 'phone_tap_requires_target_or_xy'],
  ['phone_tap', { x: 1.4, y: 0.5 }, 'out_of_range:x'],
  ['phone_wait', { seconds: 0.1 }, 'out_of_range:seconds'],
  ['phone_press', { key: 'home' }, 'bad_enum:key'],
  ['phone_type', { target: 'Search', text: 'x', extra: 1 }, 'unexpected_arg:extra'],
  ['phone_type', { target: 'Search' }, 'missing_required:text'],
  ['phone_launch_app', { app_name: 42 }, 'bad_type:app_name:string'],
]
let rejected = true
for (const [name, args, needle] of failureCases) {
  const errs = validateCall(name, args)
  if (!errs.some((e) => e.includes(needle))) {
    rejected = false
    console.log(`  expected ${needle} from ${name} ${JSON.stringify(args)}; got ${JSON.stringify(errs)}`)
  }
}
check('validateCall rejects unknown tools, missing args, bad types/enums and ranges', rejected)

check('parseFunctionCall rejects non-native text', parseFunctionCall('the user wants Settings') === null)
check(
  'parses a call truncated by the <end_function_call> stop token (llama-server shape)',
  JSON.stringify(parseFunctionCall('<start_function_call>call:phone_tap{target:<escape>Sign in<escape>}')?.args) ===
    JSON.stringify({ target: 'Sign in' }),
)
check(
  'parses a call followed by <end_of_turn> with no closing function tag',
  JSON.stringify(parseFunctionCall('<start_function_call>call:phone_wait{seconds:2}<end_of_turn>')?.args) ===
    JSON.stringify({ seconds: 2 }),
)
check(
  'unquoted keys + <escape> strings parse like verifier_v3',
  JSON.stringify(parseFunctionCall('<start_function_call>call:phone_tap{target:<escape>Sign in<escape>}<end_function_call>')?.args) ===
    JSON.stringify({ target: 'Sign in' }),
)
check(
  'exact prompt shape matches build_dataset_v3._prompt',
  buildMochPrompt('Do it', 'com.app', ['- Row: A'], ['tap A -> ok']) ===
    'Goal: Do it\nApp: com.app\nRecent steps: tap A -> ok\nScreen:\n- Row: A',
)
check('empty history leaves no Recent steps line', buildMochPrompt('x', 'p', ['- Text: y']) === 'Goal: x\nApp: p\nScreen:\n- Text: y')
check(
  'OEM launcher packages normalize to com.android.launcher3 in prompts',
  promptAppPackage('com.miui.home') === 'com.android.launcher3' &&
    promptAppPackage('com.sec.android.app.launcher') === 'com.android.launcher3' &&
    promptAppPackage('com.whatsapp') === 'com.whatsapp' &&
    buildMochPrompt('Open Settings', 'com.miui.home', ['- Row: Settings']) ===
      'Goal: Open Settings\nApp: com.android.launcher3\nScreen:\n- Row: Settings',
)
check('callLabel formats the history half', callLabel('phone_tap', { target: 'Send' }) === 'tap Send')
check(
  'simpleLaunchTarget extracts single-app launches and rejects multi-step goals',
  simpleLaunchTarget('Open Settings') === 'Settings' &&
    simpleLaunchTarget('launch Google Maps.') === 'Google Maps' &&
    simpleLaunchTarget('افتح الواتساب') === 'الواتساب' &&
    simpleLaunchTarget('Open Settings and turn on dark mode') === null &&
    simpleLaunchTarget('Open YouTube, search lo-fi') === null &&
    simpleLaunchTarget('Open Settings to check wifi') === null &&
    simpleLaunchTarget('Tap Settings') === null,
)

const snapBase = {
  ok: true,
  app: 'com.example',
  lines: ['- Row: Settings'],
  flagSecure: false,
  sensitive: false,
  allowed: true,
  hasPassword: false,
  width: 1080,
  height: 2400,
}
check(
  'protected snapshots (FLAG_SECURE/sensitive/password/blocked) are never cloud-bound',
  snapshotIsProtected(snapBase) === false &&
    snapshotIsProtected({ ...snapBase, flagSecure: true }) &&
    snapshotIsProtected({ ...snapBase, sensitive: true }) &&
    snapshotIsProtected({ ...snapBase, hasPassword: true }) &&
    snapshotIsProtected({ ...snapBase, allowed: false }) &&
    // Moch's own settings screen has a secureTextEntry key field; it must not
    // block a run as a "protected screen".
    snapshotIsProtected({ ...snapBase, ownApp: true, hasPassword: true }) === false &&
    snapshotIsProtected({ ...snapBase, ownApp: true, flagSecure: true }) === true,
)
check(
  'canvas detection treats empty and FLAG_SECURE screens as vision-needed',
  snapshotIsCanvas({ ...snapBase, lines: [] }) &&
    snapshotIsCanvas({ ...snapBase, lines: ['- FLAG_SECURE: screen content hidden'] }) &&
    !snapshotIsCanvas(snapBase),
)
let refused = false
try {
  relayEndpoint({ running: false, token: null, port: 0 } as never)
} catch {
  refused = true
}
check('relayEndpoint refuses a stopped relay', refused)


console.log(`\n${pass}/${pass + fail} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
