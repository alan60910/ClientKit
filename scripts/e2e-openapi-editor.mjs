#!/usr/bin/env node
/**
 * openapi-editor 的 CDP 整合案（本機限定、僅 Chromium，不進 CI）。
 *
 * 本檔是殼：找瀏覽器 → 重新建置 → 預檢 → 逐案執行 → 收尾與摘要。瀏覽器操作、sink、
 * 網站伺服器與 harness 注入都在 `e2e-openapi-editor-net.mjs`（網路證據的判讀規則見該檔
 * 檔頭）；案例本體在 `e2e-openapi-editor-cases.mjs`（渲染、下載、外連、隔離、連結）、
 * `-cases-preview.mjs`（預覽的防護）與 `-cases-editor.mjs`（編輯器與草稿）。
 *
 * 與另外兩支 e2e 的差異：
 * - **每次都重新建置**到本次執行專屬的暫存目錄，不讀也不寫 repo 的 `dist/`，所以不會
 *   測到舊產物。建置前的 `prebuild` 仍會視需要補齊 `public/vendor/`（冪等）。
 * - 輸出含 `git rev-parse HEAD` 與工作樹是否 dirty，可作為發佈前的實跑紀錄。
 * - 自備靜態伺服器而不用 `vite preview`：可掛在子路徑下，並保留請求記錄當證據。
 * - 所有暫存檔與 profile 都在唯一的 run 目錄下，可與其他 e2e 或本腳本的另一次執行並行。
 *
 * ── 案例格式 ──
 * `{ id, label, run(ctx), base?, isolateSandboxedIframes?, viewport?, timeoutMs?, allowPageExceptions? }`
 * - 每案一個全新瀏覽器 profile、sink 與網站伺服器。
 * - `base`：站台掛載路徑，預設 `/`；`/ClientKit/` 即子路徑模式。
 * - `isolateSandboxedIframes: false`：預覽 iframe 與主頁同行程。沒有案例使用，也未經驗證；
 *   `zero-egress` 不支援此模式。
 * - `run` 必須回傳 `{ ok: true, note? }` 才算通過；`{ ok: false, symptom }`、擲錯、逾時、
 *   沒有回傳值都算失敗。主頁有未捕捉例外也算失敗，除非 `allowPageExceptions: true`
 *   （預覽 iframe 內的例外只記錄，由案例自行判斷）。
 * - `ctx`：`{ browser, site, sink, openPage }`。`openPage({ harness?, viewport?, wait? })`
 *   開新分頁並載入工具頁，等首渲完成後回傳頁面物件；要先種 localStorage 時改用
 *   `browser.newPage()` → `page.seedStorage()` → `page.open()`。
 *
 * 用法：
 *   node scripts/e2e-openapi-editor.mjs
 *   E2E_HEADED=1             人工除錯用 headed
 *   E2E_REQUIRE_BROWSER=1    找不到瀏覽器時 exit 1（預設印 skip 訊息、exit 0）
 *
 * 任一案失敗、建置失敗或預檢失敗 → exit 1；Ctrl+C → 收尾後 exit 130。
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { downloadMatrixCase, errorRecoveryCase, isolationCase, linksCase, renderCase, zeroEgressCase } from './e2e-openapi-editor-cases.mjs'
import { draftsCase, dropUploadCase, keyboardCase, languageLayerCase, lengthCapCase } from './e2e-openapi-editor-cases-editor.mjs'
import { navigationGuardCase, noAuthorizeCase, racingInitCase, xssCase } from './e2e-openapi-editor-cases-preview.mjs'
import { killTrackedSync, startBrowser, startSink, startSite, trackProcess, waitFor } from './e2e-openapi-editor-net.mjs'

export { readStorageKeys } from './e2e-openapi-editor-net.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const SCRATCH_ROOT = join(tmpdir(), 'eztools-e2e-openapi-editor-profiles')
const HEADED = process.env.E2E_HEADED === '1'
const REQUIRE_BROWSER = process.env.E2E_REQUIRE_BROWSER === '1'
const DEFAULT_CASE_TIMEOUT_MS = 120_000

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft\\Edge\\Application\\msedge.exe') : null,
  // 非 Windows／Chromium 後備路徑（列出以求探測完整，未逐一實跑驗證）。
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((p) => p !== null)

/** 案例清單：本工具案數的唯一事實來源（案例本體在 `e2e-openapi-editor-cases*.mjs`）。 */
const CASES = [
  renderCase,
  errorRecoveryCase,
  downloadMatrixCase,
  zeroEgressCase,
  isolationCase,
  linksCase,
  navigationGuardCase,
  xssCase,
  keyboardCase,
  dropUploadCase,
  draftsCase,
  noAuthorizeCase,
  languageLayerCase,
  lengthCapCase,
  racingInitCase,
]

