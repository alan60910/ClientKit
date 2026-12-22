// @vitest-environment jsdom
/**
 * (internal design doc) T2.5（PLAN r4〈主頁狀態模型〉〈輸入閘口〉〈下載矩陣〉〈版面〉；
 * TASKS T2.5）：主頁接線。直接呼叫 `app.ts` 的 `boot`（注入假 Worker、手動計時器、
 * 下載觸發器、必要時注入預覽 bridge），頁面 DOM 取自真實 `index.html` 的 `<body>`。
 *
 * - 假 Worker：預設在 microtask 內以真正的 `handleRequest`（parse.worker.ts → pipeline）
 *   回應；`hold` 時把請求留著，`releaseHeld()` 才回應；`failCreate` 讓工廠擲錯
 *   （worker-failed{load}）。
 * - 計時器：手動時鐘（debounce、parse-client 逾時都走它），CM6 自己的計時器不受影響。
 * - 播報計數：以 MutationObserver 記錄 `#live-status`／`#alert` 的每一次寫入（不比對最終
 *   文字——「沒有第二次播報」必須能被看見）。
 */
import { undo } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  APP_STRINGS,
  boot,
  errorListItems,
  type App,
  type BootDeps,
  type BridgeEffect,
  type PreviewBridgeFactory,
} from './app.js'
import { EMPTY_REASON, RETRY_HINT_FAILED, type DownloadFile } from './download.js'
import { createEditor } from './editor.js'
import { GATE_MESSAGES, ignoredFilesMessage, type GateFile } from './gate.js'
import type { WorkerEventLike, WorkerLike } from './parse-client.js'
import { handleRequest } from './parse.worker.js'
import { analyze } from './pipeline.js'
import { SAMPLE_SPEC } from './sample.js'
import { STATE_STRINGS } from './state.js'
import { BODY_HTML, flush, manualClock, stubRangeLayout } from './test-support.js'
import {
  PARSE_DEBOUNCE_MS,
  SITE_LIST_MAX,
  WORKER_RETRY_TIMEOUT_MS,
  WORKER_TIMEOUT_MS,
  type Diagnostic,
  type ParseOutcome,
  type UnsafeIntegerSite,
  type WorkerMessage,
  type WorkerRequest,
} from './types.js'

// ── 輸入 ──────────────────────────────────────────────────────────────────

const VALID = 'openapi: 3.0.3\ninfo:\n  title: t\n  version: "1"\npaths: {}\n'
/** 一個重複 key（第 4 行）。 */
const DUP_1 = 'openapi: 3.0.3\ninfo:\n  title: t\n  title: u\n  version: "1"\npaths: {}\n'
/** 同一個錯誤（錯誤數與第一個錯誤行號都不變），只多一行註解。 */
const DUP_1_SAME = `${DUP_1}# note\n`
/** 錯誤數改變（多一個重複 key）。 */
const DUP_2 = `${DUP_1}paths: {}\n`

function syntaxErrors(text: string): Diagnostic[] {
  const o = analyze(text)
  if (o.kind !== 'syntax-error') throw new Error(`前提不成立：${o.kind}`)
  return o.diagnostics
}

function syntaxAnnouncement(text: string): string {
  const errors = syntaxErrors(text).filter((d) => d.severity === 'error')
  return STATE_STRINGS.syntaxError(errors.length, errors[0]?.line)
}

// ── 假 Worker ─────────────────────────────────────────────────────────────

interface WorkerCtl {
  workers: FakeWorker[]
  requests: WorkerRequest[]
  hold: boolean
  held: Array<{ w: FakeWorker; req: WorkerRequest }>
  failCreate: boolean
  releaseHeld(): void
}

class FakeWorker implements WorkerLike {
  private readonly ls: Record<string, Array<(e: WorkerEventLike) => void>> = {
    message: [],
    error: [],
    messageerror: [],
  }
  terminated = false

  constructor(private readonly ctl: WorkerCtl) {
    // 監聽器在工廠回傳後才綁：ready 一律非同步送出。
    queueMicrotask(() => this.emit('message', { data: { ready: true } }))
  }

  postMessage(req: WorkerRequest): void {
    this.ctl.requests.push(req)
    if (this.ctl.hold) {
      this.ctl.held.push({ w: this, req })
      return
    }
    this.reply(req)
  }

  reply(req: WorkerRequest): void {
    const res = handleRequest(req) as WorkerMessage | null
    if (res === null) return
    queueMicrotask(() => this.emit('message', { data: res }))
  }

  terminate(): void {
    this.terminated = true
  }

  addEventListener(type: 'message' | 'error' | 'messageerror', listener: (event: WorkerEventLike) => void): void {
    this.ls[type]!.push(listener)
  }

  emit(type: string, e: WorkerEventLike): void {
    if (this.terminated) return
    for (const l of this.ls[type]!) l(e)
  }
}

function workerCtl(): WorkerCtl {
  const ctl: WorkerCtl = {
    workers: [],
    requests: [],
    hold: false,
    held: [],
    failCreate: false,
    releaseHeld() {
      const held = ctl.held.splice(0)
      for (const { w, req } of held) w.reply(req)
    },
  }
  return ctl
}

// ── 播報記錄 ───────────────────────────────────────────────────────────────

const observers: MutationObserver[] = []

/** 每一次 textContent 寫入記一筆（去掉 NBSP 交替）。 */
function recordWrites(el: HTMLElement): string[] {
  const out: string[] = []
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of Array.from(r.addedNodes)) {
        const text = (n.textContent ?? '').trim()
        if (text !== '') out.push(text)
      }
    }
  })
  mo.observe(el, { childList: true })
  observers.push(mo)
  return out
}

