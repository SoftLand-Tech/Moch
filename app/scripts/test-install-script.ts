/**
 * Test — the guest installer RUNNER script builder (buildInstallScript in
 * src/lib/linuxPackages.ts): bulk install with a per-item fallback.
 *
 * The bulk path is one apt/apk transaction for the whole selection — fast,
 * but one bad package name or postinst failure would fail every item.
 * The generated script must therefore, on bulk failure, retry item by item
 * and report each item's own outcome. This pins:
 *  - the bulk attempt + shared OK/update-FAIL reporting (unchanged protocol),
 *  - the fallback case arms with each item's packages spelled for the
 *    guest's package manager (apt vs apk),
 *  - the per-item install + FAIL:install reporting,
 *  - both generated scripts pass `sh -n` (real POSIX syntax check),
 *  - parseInstallLog still reads the fallback's ITEM lines.
 *
 * Run: cd app && npx tsx scripts/test-install-script.ts
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export {}

const require = createRequire(import.meta.url)
const Module = require('node:module') as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const origLoad = Module._load
Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'react-native') {
    return { NativeModules: {}, Platform: { OS: 'android' } }
  }
  return origLoad.call(this, request, parent, isMain)
}

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function shSyntaxOk(script: string, label: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'moch-install-script-'))
  const file = join(dir, `${label}.sh`)
  writeFileSync(file, script)
  try {
    execFileSync('sh', ['-n', file], { stdio: 'pipe' })
    return true
  } catch (e) {
    const err = e as { stderr?: Buffer }
    console.log(`  sh -n ${label} stderr: ${err.stderr?.toString().trim() ?? ''}`)
    return false
  }
}

async function main() {
  const { buildInstallScript, aptCommand, apkCommand, parseInstallLog } = await import(
    '../src/lib/linuxPackages'
  )

  const ids = ['node', 'python', 'build-essential', 'git', 'sqlite', 'curl', 'jq', 'unzip']

  // ── apt (Ubuntu/Debian) ────────────────────────────────────────────────
  const aptScript = buildInstallScript('apt', ids, [], aptCommand(ids))
  check('apt: bulk install line present', aptScript.includes('apt-get install -y -qq --no-install-recommends $sys_pkgs'))
  check('apt: bulk success marks every item OK', aptScript.includes('echo "MOCH:ITEM:$id:OK"'))
  check('apt: update failure marks every item FAIL:update', aptScript.includes('echo "MOCH:ITEM:$id:FAIL:update: $upd_tail"'))
  check('apt: fallback case arm for node', aptScript.includes('node) item_pkgs="nodejs npm" ;;'))
  check('apt: fallback case arm for python (apt spellings)', aptScript.includes('python) item_pkgs="python3 python3-pip python3-venv" ;;'))
  check('apt: fallback case arm for build-essential', aptScript.includes('build-essential) item_pkgs="build-essential" ;;'))
  check('apt: fallback case arm for curl triplet', aptScript.includes('curl) item_pkgs="curl wget ca-certificates" ;;'))
  check('apt: fallback installs per item', aptScript.includes('apt-get install -y -qq --no-install-recommends $item_pkgs'))
  check('apt: fallback FAIL:install reporting', aptScript.includes('echo "MOCH:ITEM:$id:FAIL:install: $item_tail"'))
  check('apt: generated script passes sh -n', shSyntaxOk(aptScript, 'apt'))

  // ── apk (Alpine) ───────────────────────────────────────────────────────
  const apkScript = buildInstallScript('apk', ids, [], apkCommand(ids))
  check('apk: bulk install line present', apkScript.includes('apk --wait 1800 add --no-cache $sys_pkgs'))
  check('apk: fallback case arm for python (apk spellings)', apkScript.includes('python) item_pkgs="python3 py3-pip py3-virtualenv" ;;'))
  check('apk: fallback case arm for build-essential (build-base)', apkScript.includes('build-essential) item_pkgs="build-base" ;;'))
  check('apk: fallback installs per item', apkScript.includes('apk --wait 1800 add --no-cache $item_pkgs'))
  check('apk: generated script passes sh -n', shSyntaxOk(apkScript, 'apk'))

  // ── empty selection: no system block at all ────────────────────────────
  const npmOnly = buildInstallScript('apt', [], [{ id: 'typescript', name: 'TypeScript', note: '', install: 'typescript', kind: 'npm' }], null)
  check('npm-only: no sys block', !npmOnly.includes('sys_pkgs='))
  check('npm-only: npm stage present', npmOnly.includes('npm install -g --no-audit --no-fund typescript'))
  check('npm-only: generated script passes sh -n', shSyntaxOk(npmOnly, 'npm-only'))

  // ── protocol parsing of fallback-shaped lines ──────────────────────────
  const parsed = parseInstallLog([
    'MOCH:STAGE:UPDATE:START',
    'MOCH:STAGE:APT:START',
    'MOCH:ITEM:node:OK',
    'MOCH:ITEM:php:FAIL:install: E: Unable to locate package php-cli',
    'MOCH:DONE',
  ])
  check('parse: node OK', parsed.items.node?.ok === true)
  check('parse: php FAIL detail keeps colons', parsed.items.php?.ok === false && (parsed.items.php?.detail ?? '').includes('Unable to locate package php-cli'), parsed.items.php?.detail ?? '')
  check('parse: done marker', parsed.done === true)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