// ── 原始碼版本 ─────────────────────────────────────────────────────────

function git(...args) {
  const result = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trimEnd() : null
}

function readRevision() {
  const head = git('rev-parse', 'HEAD')
  const status = git('status', '--porcelain')
  if (head === null || status === null) return { head: '(unknown: not a git checkout)', status: '', text: 'HEAD unknown' }
  const files = status === '' ? 0 : status.split('\n').length
  return { head, status, text: `HEAD ${head} — working tree ${files === 0 ? 'clean' : `DIRTY (${files} path(s))`}` }
}

// ── 收尾（同步，signal handler 內也能用）──────────────────────────────────

let runDir = null

/**
 * 關閉本次執行留下的瀏覽器：crashpad 之類的輔助行程不在親子關係樹內，`taskkill /T` 找
 * 不到，所以以 command line 是否含本次唯一的 run 目錄名為準，不會碰到其他執行或使用者
 * 自己的瀏覽器。非 Windows 平台略過。
 */
function sweepOrphanBrowser(marker) {
  if (process.platform !== 'win32') return
  const script = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${marker}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore' })
}

/** 冪等；只刪本次建立的 run 目錄。 */
function cleanupSync() {
  killTrackedSync()
  if (runDir === null) return
  const dir = runDir
  runDir = null
  sweepOrphanBrowser(basename(dir))
  try {
    // Windows 釋放 profile 檔案鎖需要一點時間。
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  } catch (err) {
    console.log(`[e2e] could not remove ${dir}: ${err.message}`)
    return
  }
  try {
    rmdirSync(SCRATCH_ROOT)
  } catch {
    // 另一次執行仍在使用（目錄非空）
  }
}

function abort(reason, exitCode) {
  console.error(`\n[e2e] ${reason} — cleaning up ...`)
  cleanupSync()
  process.exit(exitCode)
}

function installAbortHandlers() {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => abort(`received ${signal}`, 130))
  process.on('uncaughtException', (err) => abort(`uncaught exception: ${err.stack ?? err}`, 1))
  process.on('unhandledRejection', (err) => abort(`unhandled rejection: ${err?.stack ?? err}`, 1))
}

// ── 建置 ───────────────────────────────────────────────────────────────

/** 執行子行程並收集輸出；非 0 結束即擲錯並附輸出。以非同步 spawn 執行，Ctrl+C 才能即時處理。 */
async function runCommand(label, command, args, options = {}) {
  const proc = trackProcess(spawn(command, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], ...options }))
  let output = ''
  proc.stdout.on('data', (chunk) => (output += chunk))
  proc.stderr.on('data', (chunk) => (output += chunk))
  const code = await new Promise((ok, fail) => {
    proc.once('error', fail)
    proc.once('close', ok)
  })
  if (code !== 0) throw new Error(`${label} failed (exit ${code}):\n${output}`)
}

async function build(outDir) {
  const start = Date.now()
  await runCommand('npm run prebuild', 'npm run prebuild', [], { shell: true })
  // 直接以 node 執行 vite，暫存路徑不經 shell 解析（可能含空白）。
  const vite = join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  await runCommand('vite build', process.execPath, [vite, 'build', '--outDir', outDir, '--emptyOutDir'])
  if (!existsSync(join(outDir, 'tools', 'openapi-editor', 'index.html'))) {
    throw new Error(`vite build produced no tools/openapi-editor/index.html in ${outDir}`)
  }
  console.log(`[e2e] build finished in ${Date.now() - start}ms`)
}

// ── 執行環境 ───────────────────────────────────────────────────────────