// ── setup ─────────────────────────────────────────────────────────────────

const apps: App[] = []

// jsdom 沒有版面：CM6 的 measure（rAF）會呼叫 Range#getClientRects（見 test-support.ts）。
beforeAll(stubRangeLayout)

/**
 * 偵測巢狀 `EditorView.update`：在一次 update 呼叫（含其 updateListener 階段）尚未返回前又
 * 進入 update。@codemirror/view 6.43 在 updateListener 執行前已把 updateState 設回 Idle，
 * 因此 listener 內的同步 dispatch **不會擲錯**，但仍是重入（同一輪的後續 listener 看到過期的
 * update）——以包裝 `update` 的呼叫深度判定，不依賴 CM6 的例外。
 */
function detectNestedUpdates(): string[] {
  const original = EditorView.prototype.update
  let depth = 0
  const nested: string[] = []
  vi.spyOn(EditorView.prototype, 'update').mockImplementation(function (this: EditorView, trs) {
    if (depth > 0) nested.push(new Error('nested EditorView.update').stack ?? 'nested')
    depth++
    try {
      return original.call(this, trs)
    } finally {
      depth--
    }
  })
  return nested
}

afterEach(() => {
  for (const a of apps.splice(0)) a.destroy()
  for (const mo of observers.splice(0)) mo.disconnect()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

interface Harness {
  app: App
  clock: ReturnType<typeof manualClock>
  ctl: WorkerCtl
  polite: string[]
  alerts: string[]
  downloads: DownloadFile[]
}

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T
}

async function setup(
  over: Partial<BootDeps> = {},
  pre: (ctl: WorkerCtl) => void = () => {},
): Promise<Harness> {
  document.body.innerHTML = BODY_HTML
  const clock = manualClock()
  const ctl = workerCtl()
  pre(ctl)
  const polite = recordWrites(el('live-status'))
  const alerts = recordWrites(el('alert'))
  const downloads: DownloadFile[] = []
  const app = boot({
    document,
    window,
    createWorker: () => {
      if (ctl.failCreate) throw new Error('worker 載入失敗')
      const w = new FakeWorker(ctl)
      ctl.workers.push(w)
      return w
    },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    triggerDownload: (f) => downloads.push(f),
    initial: { text: VALID, basename: { base: 'openapi', yml: false } },
    ...over,
  })
  apps.push(app)
  await flush()
  return { app, clock, ctl, polite, alerts, downloads }
}

/** 模擬打字／貼上：一個 transaction 取代全文，再等 debounce 與 Worker。 */
async function edit(h: Harness, text: string): Promise<void> {
  const view = h.app.editor.view
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: 'input.paste' })
  await h.clock.advance(PARSE_DEBOUNCE_MS)
}

function errorItems(): string[] {
  return Array.from(el('error-list').querySelectorAll('li')).map((li) => (li.textContent ?? '').trim())
}

function statusText(): string {
  return el('status-bar').textContent ?? ''
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

function fakeFile(name: string, content: string | Uint8Array): GateFile & { reads: number } {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
  const f = {
    name,
    size: bytes.length,
    reads: 0,
    arrayBuffer: async (): Promise<ArrayBuffer> => {
      f.reads++
      return bytes.slice().buffer
    },
  }
  return f
}

async function choose(files: GateFile[]): Promise<void> {
  const input = el<HTMLInputElement>('file-input')
  Object.defineProperty(input, 'files', { configurable: true, value: files })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  await flush()
}

function dropEvent(type: 'drop' | 'dragover', files: GateFile[]): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'dataTransfer', { value: { files } })
  return ev
}

/** 會回應 iframe-loaded／bridge-ready／rendered 的假 bridge（M3 前驗證接縫與「預覽已更新」）。 */
function scriptedBridge(log: BridgeEffect[]): PreviewBridgeFactory {
  return (ctx) => ({
    start() {
      queueMicrotask(() => {
        ctx.dispatch({ type: 'iframe-loaded', now: ctx.now() })
        ctx.dispatch({ type: 'bridge-ready', now: ctx.now() })
      })
    },
    handle(fx) {
      log.push(fx)
      if (fx.type === 'send-render') {
        queueMicrotask(() =>
          ctx.dispatch({ type: 'rendered', seq: fx.seq, operationCount: 0, hasErrors: false, blocked: 0, now: ctx.now() }),
        )
      }
    },
    dispose() {},
  })
}

// ── 測試 ──────────────────────────────────────────────────────────────────