/** 一組全新的 sink＋網站＋瀏覽器；`dispose` 冪等且不擲錯。 */
async function startStage({ name, browserPath, distDir, base, isolateSandboxedIframes, viewport }) {
  const workDir = join(runDir, name)
  mkdirSync(workDir)
  const sink = await startSink()
  let site = null
  let browser = null
  const dispose = async () => {
    for (const resource of [browser, site, sink]) await resource?.close().catch(() => {})
  }
  try {
    site = await startSite({ root: distDir, base })
    browser = await startBrowser({ browserPath, workDir, site, sink, headless: !HEADED, isolateSandboxedIframes, viewport })
    return { browser, site, sink, dispose }
  } catch (err) {
    await dispose()
    throw err
  }
}

/** 累計已知環境雜訊與未分類的主機，於摘要明示。fixture 的主機一律以 `.test` 結尾。 */
function collectNoise(noise, { browser, sink }) {
  for (const page of browser.pages) {
    noise.adguard += page.cdpRequests({ includeNoise: true }).filter((r) => r.noise).length
  }
  for (const [host, count] of Object.entries(sink.noise())) noise.sink[host] = (noise.sink[host] ?? 0) + count
  for (const { kind, host } of sink.suspicious()) {
    const name = host ?? `(${kind}, no host)`
    if (!name.endsWith('.test')) noise.unknown[name] = (noise.unknown[name] ?? 0) + 1
  }
}

/**
 * 預檢：先證明 sink 真的收得到 http（Host）與 https（SNI）請求。少了這一步，瀏覽器參數
 * 失效時所有「零外連」案例都會空洞地通過。
 */
async function preflight({ browserPath, distDir, noise }) {
  const stage = await startStage({ name: 'preflight', browserPath, distDir })
  try {
    const { browser, site, sink } = stage
    console.log(`[e2e] browser started: ${browser.version}`)
    const page = await browser.newPage()
    await page.goto(site.blankUrl)
    await page.evaluate(() => {
      for (const url of ['http://preflight-http.test/', 'https://preflight-tls.test/']) fetch(url, { mode: 'no-cors' }).catch(() => {})
    })
    await waitFor(
      () => sink.hitsFor('preflight-http.test').some((h) => h.kind === 'http') && sink.hitsFor('preflight-tls.test').some((h) => h.kind === 'tls'),
      { timeoutMs: 10000, what: 'the sink to record the http and https probes' },
    )
    console.log('[e2e] preflight ok: the sink records http (Host) and https (SNI) requests')
  } finally {
    collectNoise(noise, stage)
    await stage.dispose()
  }
}

async function runCase({ testCase, index, browserPath, distDir, noise }) {
  const start = Date.now()
  let stage = null
  const finish = (success, extra = {}) => ({ success, durationMs: Date.now() - start, ...extra })
  try {
    stage = await startStage({
      name: `case-${index + 1}`,
      browserPath,
      distDir,
      base: testCase.base,
      isolateSandboxedIframes: testCase.isolateSandboxedIframes,
      viewport: testCase.viewport,
    })
    const { browser, site, sink } = stage
    const openPage = async ({ wait, ...options } = {}) => {
      const page = await browser.newPage(options)
      await page.open({ wait })
      return page
    }
    const timeoutMs = testCase.timeoutMs ?? DEFAULT_CASE_TIMEOUT_MS
    const timer = new AbortController()
    const outcome = await Promise.race([
      testCase.run({ browser, site, sink, openPage }),
      delay(timeoutMs, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`case did not finish within ${timeoutMs}ms`)
      }),
    ]).finally(() => timer.abort())
    if (outcome?.ok !== true) throw new Error(outcome?.symptom ?? 'run() did not return { ok: true }')
    const uncaught = browser.pages.flatMap((page) => page.exceptions).filter((e) => e.where === 'main' && !e.noise)
    if (uncaught.length > 0 && testCase.allowPageExceptions !== true) {
      throw new Error(`${uncaught.length} uncaught main-page exception(s): ${uncaught.map((e) => e.text).join(' | ')}`)
    }
    return finish(true, { note: outcome.note })
  } catch (err) {
    const pages = stage?.browser.pages ?? []
    const diagnostics = await Promise.all(pages.map((page) => page.diagnostics()))
    return finish(false, { symptom: err.message, diagnostics, suspicious: stage?.sink.suspicious() })
  } finally {
    if (stage !== null) {
      collectNoise(noise, stage)
      await stage.dispose()
    }
  }
}