describe('開機', () => {
  it('開機即排程第一次解析（沒有 doc 變更）；第一個 ok 不播報；錯誤清單為空', async () => {
    const h = await setup()
    expect(h.ctl.requests).toHaveLength(1)
    expect(h.ctl.requests[0]).toMatchObject({ kind: 'preview', text: VALID })
    expect(h.app.getState().latest?.outcome.kind).toBe('ok')
    expect(h.polite).toEqual([])
    expect(h.alerts).toEqual([])
    expect(errorItems()).toEqual([])
    expect(el('error-count').textContent).toBe('0')
    expect(el('error-list-empty').hidden).toBe(false)
    // CM6 掛在 #editor-host；預覽佔位保留
    expect(el('editor-host').querySelector('.cm-editor')).not.toBeNull()
    expect(el('preview-placeholder')).not.toBeNull()
  })

  it('未給 initial 時以 SAMPLE_SPEC 開機（basename openapi）', async () => {
    document.body.innerHTML = BODY_HTML
    const clock = manualClock()
    const ctl = workerCtl()
    const app = boot({
      document,
      window,
      createWorker: () => new FakeWorker(ctl),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
    })
    apps.push(app)
    expect(app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(app.editor.getBasename()).toEqual({ base: 'openapi', yml: false })
  })

  it('下載鈕初始狀態在開機當下設定（HTML 靜態為啟用）：空文件兩鈕停用並顯示原因', () => {
    document.body.innerHTML = BODY_HTML
    const clock = manualClock()
    const ctl = workerCtl()
    ctl.hold = true
    const app = boot({
      document,
      window,
      createWorker: () => new FakeWorker(ctl),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      initial: { text: '', basename: { base: 'openapi', yml: false } },
    })
    apps.push(app)
    // 結果尚未到達（hold）
    expect(app.getState().latest).toBeNull()
    const y = el<HTMLButtonElement>('download-yaml')
    const j = el<HTMLButtonElement>('download-json')
    expect(y.disabled).toBe(true)
    expect(j.disabled).toBe(true)
    const reason = el('download-yaml-reason')
    expect(reason.hidden).toBe(false)
    expect(reason.textContent).toBe(EMPTY_REASON)
    expect(y.getAttribute('aria-describedby')).toBe('download-yaml-reason')
    expect(j.getAttribute('aria-describedby')).toBe('download-yaml-reason')
    expect(y.title).toBe(EMPTY_REASON)
  })
})

describe('syntax-error 播報與錯誤清單', () => {
  it('列出行／欄、設定 lint 標記、播報一次；同樣錯誤不再播；錯誤數改變再播', async () => {
    const h = await setup()
    await edit(h, DUP_1)
    const diags = syntaxErrors(DUP_1)
    expect(diags.length).toBeGreaterThan(0)
    const d0 = diags[0]!
    expect(errorItems()[0]).toBe(`第 ${d0.line} 行第 ${d0.col} 欄：${d0.message}`)
    expect(el('error-count').textContent).toBe(String(diags.filter((d) => d.severity === 'error').length))
    expect(el('error-list-empty').hidden).toBe(true)
    expect(h.polite).toEqual([syntaxAnnouncement(DUP_1)])
    // 標記（推送式 setDiagnostics）
    const view = h.app.editor.view
    await flush()
    expect(view.dom.querySelectorAll('.cm-lintRange-error').length).toBeGreaterThan(0)

    // 錯誤數與第一個錯誤行號不變 → 不再播
    expect(syntaxAnnouncement(DUP_1_SAME)).toBe(syntaxAnnouncement(DUP_1))
    await edit(h, DUP_1_SAME)
    expect(h.polite).toHaveLength(1)

    // 錯誤數改變 → 再播
    expect(syntaxAnnouncement(DUP_2)).not.toBe(syntaxAnnouncement(DUP_1))
    await edit(h, DUP_2)
    expect(h.polite).toEqual([syntaxAnnouncement(DUP_1), syntaxAnnouncement(DUP_2)])
  })

  it('修正後：清掉標記與錯誤清單；M2 no-op bridge 不播「預覽已更新」（需 rendered 確認，M3）', async () => {
    const h = await setup()
    await edit(h, DUP_1)
    await edit(h, VALID)
    await flush()
    expect(errorItems()).toEqual([])
    expect(h.app.editor.view.dom.querySelectorAll('.cm-lintRange-error')).toHaveLength(0)
    expect(h.polite).toEqual([syntaxAnnouncement(DUP_1)])
  })

  it('bridge 接縫：rendered 確認後從錯誤恢復播「預覽已更新」一次；錯誤期間顯示「預覽已過期」徽章', async () => {
    const log: BridgeEffect[] = []
    const h = await setup({ bridge: scriptedBridge(log) })
    expect(log.some((fx) => fx.type === 'send-render')).toBe(true)
    expect(el('preview-badge').hidden).toBe(true)

    await edit(h, DUP_1)
    expect(el('preview-badge').hidden).toBe(false)
    expect(el('preview-badge').textContent).toBe(STATE_STRINGS.staleBadge)

    await edit(h, VALID)
    await flush()
    expect(h.polite).toEqual([syntaxAnnouncement(DUP_1), STATE_STRINGS.previewUpdated])
    expect(el('preview-badge').hidden).toBe(true)
  })

  it('點錯誤項目：游標移到該診斷的 from，並聚焦編輯器', async () => {
    const h = await setup()
    await edit(h, DUP_1)
    const d0 = syntaxErrors(DUP_1)[0]!
    const jump = el('error-list').querySelector('button') as HTMLButtonElement
    expect(jump).not.toBeNull()
    jump.click()
    expect(h.app.editor.view.state.selection.main.head).toBe(d0.from)
    expect(document.activeElement).toBe(h.app.editor.view.contentDOM)
  })
})

describe('empty', () => {
  it('不播報、錯誤清單為空、顯示「尚無內容」覆蓋層', async () => {
    const h = await setup()
    await edit(h, '')
    expect(h.app.getState().latest?.outcome.kind).toBe('empty')
    expect(h.polite).toEqual([])
    expect(errorItems()).toEqual([])
    const overlay = el('preview-overlay')
    expect(overlay.hidden).toBe(false)
    expect(overlay.textContent).toBe(STATE_STRINGS.emptyOverlay)
    expect(el('preview-placeholder')).not.toBeNull()
  })
})

describe('too-long（單一路徑）', () => {
  it('STATE_STRINGS.tooLong 與 GATE_MESSAGES.tooLong 為同一字串', () => {
    expect(GATE_MESSAGES.tooLong).toBe(STATE_STRINGS.tooLong)
  })

  it('貼上超過上限：內容不變、播報一次、狀態列顯示；內容變更後再次超限會再播', async () => {
    const h = await setup({ editor: { capUnits: 200 } })
    const view = h.app.editor.view
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'x'.repeat(300) }, userEvent: 'input.paste' })
    await flush()
    expect(h.app.editor.getText()).toBe(VALID)
    expect(h.polite).toEqual([STATE_STRINGS.tooLong])
    expect(statusText()).toContain(STATE_STRINGS.tooLong)

    // 內容變更（下一次 parse-scheduled）後重新武裝
    await edit(h, `${VALID}# a\n`)
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'x'.repeat(300) }, userEvent: 'input.paste' })
    await flush()
    expect(h.polite).toEqual([STATE_STRINGS.tooLong, STATE_STRINGS.tooLong])
  })

  it('閘口 too-long（檔案正規化後 > 4,000,000 units）：同一路徑播報、內容與 basename 不變', async () => {
    const h = await setup()
    const big = new Uint8Array(4_000_001).fill(0x61)
    await choose([fakeFile('huge.yaml', big)])
    expect(h.app.editor.getText()).toBe(VALID)
    expect(h.app.editor.getBasename()).toEqual({ base: 'openapi', yml: false })
    expect(h.polite).toEqual([STATE_STRINGS.tooLong])
    expect(statusText()).toContain(STATE_STRINGS.tooLong)
  })
})

describe('worker-timeout 與重試', () => {
  it('逾時 → 錯誤清單「解析逾時」＋重試鈕 → 重試以新 seq、20 s 時限派送 → 結果清掉錯誤', async () => {
    const h = await setup({}, (ctl) => {
      ctl.hold = true
    })
    expect(h.app.getState().latest).toBeNull()
    await h.clock.advance(WORKER_TIMEOUT_MS)
    expect(h.app.getState().latest?.outcome.kind).toBe('worker-timeout')
    expect(errorItems()[0]).toContain(STATE_STRINGS.workerTimeout)
    expect(h.polite).toEqual([STATE_STRINGS.workerTimeout])
    expect(h.ctl.workers[0]!.terminated).toBe(true)

    const retry = el('error-list').querySelector('[data-testid="retry-longer"]') as HTMLButtonElement
    expect(retry.textContent).toBe(APP_STRINGS.retryLonger)
    const seqBefore = h.app.getState().latestParseSeq
    retry.click()
    await flush()
    expect(h.app.getState().latestParseSeq).toBe(seqBefore + 1)
    expect(h.ctl.requests).toHaveLength(2)
    expect(h.ctl.requests[1]).toMatchObject({ kind: 'preview', text: VALID })
    expect(h.ctl.workers).toHaveLength(2)

    // 20 s 時限：超過 10 s 仍未逾時
    await h.clock.advance(WORKER_RETRY_TIMEOUT_MS - 1)
    expect(h.ctl.workers[1]!.terminated).toBe(false)
    expect(h.app.getState().latest!.seq).toBe(seqBefore)

    h.ctl.hold = false
    h.ctl.releaseHeld()
    await flush()
    expect(h.app.getState().latest).toMatchObject({ seq: seqBefore + 1 })
    expect(h.app.getState().latest!.outcome.kind).toBe('ok')
    expect(errorItems()).toEqual([])
    expect(h.polite).toEqual([STATE_STRINGS.workerTimeout])
  })
})

describe('worker-failed', () => {
  it('role=alert 播報一次；錯誤清單「解析器無法執行」；下載：同格式原文、轉換停用', async () => {
    const h = await setup({}, (ctl) => {
      ctl.failCreate = true
    })
    expect(h.alerts).toEqual([STATE_STRINGS.workerFailed])
    expect(el('alert').classList.contains('is-empty')).toBe(false)
    expect(errorItems()).toEqual([STATE_STRINGS.workerFailed])
    expect(el<HTMLButtonElement>('download-yaml').disabled).toBe(false)
    expect(el<HTMLButtonElement>('download-json').disabled).toBe(true)
    expect(el('download-json-reason').textContent).toContain(RETRY_HINT_FAILED)

    await edit(h, `${VALID}# again\n`)
    expect(h.app.getState().latest?.outcome.kind).toBe('worker-failed')
    expect(h.alerts).toHaveLength(1)
  })

  it('Worker 恢復後 alert 區清空', async () => {
    const h = await setup({}, (ctl) => {
      ctl.failCreate = true
    })
    h.ctl.failCreate = false
    await edit(h, `${VALID}# ok\n`)
    expect(h.app.getState().latest?.outcome.kind).toBe('ok')
    expect(el('alert').textContent).toBe('')
    expect(el('alert').classList.contains('is-empty')).toBe(true)
  })
})