// ── 主流程 ─────────────────────────────────────────────────────────────

function printSummary({ results, noise, revision, totalMs }) {
  console.log('\n=== SUMMARY ===')
  for (const r of results) {
    const tail = r.success ? r.note && `note: ${r.note}` : `symptom: ${r.symptom}`
    console.log(`  ${r.success ? 'PASS' : 'FAIL'}  ${r.id.padEnd(28)} ${String(r.durationMs).padStart(6)}ms  ${r.label}${tail ? `\n        ${tail}` : ''}`)
  }
  const passed = results.filter((r) => r.success).length
  console.log(`\n${passed}/${results.length} passed — total ${totalMs}ms`)
  console.log(`[e2e] ${revision.text}`)
  const now = readRevision()
  if (now.head !== revision.head || now.status !== revision.status) {
    console.log('[e2e] WARNING: HEAD or the set of modified files changed while this run was in progress.')
  }
  const list = (counts) => Object.entries(counts).map(([host, count]) => `${host}×${count}`).join(', ')
  console.log(
    `[e2e] known environment noise, never counted as a hit: AdGuard injection (local.adguard.org) ${noise.adguard} request(s); ` +
      `browser background traffic at the sink: ${list(noise.sink) || 'none'}`,
  )
  if (Object.keys(noise.unknown).length > 0) {
    console.log(`[e2e] WARNING: unclassified host(s) at the sink: ${list(noise.unknown)} — a leak, or new browser traffic for BROWSER_NOISE_HOSTS`)
  }
  return passed === results.length
}

/**
 * 建置並執行 `cases`，回傳 process exit code。離開前一定收尾；中斷訊號由本函式安裝的
 * handler 處理。
 */
export async function runSuite(cases) {
  const browserPath = EDGE_CANDIDATES.find((p) => existsSync(p)) ?? null
  if (browserPath === null) {
    console.log('[e2e] no local Edge/Chromium executable found in known install paths:')
    for (const p of EDGE_CANDIDATES) console.log(`  - ${p}`)
    if (REQUIRE_BROWSER) {
      console.error('[e2e] FAIL: E2E_REQUIRE_BROWSER=1 but there is no browser to run against.')
      return 1
    }
    console.log('[e2e] SKIP: nothing was tested (set E2E_REQUIRE_BROWSER=1 to make this an error).')
    return 0
  }
  const revision = readRevision()
  console.log(`[e2e] openapi-editor — ${revision.text}`)
  if (revision.status !== '') {
    const lines = revision.status.split('\n')
    for (const line of lines.slice(0, 20)) console.log(`        ${line}`)
    if (lines.length > 20) console.log(`        ... and ${lines.length - 20} more`)
  }
  console.log(`[e2e] browser: ${browserPath} (${HEADED ? 'headed' : 'headless'}), ${cases.length} case(s)`)

  installAbortHandlers()
  mkdirSync(SCRATCH_ROOT, { recursive: true })
  runDir = mkdtempSync(join(SCRATCH_ROOT, `run-${process.pid}-`))
  const distDir = join(runDir, 'dist')
  const noise = { adguard: 0, sink: {}, unknown: {} }
  const results = []
  const start = Date.now()
  try {
    console.log('[e2e] building into a temporary directory ...')
    await build(distDir)
    await preflight({ browserPath, distDir, noise })
    for (const [index, testCase] of cases.entries()) {
      process.stdout.write(`[e2e] ${testCase.id} — ${testCase.label} ... `)
      const result = await runCase({ testCase, index, browserPath, distDir, noise })
      results.push({ ...result, id: testCase.id, label: testCase.label })
      console.log(`${result.success ? 'PASS' : 'FAIL'} (${result.durationMs}ms)${result.success ? '' : ` — ${result.symptom}`}`)
      if (!result.success) {
        console.log(`        pages: ${JSON.stringify(result.diagnostics)}`)
        console.log(`        sink (noise excluded): ${JSON.stringify(result.suspicious)}`)
      }
    }
  } finally {
    cleanupSync()
  }
  return printSummary({ results, noise, revision, totalMs: Date.now() - start }) ? 0 : 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runSuite(CASES)
  } catch (err) {
    console.error('[e2e] FATAL', err)
    process.exitCode = 1
  }
}