describe('language-off（R13）', () => {
  const thresholds = { offAbove: 2000, onAtOrBelow: 1800 }
  const pad = (n: number): string => `${VALID}#${'x'.repeat(n - VALID.length - 2)}\n`

  it('replaceAll 進入 > offAbove → 播一次；回到 ≤ onAtOrBelow 不播；再次超過會再播', async () => {
    const h = await setup({ editor: { languageThresholds: thresholds } })
    h.app.editor.replaceAll(pad(2001))
    await flush()
    expect(h.app.editor.isLanguageOn()).toBe(false)
    expect(h.polite).toEqual([STATE_STRINGS.languageOff])
    // G1／R13(c)：可見狀態列也告知（關閉期間常駐一句）
    expect(count(statusText(), STATE_STRINGS.languageOff)).toBe(1)
    await edit(h, pad(1900))
    expect(h.app.editor.isLanguageOn()).toBe(false)
    expect(count(statusText(), STATE_STRINGS.languageOff)).toBe(1)
    await edit(h, pad(1800))
    expect(h.app.editor.isLanguageOn()).toBe(true)
    expect(h.polite).toEqual([STATE_STRINGS.languageOff])
    expect(statusText()).not.toContain(STATE_STRINGS.languageOff)
    await edit(h, pad(2100))
    expect(h.polite).toEqual([STATE_STRINGS.languageOff, STATE_STRINGS.languageOff])
    expect(count(statusText(), STATE_STRINGS.languageOff)).toBe(1)
  })

  it('以 > offAbove 的初始文件開機（建立時不發事件）→ 補播一次；可見狀態列也顯示', async () => {
    const h = await setup({
      editor: { languageThresholds: thresholds },
      initial: { text: pad(2500), basename: { base: 'openapi', yml: false } },
    })
    expect(h.app.editor.isLanguageOn()).toBe(false)
    expect(h.polite).toEqual([STATE_STRINGS.languageOff])
    expect(count(statusText(), STATE_STRINGS.languageOff)).toBe(1)
  })

  it('語言層槽位與其他狀態列訊息並存：notice 更新不會蓋掉它', async () => {
    const h = await setup({ editor: { languageThresholds: thresholds } })
    h.app.editor.replaceAll(pad(2001))
    await flush()
    h.app.setStatusSlot('notice', ['其他訊息'])
    expect(statusText()).toContain(STATE_STRINGS.languageOff)
    expect(statusText()).toContain('其他訊息')
  })
})

// ── F2：錯誤清單位點上限（第二層防線）──────────────────────────────────────

function site(i: number): UnsafeIntegerSite {
  return { pointer: `/x/${i}`, raw: '9223372036854775807', from: i, to: i + 19, line: i + 1, col: 1 }
}

function renderableOutcome(sites: number, total: number, degraded: Diagnostic[] = []): ParseOutcome {
  return {
    kind: 'ok',
    source: 'yaml',
    version: { field: 'openapi', raw: '3.0.3' },
    specJson: '{"openapi":"3.0.3"}',
    unsafeIntegers: Array.from({ length: sites }, (_, i) => site(i)),
    unsafeIntegerTotal: total,
    degraded,
  }
}

/** 對任何請求都回同一個手工 outcome 的 Worker（不經真 pipeline）。 */
function cannedWorker(outcome: ParseOutcome): WorkerLike {
  const ls: Record<string, Array<(e: WorkerEventLike) => void>> = { message: [], error: [], messageerror: [] }
  return {
    postMessage(req: WorkerRequest) {
      queueMicrotask(() => ls.message!.forEach((l) => l({ data: { id: req.id, outcome } })))
    },
    terminate() {},
    addEventListener(type, l) {
      ls[type]!.push(l)
    },
  }
}

describe('錯誤清單位點上限（F2）', () => {
  it('大整數：恰 SITE_LIST_MAX 筆且總數相同 → 全列、沒有「另有」列', () => {
    const items = errorListItems(renderableOutcome(SITE_LIST_MAX, SITE_LIST_MAX))
    expect(items).toHaveLength(SITE_LIST_MAX)
    expect(items.every((it) => it.from !== undefined)).toBe(true)
  })

  it('大整數：總數超過已列筆數 → 加一列「另有 N 處未列出」（N＝總數−已列；warning、不帶 from）', () => {
    const items = errorListItems(renderableOutcome(SITE_LIST_MAX, 250))
    expect(items).toHaveLength(SITE_LIST_MAX + 1)
    const last = items[items.length - 1]!
    expect(last).toEqual({ severity: 'warning', text: APP_STRINGS.moreUnlisted(150) })
    expect(APP_STRINGS.moreUnlisted(150)).toBe('另有 150 處未列出')
  })

  it('第二層防線：outcome 傳來超過上限的位點也只列 SITE_LIST_MAX 筆', () => {
    const items = errorListItems(renderableOutcome(SITE_LIST_MAX + 50, 1000))
    expect(items).toHaveLength(SITE_LIST_MAX + 1)
    expect(items[SITE_LIST_MAX]!.text).toBe(APP_STRINGS.moreUnlisted(1000 - SITE_LIST_MAX))
  })

  it('總數欄位缺漏／非數字或小於清單長度 → 以清單長度計', () => {
    const broken = { ...renderableOutcome(SITE_LIST_MAX + 7, 0) } as unknown as Record<string, unknown>
    delete broken.unsafeIntegerTotal
    const items = errorListItems(broken as unknown as ParseOutcome)
    expect(items).toHaveLength(SITE_LIST_MAX + 1)
    expect(items[SITE_LIST_MAX]!.text).toBe(APP_STRINGS.moreUnlisted(7))
    expect(errorListItems(renderableOutcome(3, 1))).toHaveLength(3)
  })

  it('degraded：normalize 自帶的「100＋彙總列」原樣保留；超過時截斷並加「另有」列', () => {
    const d = (i: number): Diagnostic => ({ severity: 'warning', message: `d${i}`, line: i + 1 })
    const normal = Array.from({ length: SITE_LIST_MAX + 1 }, (_, i) => d(i))
    expect(errorListItems(renderableOutcome(0, 0, normal))).toHaveLength(SITE_LIST_MAX + 1)
    const huge = Array.from({ length: SITE_LIST_MAX + 40 }, (_, i) => d(i))
    const items = errorListItems(renderableOutcome(0, 0, huge))
    expect(items).toHaveLength(SITE_LIST_MAX + 1)
    expect(items[SITE_LIST_MAX]!.text).toBe(APP_STRINGS.moreUnlisted(40))
  })

  it('jsdom：大量大整數只建 SITE_LIST_MAX 個跳轉鈕＋一列「另有」', async () => {
    const outcome = renderableOutcome(SITE_LIST_MAX + 20, 5000)
    await setup({ createWorker: () => cannedWorker(outcome) })
    const lis = el('error-list').querySelectorAll('li')
    expect(lis).toHaveLength(SITE_LIST_MAX + 1)
    expect(el('error-list').querySelectorAll('button.oae-errors__jump')).toHaveLength(SITE_LIST_MAX)
    expect(errorItems()[SITE_LIST_MAX]).toBe(APP_STRINGS.warningPrefix + APP_STRINGS.moreUnlisted(5000 - SITE_LIST_MAX))
    expect(el('error-count').textContent).toBe('0')
  })
})

describe('重入（CM6 update 進行中的回呼不得寫編輯器）', () => {
  it('負向對照：onEvent／onDocChange 內同步寫編輯器 → 偵測到巢狀 update', () => {
    document.body.innerHTML = BODY_HTML
    const nested = detectNestedUpdates()
    const editor = createEditor({
      parent: el('editor-host'),
      doc: 'a: 1\n',
      capUnits: 100,
      languageThresholds: { offAbove: 10, onAtOrBelow: 5 },
      onEvent: (e) => {
        if (e.type === 'language-off') editor.setLanguage('json')
        if (e.type === 'too-long') editor.setDiagnostics([], editor.getDocRef())
      },
    })
    editor.view.dispatch({ changes: { from: 0, insert: 'b: '.repeat(10) } })
    expect(nested).toHaveLength(1)
    editor.view.dispatch({ changes: { from: 0, insert: 'c'.repeat(200) } })
    expect(nested).toHaveLength(2)
    editor.destroy()
  })

  it('app：一個 transaction 同時觸發 language-off＋格式改變，再觸發 too-long——沒有巢狀 update，語言與標記延後套用', async () => {
    const h = await setup({ editor: { capUnits: 4000, languageThresholds: { offAbove: 2000, onAtOrBelow: 1800 } } })
    const nested = detectNestedUpdates()
    expect(h.app.editor.getLanguage()).toBe('yaml')
    const json = `{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{},"x":"${'y'.repeat(2100)}"}\n`
    const view = h.app.editor.view
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: json }, userEvent: 'input.paste' })
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'z'.repeat(3000) }, userEvent: 'input.paste' })
    expect(nested).toEqual([])
    await h.clock.advance(PARSE_DEBOUNCE_MS)
    await flush()
    expect(nested).toEqual([])
    expect(h.polite).toEqual([STATE_STRINGS.languageOff, STATE_STRINGS.tooLong])
    expect(h.app.getState().latest?.outcome).toMatchObject({ kind: 'ok', source: 'json' })
    expect(h.app.editor.getLanguage()).toBe('json')
  })
})

describe('上傳／拖放（閘口）', () => {
  it('ok：取代內容＋basename（下載檔名沿用），input 重置', async () => {
    const h = await setup()
    await choose([fakeFile('C:\\fakepath\\pets.yml', DUP_1)])
    expect(h.app.editor.getText()).toBe(DUP_1)
    expect(h.app.editor.getBasename()).toEqual({ base: 'pets', yml: true })
    expect(el<HTMLInputElement>('file-input').value).toBe('')
    await h.clock.advance(PARSE_DEBOUNCE_MS)
    el<HTMLButtonElement>('download-yaml').click()
    await flush()
    expect(h.downloads.map((f) => f.filename)).toEqual(['pets.yml'])
    // 上傳是單一 transaction：undo 一次即還原內容與 basename
    undo(h.app.editor.view)
    expect(h.app.editor.getText()).toBe(VALID)
    expect(h.app.editor.getBasename()).toEqual({ base: 'openapi', yml: false })
  })

  it('UTF-16 檔：內容不動、播報友善訊息、狀態列可見', async () => {
    const h = await setup()
    await choose([fakeFile('u16.yaml', new Uint8Array([0xff, 0xfe, 0x61, 0x00]))])
    expect(h.app.editor.getText()).toBe(VALID)
    expect(h.polite).toEqual([GATE_MESSAGES.utf16])
    expect(statusText()).toContain(GATE_MESSAGES.utf16)
  })

  it('多檔：只取第一個、提示其餘被略過（播報＋狀態列）', async () => {
    const h = await setup()
    const second = fakeFile('b.yaml', 'b: 2\n')
    await choose([fakeFile('a.yaml', DUP_1), second])
    expect(h.app.editor.getText()).toBe(DUP_1)
    expect(second.reads).toBe(0)
    expect(h.polite).toEqual([ignoredFilesMessage(1)])
    expect(statusText()).toContain(ignoredFilesMessage(1))
  })

  it('R4：來源含 CRLF／BOM → 狀態列告知一次（之後的下載不重複）', async () => {
    const h = await setup()
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(VALID.replace(/\n/g, '\r\n'))])
    await choose([fakeFile('crlf.yaml', bytes)])
    expect(h.app.editor.getText()).toBe(VALID)
    const note = APP_STRINGS.sourceNormalized({ hadBom: true, hadCrlf: true })
    expect(count(statusText(), note)).toBe(1)
    await h.clock.advance(PARSE_DEBOUNCE_MS)
    el<HTMLButtonElement>('download-yaml').click()
    await flush()
    expect(h.downloads).toHaveLength(1)
    expect(count(statusText(), note)).toBe(1)
  })

  it('window 層 dragover／drop 一律 preventDefault；編輯區外的檔案拖放也導向閘口', async () => {
    const h = await setup()
    const over = dropEvent('dragover', [])
    document.body.dispatchEvent(over)
    expect(over.defaultPrevented).toBe(true)

    const drop = dropEvent('drop', [fakeFile('outside.json', '{"openapi":"3.0.3"}\n')])
    document.body.dispatchEvent(drop)
    expect(drop.defaultPrevented).toBe(true)
    await flush()
    expect(h.app.editor.getText()).toBe('{"openapi":"3.0.3"}\n')
    expect(h.app.editor.getBasename()).toEqual({ base: 'outside', yml: false })

    // 沒有檔案的 drop（文字等）只 preventDefault
    const textDrop = dropEvent('drop', [])
    document.body.dispatchEvent(textDrop)
    expect(textDrop.defaultPrevented).toBe(true)
  })

  it('編輯區內的檔案拖放只處理一次（冒泡到 window 不重複讀檔、不重複提示）', async () => {
    const h = await setup()
    const first = fakeFile('first.yaml', DUP_1)
    const ev = dropEvent('drop', [first, fakeFile('second.yaml', 'b: 2\n')])
    h.app.editor.view.contentDOM.dispatchEvent(ev)
    await flush()
    expect(first.reads).toBe(1)
    expect(h.app.editor.getText()).toBe(DUP_1)
    expect(h.polite.filter((t) => t === ignoredFilesMessage(1))).toHaveLength(1)
  })
})

describe('清空／載入範例', () => {
  it('清空：內容清掉、basename 回預設；undo 一次還原；讓進行中的上傳失效', async () => {
    const h = await setup()
    await choose([fakeFile('mine.yml', DUP_1)])
    let release!: () => void
    const gateOpen = new Promise<void>((r) => (release = r))
    const slow = fakeFile('slow.yaml', 'slow: 1\n')
    const realRead = slow.arrayBuffer
    slow.arrayBuffer = async () => {
      await gateOpen
      return realRead()
    }
    await choose([slow])
    el<HTMLButtonElement>('clear-button').click()
    expect(h.app.editor.getText()).toBe('')
    expect(h.app.editor.getBasename()).toEqual({ base: 'openapi', yml: false })
    release()
    await flush()
    expect(h.app.editor.getText()).toBe('')

    undo(h.app.editor.view)
    expect(h.app.editor.getText()).toBe(DUP_1)
    expect(h.app.editor.getBasename()).toEqual({ base: 'mine', yml: true })
  })

  it('載入範例：取代為 SAMPLE_SPEC（basename openapi、.yaml）', async () => {
    const h = await setup()
    el<HTMLButtonElement>('load-sample').click()
    expect(h.app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(h.app.editor.getBasename()).toEqual({ base: 'openapi', yml: false })
  })
})

describe('下載按鈕（下載矩陣）', () => {
  it('YAML ok：兩鈕可按、無停用說明', async () => {
    await setup()
    expect(el<HTMLButtonElement>('download-yaml').disabled).toBe(false)
    expect(el<HTMLButtonElement>('download-json').disabled).toBe(false)
    expect(el('download-json').hasAttribute('aria-describedby')).toBe(false)
    expect(el('download-reason').hidden).toBe(true)
  })

  it('YAML syntax-error：YAML 可按（半成品），JSON 停用並以可見文字＋aria-describedby＋title 說明', async () => {
    const h = await setup()
    await edit(h, DUP_1)
    const j = el<HTMLButtonElement>('download-json')
    expect(el<HTMLButtonElement>('download-yaml').disabled).toBe(false)
    expect(j.disabled).toBe(true)
    expect(j.getAttribute('aria-describedby')).toBe('download-json-reason')
    const reason = el('download-json-reason')
    expect(reason.hidden).toBe(false)
    expect(reason.textContent).toContain('下載 JSON')
    expect(j.title.length).toBeGreaterThan(0)
    expect(reason.textContent).toContain(j.title)
  })

  it('下載進行中兩鈕都停用；完成後恢復並產生恰一個檔案', async () => {
    const h = await setup()
    h.ctl.hold = true
    el<HTMLButtonElement>('download-json').click()
    await flush()
    expect(el<HTMLButtonElement>('download-yaml').disabled).toBe(true)
    expect(el<HTMLButtonElement>('download-json').disabled).toBe(true)
    h.ctl.hold = false
    h.ctl.releaseHeld()
    await flush()
    expect(el<HTMLButtonElement>('download-yaml').disabled).toBe(false)
    expect(el<HTMLButtonElement>('download-json').disabled).toBe(false)
    expect(h.downloads.map((f) => [f.filename, f.mimeType])).toEqual([['openapi.json', 'application/json']])
  })

  it('格式來源：Worker 結果的 source 決定編輯器語言（JSON 內容 → json）', async () => {
    const h = await setup()
    await edit(h, '{"openapi":"3.0.3","info":{"title":"t","version":"1"},"paths":{}}\n')
    await flush()
    expect(h.app.editor.getLanguage()).toBe('json')
  })
})

/** main.ts 的 bridge 以 `new MessageChannel()` 建立的主頁端 port（記錄送出的訊息）。 */
interface StubPort {
  onmessage: ((ev: MessageEvent) => void) | null
  readonly sent: unknown[]
  postMessage(m: unknown): void
  close(): void
}

interface MainBoot {
  created: unknown[]
  /** 每個 `new MessageChannel()` 的 port1（依建立順序）。 */
  ports: StubPort[]
  iframe: HTMLIFrameElement
}

/** `bootMain` 固定亂數下 bridge 產生的 nonce。 */
const MAIN_NONCE = 'A'.repeat(32)

/** 以真實入口 `main.ts` 開機（假 Worker、假 MessageChannel）；回傳記錄。 */
async function bootMain(): Promise<MainBoot> {
  document.body.innerHTML = BODY_HTML
  const created: unknown[] = []
  class StubWorker {
    constructor(url: URL, opts: unknown) {
      created.push([String(url), opts])
    }
    postMessage(): void {}
    terminate(): void {}
    addEventListener(): void {}
  }
  vi.stubGlobal('Worker', StubWorker)
  // T3.6：main.ts 接上真 bridge。jsdom 沒有可轉移的 MessagePort：以假 channel 免得留下真 port，
  // 並記下 port1（H2／🟡-3：模擬 iframe 端的 ready／open-link，斷言 theme 訊息）。
  const ports: StubPort[] = []
  class StubChannel {
    port1: StubPort = {
      onmessage: null,
      sent: [],
      postMessage(m: unknown): void {
        this.sent.push(m)
      },
      close(): void {},
    }
    port2 = {}
    constructor() {
      ports.push(this.port1)
    }
  }
  vi.stubGlobal('MessageChannel', StubChannel)
  // nonce：main.ts 的 bridge 以預設 `crypto.getRandomValues` 產生；iframe 的 load#1 可能在
  // `await import` 返回前就發生（來不及攔 `contentWindow.postMessage`），所以固定亂數來源：
  // 24 個 0 位元組 → base64url 為 32 個 'A'。
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(b: T): T => {
    if (b instanceof Uint8Array) b.fill(0)
    return b
  })
  vi.resetModules()
  await import('./main.js')
  const iframe = el('preview-frame-mount').querySelector('iframe') as HTMLIFrameElement
  return { created, ports, iframe }
}

describe('main.ts', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.documentElement.removeAttribute('data-theme')
    try {
      localStorage.clear()
    } catch {
      // jsdom localStorage 不可用時略過
    }
  })

  it('以真實入口開機：掛上編輯器並以 Worker 工廠建立 parse worker', async () => {
    const { created } = await bootMain()
    expect(el('editor-host').querySelector('.cm-editor')).not.toBeNull()
    expect(created).toHaveLength(1)
    expect(String((created[0] as [string])[0])).toMatch(/parse\.worker\.ts/)
    expect((created[0] as [string, unknown])[1]).toEqual({ type: 'module' })
    // T3.6：預覽 iframe 由真 bridge 建在專屬掛載點（sandbox 恰為 allow-scripts）
    const frames = el('preview-frame-mount').querySelectorAll('iframe')
    expect(frames).toHaveLength(1)
    expect(frames[0]!.getAttribute('sandbox')).toBe('allow-scripts')
  })

  it('🟡-3 真接線：ready 後 iframe 的 open-link（焦點在 iframe、有啟動）→ window.open；焦點在編輯器則不開；主題鈕 → port 收到 theme', async () => {
    const { ports, iframe } = await bootMain()
    for (let i = 0; i < 20 && ports.length === 0; i++) await flush()
    expect(ports).toHaveLength(1)
    const port = ports[0]!
    expect(typeof port.onmessage).toBe('function')
    // nonce 來自固定亂數（24 bytes 全 0 → MAIN_NONCE）
    const rng = vi.mocked(globalThis.crypto.getRandomValues)
    expect(rng.mock.calls.some(([b]) => b instanceof Uint8Array && b.length === 24)).toBe(true)
    const toggle = document.querySelector<HTMLButtonElement>('.theme-toggle')!
    port.onmessage!({ data: { type: 'ready', nonce: MAIN_NONCE } } as MessageEvent)

    // 主題（wireSiteTheme 接線）
    expect(port.sent).toEqual([])
    toggle.click()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(port.sent).toContainEqual({ type: 'theme', mode: 'dark' })

    // 外部連結（onOpenLink＋isPreviewFocused 接線；isUserActive／window.open 為預設實作）
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: true } })
    try {
      // 有啟動但焦點在主頁編輯器（🟡-1 情境）：不開、後備列不出現
      const editor = el('editor-host').querySelector<HTMLElement>('.cm-content')!
      editor.focus()
      expect(document.activeElement).toBe(editor)
      port.onmessage!({ data: { type: 'open-link', url: 'https://evil.example/x' } } as MessageEvent)
      expect(open).not.toHaveBeenCalled()
      expect(el('preview-link-fallback').hidden).toBe(true)

      iframe.focus()
      expect(document.activeElement).toBe(iframe)
      port.onmessage!({ data: { type: 'open-link', url: 'https://docs.example/a?b=1' } } as MessageEvent)
      expect(open).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenCalledWith('https://docs.example/a?b=1', '_blank', 'noopener,noreferrer')
      expect(el('preview-link-fallback-link').getAttribute('href')).toBe('https://docs.example/a?b=1')
    } finally {
      delete (navigator as unknown as Record<string, unknown>).userActivation
    }
  })
})
