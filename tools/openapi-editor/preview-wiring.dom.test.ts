// @vitest-environment jsdom
/**
 * sprint 19 T3.6（PLAN r4.1〈Bridge 協定（單一狀態機）〉〈主頁狀態模型〉〈草稿（R6）〉開機哨兵、
 * 〈Bridge 協定〉連結（r4）、〈M3 交接〉3／6；TASKS T3.6）：主頁 ↔ 預覽接線。
 *
 * 以**假 bridge** 驅動 `boot`（真 reducer、真 view／announcer、真 parse 管線經假 Worker）：
 * 假 bridge 只記錄 reducer 交給它的效果，iframe 端的事實（load、ready、rendered、error、
 * 導航、逾時）由測試經 `ctx.dispatch` 送回。另有一組以**真 bridge**（`createPreviewBridge`，
 * 假 port）組成與 `main.ts` 相同的接線，驗主題與 `open-link` 兩條跨模組路徑。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { THEME_STORAGE_KEY, initThemeSync, initThemeToggle } from '../../src/theme.js'
import {
  boot,
  wireSiteTheme,
  type App,
  type BootDeps,
  type BridgeContext,
  type BridgeEffect,
  type PreviewBridgeFactory,
} from './app.js'
import { createAnnouncer } from './announcer.js'
import { createPreviewBridge, type BridgePort } from './bridge.js'
import { URL_MAX, validateExternalUrl, type ParentPortMessage, type ThemeMode } from './bridge-protocol.js'
import { OPEN_LINK_FEATURES, OPEN_LINK_MIN_INTERVAL_MS } from './link-opener.js'
import type { WorkerEventLike, WorkerLike } from './parse-client.js'
import { handleRequest } from './parse.worker.js'
import { APP_STRINGS } from './present.js'
import { DRAFT_KEY, RENDER_PENDING_KEY, createDraftStore, type StorageLike } from './storage.js'
import { DEAD_ALERT, POISON_ALERT, STATE_STRINGS, type DeadReason, type PoisonReason } from './state.js'
import { BODY_HTML, flush, manualClock, stubRangeLayout, type ManualClock } from './test-support.js'
import {
  HANDSHAKE_TIMEOUT_MS,
  PARSE_DEBOUNCE_MS,
  WATCHDOG_MS,
  type WorkerMessage,
  type WorkerRequest,
} from './types.js'

const VALID = 'openapi: 3.0.3\ninfo:\n  title: t\n  version: "1"\npaths: {}\n'
const VALID_B = 'openapi: 3.0.3\ninfo:\n  title: b\n  version: "1"\npaths: {}\n'
const VALID_C = 'openapi: 3.0.3\ninfo:\n  title: c\n  version: "1"\npaths: {}\n'
const DUP = 'openapi: 3.0.3\ninfo:\n  title: t\n  title: u\n  version: "1"\npaths: {}\n'

beforeAll(stubRangeLayout)

// ── 假 Worker（以真 handleRequest 在 microtask 回應）──────────────────────────

/** `previewMaxUnits`：注入給 `handleRequest` 的預覽上限（T3.8 測試用小值；省略＝正式常數）。 */
function makeWorker(previewMaxUnits?: number): WorkerLike {
  const ls: Record<string, Array<(e: WorkerEventLike) => void>> = { message: [], error: [], messageerror: [] }
  let dead = false
  return {
    postMessage(req: WorkerRequest) {
      const res = handleRequest(req, previewMaxUnits) as WorkerMessage | null
      if (res !== null) queueMicrotask(() => !dead && ls.message!.forEach((l) => l({ data: res })))
    },
    terminate() {
      dead = true
    },
    addEventListener(type, l) {
      ls[type]!.push(l)
    },
  }
}

// ── 假 bridge ─────────────────────────────────────────────────────────────

interface FakeBridge {
  ctx: BridgeContext | null
  readonly effects: BridgeEffect[]
  /** 共用時序紀錄（效果與 storage 寫入交錯的順序）。 */
  readonly log: string[]
  starts: number
  /** start() 時要送出的事件（例如 `preview-unavailable`）。 */
  onStart: ((ctx: BridgeContext) => void) | null
}

function fakeBridge(log: string[]): { fb: FakeBridge; factory: PreviewBridgeFactory } {
  const fb: FakeBridge = { ctx: null, effects: [], log, starts: 0, onStart: null }
  const factory: PreviewBridgeFactory = (ctx) => {
    fb.ctx = ctx
    return {
      start() {
        fb.starts += 1
        fb.onStart?.(ctx)
      },
      handle(fx) {
        fb.effects.push(fx)
        log.push(fx.type === 'send-render' ? `send-render:${fx.seq}` : fx.type)
      },
      dispose() {},
    }
  }
  return { fb, factory }
}

// ── 記憶體 storage（記錄哨兵寫入時序）─────────────────────────────────────

function memoryStorage(log: string[], initial: Record<string, string> = {}): { map: Map<string, string>; area: StorageLike } {
  const map = new Map(Object.entries(initial))
  const area: StorageLike = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      if (k === RENDER_PENDING_KEY) log.push(`sentinel:${v}`)
      map.set(k, v)
    },
    removeItem: (k) => {
      if (k === RENDER_PENDING_KEY && map.has(k)) log.push('sentinel:removed')
      map.delete(k)
    },
  }
  return { map, area }
}

// ── harness ───────────────────────────────────────────────────────────────

const apps: App[] = []
const disposers: Array<() => void> = []

afterEach(() => {
  for (const a of apps.splice(0)) a.destroy()
  for (const d of disposers.splice(0)) d()
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-theme')
  try {
    localStorage.clear()
  } catch {
    // jsdom localStorage 不可用時略過
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

interface Harness {
  app: App
  fb: FakeBridge
  clock: ManualClock
  log: string[]
  opened: string[]
  active: { value: boolean }
  /** 注入的 `isPreviewFocused`（假 bridge 沒有 iframe；預設 true＝焦點在預覽）。 */
  focused: { value: boolean }
  el<T extends HTMLElement = HTMLElement>(id: string): T
  /** 一個 transaction 取代全文，等 debounce 與 Worker。 */
  edit(text: string): Promise<void>
  /** iframe-loaded＋bridge-ready（目前 iframe 實例握手完成）。 */
  connect(): void
  rendered(seq: number, extra?: { hasErrors?: boolean; blocked?: number }): void
  sends(): number[]
  dispatch: BridgeContext['dispatch']
}

async function setup(
  over: Partial<BootDeps> = {},
  opts: { storage?: StorageLike; onStart?: (ctx: BridgeContext) => void; log?: string[] } = {},
): Promise<Harness> {
  document.body.innerHTML = BODY_HTML
  const clock = manualClock()
  const log: string[] = opts.log ?? []
  const { fb, factory } = fakeBridge(log)
  fb.onStart = opts.onStart ?? null
  const opened: string[] = []
  const active = { value: true }
  const focused = { value: true }
  const app = boot({
    document,
    window,
    createWorker: makeWorker,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    initial: { text: VALID, basename: { base: 'openapi', yml: false } },
    bridge: factory,
    openWindow: (url) => opened.push(url),
    isUserActive: () => active.value,
    isPreviewFocused: () => focused.value,
    ...(opts.storage !== undefined ? { drafts: createDraftStore(opts.storage) } : {}),
    ...over,
  })
  apps.push(app)
  await flush()
  const ctx = (): BridgeContext => fb.ctx!
  const h: Harness = {
    app,
    fb,
    clock,
    log,
    opened,
    active,
    focused,
    el:<T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T,
    async edit(text) {
      const view = app.editor.view
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: 'input.paste' })
      await clock.advance(PARSE_DEBOUNCE_MS)
    },
    connect() {
      ctx().dispatch({ type: 'iframe-loaded', now: clock.now() })
      ctx().dispatch({ type: 'bridge-ready', now: clock.now() })
    },
    rendered(seq, extra = {}) {
      ctx().dispatch({
        type: 'rendered',
        seq,
        operationCount: 0,
        hasErrors: extra.hasErrors ?? false,
        blocked: extra.blocked ?? 0,
        now: clock.now(),
      })
    },
    sends: () => fb.effects.flatMap((fx) => (fx.type === 'send-render' ? [fx.seq] : [])),
    dispatch: (e) => ctx().dispatch(e),
  }
  return h
}

function alertText(): string {
  return (document.getElementById('alert')!.textContent ?? '').trim()
}

// ── state ↔ bridge ────────────────────────────────────────────────────────

describe('render 送出與過期徽章', () => {
  it('握手完成即送出最新可渲染 spec；rendering 中的新 seq 也送出；只有最新 seq 的 rendered 回到 idle', async () => {
    const h = await setup()
    expect(h.fb.starts).toBe(1)
    expect(h.sends()).toEqual([]) // creating：待送格保留
    h.connect()
    expect(h.sends()).toEqual([1])
    const first = h.fb.effects.find((fx) => fx.type === 'send-render')
    expect(first).toMatchObject({ type: 'send-render', seq: 1 })
    expect(JSON.parse((first as { specJson: string }).specJson)).toMatchObject({ openapi: '3.0.3' })

    await h.edit(VALID_B)
    expect(h.sends()).toEqual([1, 2])
    h.rendered(1)
    expect(h.app.getState().bridge).toBe('rendering')
    h.rendered(2)
    expect(h.app.getState().bridge).toBe('idle')
    expect(h.el('preview-badge').hidden).toBe(true)
  })

  it('成功的編輯不閃「預覽已過期」：結果到達、已送出、等 rendered 期間徽章維持隱藏', async () => {
    const h = await setup()
    h.connect()
    h.rendered(1)
    const badge = h.el('preview-badge')
    const seen: Array<HTMLElement['hidden']> = []
    const mo = new MutationObserver(() => seen.push(badge.hidden))
    mo.observe(badge, { attributes: true, attributeFilter: ['hidden'] })
    await h.edit(VALID_B)
    expect(h.sends()).toEqual([1, 2])
    expect(h.app.getState().bridge).toBe('rendering') // 字面判定式此刻為 stale
    expect(badge.hidden).toBe(true)
    h.rendered(2)
    await flush()
    mo.disconnect()
    expect(badge.hidden).toBe(true)
    expect(seen).not.toContain(false)
  })

  it('語法錯誤時保留舊畫面並顯示「預覽已過期」；修正並確認渲染後徽章消失', async () => {
    const h = await setup()
    h.connect()
    h.rendered(1)
    await h.edit(DUP)
    expect(h.sends()).toEqual([1]) // 錯誤內容不送
    expect(h.el('preview-badge').hidden).toBe(false)
    expect(h.el('preview-badge').textContent).toBe(STATE_STRINGS.staleBadge)
    await h.edit(VALID_B)
    expect(h.el('preview-badge').hidden).toBe(false) // 尚未確認
    h.rendered(3)
    expect(h.el('preview-badge').hidden).toBe(true)
  })

  it('T3.8：specJson 超過預覽上限 → 不送 render、bridge 留 idle；保留舊畫面＋過期徽章，說明列與播報給出大小與上限；下載鈕照常；改小後恢復', async () => {
    const LIMIT = 200
    const BIG = `${VALID}x-pad: ${'p'.repeat(300)}\n`
    const h = await setup({ createWorker: () => makeWorker(LIMIT) })
    h.connect()
    h.rendered(1)
    await h.edit(BIG)
    const latest = h.app.getState().latest?.outcome
    expect(latest).toMatchObject({ kind: 'ok', previewTooLarge: { maxUnits: LIMIT } })
    expect(latest).not.toHaveProperty('specJson')
    const units = (latest as { previewTooLarge: { units: number } }).previewTooLarge.units
    expect(units).toBeGreaterThan(LIMIT)
    const text = STATE_STRINGS.previewTooLarge(units, LIMIT)

    expect(h.sends()).toEqual([1])
    expect(h.app.getState().bridge).toBe('idle')
    expect(h.app.getState().watchdogBase).toBeNull()
    expect(h.app.getState().sentinelPending).toBe(false)
    expect(h.app.getState().poisonedSeq).toBeNull()
    expect(h.el('preview-badge').hidden).toBe(false)
    expect(h.el('preview-badge').textContent).toBe(STATE_STRINGS.staleBadge)
    expect(h.el('preview-notice').hidden).toBe(false)
    expect(h.el('preview-notice').textContent).toBe(text)
    expect(h.el('preview-overlay').hidden).toBe(true)
    expect((h.el('live-status').textContent ?? '').trim()).toBe(text)
    expect(h.el<HTMLButtonElement>('download-yaml').disabled).toBe(false)
    expect(h.el<HTMLButtonElement>('download-json').disabled).toBe(false)
    expect(h.el('error-count').textContent).toBe('0')

    await h.edit(VALID_B)
    expect(h.sends()).toEqual([1, 3])
    h.rendered(3)
    expect(h.el('preview-notice').hidden).toBe(true)
    expect(h.el('preview-badge').hidden).toBe(true)
    expect((h.el('live-status').textContent ?? '').trim()).toBe(STATE_STRINGS.previewUpdated)
  })

  it('T3.8：沒有上一次成功畫面時，覆蓋層顯示「規格太大，無法預覽」（說明列不重複）', async () => {
    const LIMIT = 50
    const h = await setup({ createWorker: () => makeWorker(LIMIT) })
    h.connect()
    expect(h.sends()).toEqual([])
    const latest = h.app.getState().latest?.outcome as { previewTooLarge: { units: number } }
    const text = STATE_STRINGS.previewTooLarge(latest.previewTooLarge.units, LIMIT)
    expect(h.el('preview-overlay').hidden).toBe(false)
    expect(h.el('preview-overlay').textContent).toBe(text)
    expect(h.el('preview-notice').hidden).toBe(true)
  })

  it('佔位文字：平時為「正在載入預覽…」（與 index.html 靜態原文一致）', async () => {
    const h = await setup()
    expect(h.el('preview-placeholder').textContent).toBe(APP_STRINGS.previewLoading)
    expect(h.el('preview-notice').hidden).toBe(true)
    expect(h.el('preview-reload-button').hidden).toBe(true)
    expect(h.el('preview-force-button').hidden).toBe(true)
    expect(h.el('preview-link-fallback').hidden).toBe(true)
  })
})

describe('dead 與「重新載入預覽」', () => {
  it('握手逾時 → dead：alert、說明列、重新載入鈕、佔位改為「預覽未執行」；按下 → rebuild，恢復後清掉 alert 與說明', async () => {
    const h = await setup()
    h.dispatch({ type: 'iframe-loaded', now: 0 })
    h.dispatch({ type: 'handshake-check', now: HANDSHAKE_TIMEOUT_MS + 1 })
    expect(h.app.getState().bridge).toBe('dead')
    expect(alertText()).toBe(STATE_STRINGS.handshakeTimeout)
    const notice = h.el('preview-notice')
    const reload = h.el<HTMLButtonElement>('preview-reload-button')
    expect(notice.hidden).toBe(false)
    expect(notice.textContent).toBe(STATE_STRINGS.handshakeTimeout)
    expect(reload.hidden).toBe(false)
    expect(reload.textContent).toBe(STATE_STRINGS.reloadPreview)
    expect(reload.getAttribute('aria-describedby')).toBe('preview-notice')
    expect(h.el('preview-force-button').hidden).toBe(true)
    expect(h.el('preview-placeholder').textContent).toBe(APP_STRINGS.previewStopped)
    // 說明列不是 live region（播報只經 #alert 一次）
    expect(notice.getAttribute('role')).toBeNull()
    expect(notice.getAttribute('aria-live')).toBeNull()

    reload.focus()
    reload.click()
    expect(h.fb.effects.at(-1)).toEqual({ type: 'rebuild-iframe' })
    expect(h.app.getState().bridge).toBe('creating')
    expect(reload.hidden).toBe(true)
    expect(document.activeElement).toBe(h.el('preview-section'))
    expect(h.el('preview-placeholder').textContent).toBe(APP_STRINGS.previewLoading)
    expect(alertText()).toBe(STATE_STRINGS.handshakeTimeout) // 尚未恢復：警示保留

    h.connect()
    expect(h.sends()).toEqual([1]) // rebuild 後重送 last-renderable
    expect(alertText()).toBe('')
    expect(h.el('alert').classList.contains('is-empty')).toBe(true)
    expect(notice.hidden).toBe(true)
  })

  it('vendor-error（iframe 回報 error{seq:0}）：顯示重新載入鈕', async () => {
    const h = await setup()
    h.connect()
    h.dispatch({ type: 'iframe-error', seq: 0, message: 'bundle', now: 0 })
    expect(h.el('preview-notice').textContent).toBe(STATE_STRINGS.vendorError)
    expect(h.el('preview-reload-button').hidden).toBe(false)
  })

  it('preview-unavailable（vendor 位址被拒）：說明不叫使用者重新載入，也不顯示重新載入鈕', async () => {
    const h = await setup({}, { onStart: (ctx) => ctx.dispatch({ type: 'preview-unavailable' }) })
    expect(h.app.getState().deadReason).toBe('unavailable')
    expect(alertText()).toBe(STATE_STRINGS.previewUnavailable)
    expect(h.el('preview-notice').textContent).toBe(STATE_STRINGS.previewUnavailable)
    expect(h.el('preview-notice').textContent).not.toContain(STATE_STRINGS.reloadPreview)
    expect(h.el('preview-reload-button').hidden).toBe(true)
    expect(h.el('preview-placeholder').textContent).toBe(APP_STRINGS.previewStopped)
    // 編輯仍可進行、不送 render
    await h.edit(VALID_B)
    expect(h.sends()).toEqual([])
    expect(h.el('preview-reload-button').hidden).toBe(true)
  })

  it('其他來源的 alert（worker-failed）不會被預覽恢復清掉', async () => {
    const h = await setup()
    h.dispatch({ type: 'parse-scheduled', seq: 2 })
    h.dispatch({ type: 'parse-result', seq: 2, outcome: { kind: 'worker-failed', reason: 'load' }, now: 0 })
    expect(alertText()).toBe(STATE_STRINGS.workerFailed)
    h.connect()
    expect(h.app.getState().bridge).toBe('rendering')
    expect(alertText()).toBe(STATE_STRINGS.workerFailed)
  })
})

/** 停止自動渲染後再次致死（自動 rebuild 額度用完）→ dead。 */
function dieTwice(h: Harness, die: () => void): void {
  h.connect()
  die()
  h.connect()
  h.el<HTMLButtonElement>('preview-force-button').click()
  die()
}

/** 各 dead 原因的致死方式（`Record`：新增原因而未補情境時型別檢查失敗）。 */
const DEAD_SCENARIOS: Record<DeadReason, (h: Harness) => void> = {
  navigated: (h) => dieTwice(h, () => h.dispatch({ type: 'iframe-navigated' })),
  watchdog: (h) => dieTwice(h, () => h.dispatch({ type: 'watchdog-check', now: 1_000_000 })),
  'handshake-timeout': (h) => {
    h.dispatch({ type: 'iframe-loaded', now: 0 })
    h.dispatch({ type: 'handshake-check', now: HANDSHAKE_TIMEOUT_MS + 1 })
  },
  'vendor-error': (h) => {
    h.connect()
    h.dispatch({ type: 'iframe-error', seq: 0, message: 'bundle', now: 0 })
  },
  unavailable: (h) => h.dispatch({ type: 'preview-unavailable' }),
}

const POISON_SCENARIOS: Record<PoisonReason, (h: Harness) => void> = {
  navigated: (h) => {
    h.connect()
    h.dispatch({ type: 'iframe-navigated' })
  },
  watchdog: (h) => {
    h.connect()
    h.dispatch({ type: 'watchdog-check', now: 1_000_000 })
  },
}

describe('每個預覽停止原因：警示、說明列同一份文字，恢復即清', () => {
  it.each(Object.keys(DEAD_SCENARIOS) as DeadReason[])('dead(%s)', async (reason) => {
    const h = await setup()
    DEAD_SCENARIOS[reason](h)
    expect(h.app.getState().deadReason).toBe(reason)
    expect(DEAD_ALERT[reason]).not.toBe('')
    expect(alertText()).toBe(DEAD_ALERT[reason])
    expect(h.el('preview-notice').textContent).toContain(DEAD_ALERT[reason])
    h.dispatch({ type: 'rebuild-requested' })
    expect(alertText()).toBe(DEAD_ALERT[reason]) // 尚未恢復
    h.connect()
    expect(alertText()).toBe('')
    expect(h.el('alert').classList.contains('is-empty')).toBe(true)
  })

  it.each(Object.keys(POISON_SCENARIOS) as PoisonReason[])('停止自動渲染（%s）', async (reason) => {
    const h = await setup()
    POISON_SCENARIOS[reason](h)
    expect(h.app.getState().poisonReason).toBe(reason)
    expect(POISON_ALERT[reason]).not.toBe('')
    expect(alertText()).toBe(POISON_ALERT[reason])
    h.connect()
    expect(alertText()).toBe(POISON_ALERT[reason]) // bridge 可用但仍停止自動渲染
    expect(h.el('preview-notice').textContent).toBe(POISON_ALERT[reason])
    await h.edit(VALID_B)
    expect(alertText()).toBe('')
    expect(h.el('alert').classList.contains('is-empty')).toBe(true)
  })

  it('清除依來源標記而非文字：任意文字帶預覽來源會清；同字串但沒有標記的不清', () => {
    document.body.innerHTML = BODY_HTML
    const announcer = createAnnouncer({
      live: document.getElementById('live-status')!,
      alert: document.getElementById('alert')!,
      status: document.getElementById('status-bar')!,
    })
    announcer.announce('任意 dead 文字', 'alert', 'preview-dead')
    announcer.clearParseAlert()
    expect(alertText()).toBe('任意 dead 文字')
    announcer.clearPreviewAlert('dead')
    expect(alertText()).toBe('')

    announcer.announce('任意 poison 文字', 'alert', 'preview-poison')
    announcer.clearPreviewAlert('dead')
    expect(alertText()).toBe('任意 poison 文字')
    announcer.clearPreviewAlert()
    expect(alertText()).toBe('')

    announcer.announce('任意解析文字', 'alert', 'parse')
    announcer.clearPreviewAlert()
    expect(alertText()).toBe('任意解析文字')
    announcer.clearParseAlert()
    expect(alertText()).toBe('')

    announcer.announce(STATE_STRINGS.deadManual, 'alert')
    announcer.clearPreviewAlert()
    announcer.clearParseAlert()
    expect(alertText()).toBe(STATE_STRINGS.deadManual)
  })
})

describe('poisoned 與「仍要渲染」', () => {
  it('rendering 中 iframe 被導航 → 自動 rebuild、不重送該 seq、說明＋「仍要渲染」；按下才重送；確認後收起', async () => {
    const h = await setup()
    h.connect()
    expect(h.sends()).toEqual([1])
    h.dispatch({ type: 'iframe-navigated' })
    expect(h.fb.effects.filter((fx) => fx.type === 'rebuild-iframe')).toHaveLength(1)
    expect(alertText()).toBe(STATE_STRINGS.poisonedNavigated)
    h.connect()
    expect(h.sends()).toEqual([1]) // poisoned：不自動重送
    const force = h.el<HTMLButtonElement>('preview-force-button')
    expect(force.hidden).toBe(false)
    expect(force.textContent).toBe(STATE_STRINGS.forceRender)
    expect(h.el('preview-notice').textContent).toBe(STATE_STRINGS.poisonedNavigated)
    expect(h.el('preview-reload-button').hidden).toBe(true)
    expect(alertText()).toBe(STATE_STRINGS.poisonedNavigated) // bridge 可用但仍停止自動渲染：保留

    force.focus()
    force.click()
    expect(h.sends()).toEqual([1, 1])
    h.rendered(1)
    expect(force.hidden).toBe(true)
    expect(document.activeElement).toBe(h.el('preview-section'))
    expect(h.el('preview-notice').hidden).toBe(true)
    expect(alertText()).toBe('')
  })

  it('watchdog 致死 → 停止回應的說明；之後使用者再編輯（新 seq）即恢復自動渲染、按鈕收起', async () => {
    const h = await setup()
    h.connect()
    h.dispatch({ type: 'watchdog-check', now: 1_000_000 })
    h.connect()
    expect(h.el('preview-notice').textContent).toBe(STATE_STRINGS.poisonedWatchdog)
    expect(h.el('preview-force-button').hidden).toBe(false)
    await h.edit(VALID_B)
    expect(h.sends()).toEqual([1, 2])
    expect(h.el('preview-force-button').hidden).toBe(true)
    expect(h.el('preview-notice').hidden).toBe(true)
  })

  it('同一 poisoned seq 再次致死（額度用完）→ dead：兩行說明、兩個按鈕都顯示', async () => {
    const h = await setup()
    h.connect()
    h.dispatch({ type: 'iframe-navigated' })
    h.connect()
    h.el<HTMLButtonElement>('preview-force-button').click()
    h.dispatch({ type: 'iframe-navigated' })
    expect(h.app.getState().bridge).toBe('dead')
    expect(h.el('preview-notice').textContent).toBe(`${STATE_STRINGS.deadManual} ${STATE_STRINGS.poisonedNavigated}`)
    expect(h.el('preview-reload-button').hidden).toBe(false)
    expect(h.el('preview-force-button').hidden).toBe(false)
    expect(alertText()).toBe(STATE_STRINGS.deadManual)

    // 重新載入：bridge 恢復可用但 poisoned seq 仍是最新 → 仍停止自動渲染；
    // dead 類警示（叫人按已隱藏的重新載入鈕）清掉，說明列只剩停止自動渲染。
    h.el<HTMLButtonElement>('preview-reload-button').click()
    h.connect()
    expect(h.app.getState().bridge).toBe('idle')
    expect(h.sends()).toEqual([1, 1]) // 不重送 poisoned seq
    expect(alertText()).toBe('')
    expect(h.el('preview-notice').textContent).toBe(STATE_STRINGS.poisonedNavigated)
    expect(h.el('preview-reload-button').hidden).toBe(true)
    expect(h.el('preview-force-button').hidden).toBe(false)
  })

  it('自動 rebuild 後恢復可用、仍停止自動渲染：「已停止自動渲染」警示保留', async () => {
    const h = await setup()
    h.connect()
    h.dispatch({ type: 'watchdog-check', now: 1_000_000 })
    h.connect()
    expect(h.app.getState().bridge).toBe('idle')
    expect(alertText()).toBe(STATE_STRINGS.poisonedWatchdog)
  })
})

describe('狀態列 preview 槽位（iframe error、hasErrors、blocked）', () => {
  it('最新 seq 的 error 顯示訊息；之後較新的 rendered 清掉；hasErrors／blocked 依最新畫面', async () => {
    const h = await setup()
    h.connect()
    h.dispatch({ type: 'iframe-error', seq: 1, message: 'Swagger 掛了', now: 0 })
    const status = (): string => h.el('status-bar').textContent ?? ''
    expect(status()).toContain(APP_STRINGS.previewError('Swagger 掛了'))
    await h.edit(VALID_B)
    h.rendered(2, { hasErrors: true, blocked: 3 })
    expect(status()).not.toContain('預覽錯誤')
    expect(status()).toContain(APP_STRINGS.previewHasErrors)
    expect(status()).toContain(APP_STRINGS.previewBlocked(3))
    await h.edit(VALID_C)
    h.rendered(3)
    expect(status()).not.toContain(APP_STRINGS.previewHasErrors)
    expect(status()).not.toContain(APP_STRINGS.previewBlocked(3))
  })

  it('error 之後的語法錯誤：有上一次成功畫面 → 過期徽章；狀態列的預覽錯誤留到較新的 rendered', async () => {
    const h = await setup()
    h.connect()
    h.rendered(1)
    await h.edit(VALID_B)
    h.dispatch({ type: 'iframe-error', seq: 2, message: 'boom', now: 0 })
    const badge = h.el('preview-badge')
    expect(badge.hidden).toBe(true)
    await h.edit(DUP)
    expect(badge.hidden).toBe(false)
    expect(badge.textContent).toBe(STATE_STRINGS.staleBadge)
    expect(h.el('preview-overlay').hidden).toBe(true)
    expect(h.el('status-bar').textContent).toContain(APP_STRINGS.previewError('boom'))
    await h.edit(VALID_C)
    h.rendered(4)
    expect(badge.hidden).toBe(true)
    expect(h.el('status-bar').textContent).not.toContain(APP_STRINGS.previewError('boom'))
  })

  it('error 之後的語法錯誤：沒有上一次成功畫面 → 覆蓋層說明', async () => {
    const h = await setup()
    h.connect()
    h.dispatch({ type: 'iframe-error', seq: 1, message: 'boom', now: 0 })
    expect(h.el('preview-overlay').hidden).toBe(true)
    await h.edit(DUP)
    expect(h.el('preview-overlay').hidden).toBe(false)
    expect(h.el('preview-overlay').textContent).toContain('語法錯誤')
    expect(h.el('preview-badge').hidden).toBe(true)
  })

  it('error 之後的可渲染編輯：等待 rendered 期間不閃過期徽章', async () => {
    const h = await setup()
    h.connect()
    h.rendered(1)
    await h.edit(VALID_B)
    h.dispatch({ type: 'iframe-error', seq: 2, message: 'boom', now: 0 })
    const badge = h.el('preview-badge')
    const seen: boolean[] = []
    const mo = new MutationObserver(() => seen.push(badge.hidden === true))
    mo.observe(badge, { attributes: true, attributeFilter: ['hidden'] })
    await h.edit(VALID_C)
    expect(h.sends()).toEqual([1, 2, 3])
    expect(badge.hidden).toBe(true)
    h.rendered(3)
    await flush()
    mo.disconnect()
    expect(badge.hidden).toBe(true)
    expect(seen).not.toContain(false)
  })
})

// ── 開機哨兵 ─────────────────────────────────────────────────────────────

describe('開機哨兵（只認最新 seq）', () => {
  it("送出 render 前寫 '1'；中間 seq 的 rendered 不清；最新 seq 的 rendered 才清", async () => {
    const log: string[] = []
    const { map, area } = memoryStorage(log, { [DRAFT_KEY]: JSON.stringify({ v: 1, name: 'a.yaml', text: VALID }) })
    // 同一份 log：storage 的哨兵寫入與 bridge 效果依實際發生順序交錯記錄
    const h = await setup({}, { storage: area, log })
    log.length = 0

    h.connect()
    expect(log).toEqual(['arm-handshake', 'disarm-handshake', 'sentinel:1', 'send-render:1', 'arm-watchdog'])
    expect(map.get(RENDER_PENDING_KEY)).toBe('1')
    await h.edit(VALID_B)
    await h.edit(VALID_C)
    expect(h.sends()).toEqual([1, 2, 3])
    // 每次送出都先寫哨兵
    const order = log.filter((x) => x.startsWith('sentinel:') || x.startsWith('send-render:'))
    expect(order).toEqual(['sentinel:1', 'send-render:1', 'sentinel:1', 'send-render:2', 'sentinel:1', 'send-render:3'])
    h.rendered(1)
    h.rendered(2)
    expect(map.get(RENDER_PENDING_KEY)).toBe('1')
    expect(log).not.toContain('sentinel:removed')
    h.rendered(3)
    expect(map.has(RENDER_PENDING_KEY)).toBe(false)
    expect(log.filter((x) => x === 'sentinel:removed')).toHaveLength(1)
  })

  it('最新 seq 的 error 也清除；中間 seq 的 error 不清', async () => {
    const log: string[] = []
    const { map, area } = memoryStorage(log, { [DRAFT_KEY]: JSON.stringify({ v: 1, name: 'a.yaml', text: VALID }) })
    const h = await setup({}, { storage: area })
    h.connect()
    await h.edit(VALID_B)
    h.dispatch({ type: 'iframe-error', seq: 1, message: 'old', now: 0 })
    expect(map.get(RENDER_PENDING_KEY)).toBe('1')
    h.dispatch({ type: 'iframe-error', seq: 2, message: 'new', now: 0 })
    expect(map.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('卡死致死（watchdog）不清哨兵：重開時仍會進手動預覽模式', async () => {
    const log: string[] = []
    const { map, area } = memoryStorage(log, { [DRAFT_KEY]: JSON.stringify({ v: 1, name: 'a.yaml', text: VALID }) })
    const h = await setup({}, { storage: area })
    h.connect()
    h.dispatch({ type: 'watchdog-check', now: 1_000_000 })
    expect(map.get(RENDER_PENDING_KEY)).toBe('1')
  })
})

// ── open-link ─────────────────────────────────────────────────────────────

describe('open-link（使用者啟動＋焦點在預覽＋節流＋通過門檻才更新後備列）', () => {
  it('有使用者啟動：開窗（正規化網址）並顯示後備列（真正的 noopener noreferrer 連結）', async () => {
    const h = await setup()
    expect(h.app.openLink('https://example.com/a b')).toBe('opened')
    expect(h.opened).toEqual(['https://example.com/a%20b'])
    const row = h.el('preview-link-fallback')
    const a = h.el<HTMLAnchorElement>('preview-link-fallback-link')
    expect(row.hidden).toBe(false)
    expect(row.textContent).toBe(`${APP_STRINGS.linkFallback}https://example.com/a%20b`)
    expect(a.getAttribute('href')).toBe('https://example.com/a%20b')
    expect(a.target).toBe('_blank')
    expect(a.rel).toBe('noopener noreferrer')
  })

  it(`節流：${OPEN_LINK_MIN_INTERVAL_MS} ms 內第二則不開窗，但後備列改指新網址；間隔過後再開`, async () => {
    const h = await setup()
    expect(h.app.openLink('https://a.example/')).toBe('opened')
    await h.clock.advance(OPEN_LINK_MIN_INTERVAL_MS - 1)
    expect(h.app.openLink('https://b.example/')).toBe('throttled')
    expect(h.opened).toEqual(['https://a.example/'])
    expect(h.el('preview-link-fallback-link').getAttribute('href')).toBe('https://b.example/')
    await h.clock.advance(1)
    expect(h.app.openLink('https://c.example/')).toBe('opened')
    expect(h.opened).toEqual(['https://a.example/', 'https://c.example/'])
  })

  it('沒有使用者啟動：不呼叫 window.open，也不更新後備列（N-5）；被拒的請求不佔節流額度', async () => {
    const h = await setup()
    h.active.value = false
    expect(h.app.openLink('mailto:a@b')).toBe('no-activation')
    expect(h.opened).toEqual([])
    expect(h.el('preview-link-fallback').hidden).toBe(true)
    expect(h.el('preview-link-fallback-link').hasAttribute('href')).toBe(false)
    h.active.value = true
    expect(h.app.openLink('https://x.example/')).toBe('opened')
    expect(h.el('preview-link-fallback-link').getAttribute('href')).toBe('https://x.example/')
    // 已顯示後備列之後，無啟動的請求也不改寫它
    h.active.value = false
    await h.clock.advance(OPEN_LINK_MIN_INTERVAL_MS)
    expect(h.app.openLink('https://evil.example/')).toBe('no-activation')
    expect(h.el('preview-link-fallback').hidden).toBe(false)
    expect(h.el('preview-link-fallback-link').getAttribute('href')).toBe('https://x.example/')
  })

  it('🟡-1 有啟動但焦點不在預覽 iframe：不開窗、不更新後備列（not-focused）、不佔節流額度', async () => {
    const h = await setup()
    h.focused.value = false
    expect(h.app.openLink('https://evil.example/')).toBe('not-focused')
    expect(h.opened).toEqual([])
    expect(h.el('preview-link-fallback').hidden).toBe(true)
    h.focused.value = true
    expect(h.app.openLink('https://ok.example/')).toBe('opened')
    expect(h.opened).toEqual(['https://ok.example/'])
    h.focused.value = false
    await h.clock.advance(OPEN_LINK_MIN_INTERVAL_MS)
    expect(h.app.openLink('https://evil.example/')).toBe('not-focused')
    expect(h.el('preview-link-fallback-link').getAttribute('href')).toBe('https://ok.example/')
  })

  it('🟡-1 BootDeps 沒有接 isPreviewFocused：fail-closed，一律 not-focused', async () => {
    const h = await setup({ isPreviewFocused: undefined })
    expect(h.app.openLink('https://x.example/')).toBe('not-focused')
    expect(h.opened).toEqual([])
    expect(h.el('preview-link-fallback').hidden).toBe(true)
  })

  it('N-5 正規化後的 href 長度再套 URL_MAX：原文合格但正規化後超過即什麼都不做；剛好 URL_MAX 放行', async () => {
    const h = await setup()
    const prefix = 'https://x.example/'
    // 每個「空白＋a」原文 2 字元、正規化為「%20a」4 字元
    const pairs = ' a'.repeat(2000)
    const fill = URL_MAX - prefix.length - 4 * 2000
    const exact = `${prefix}${pairs}${'a'.repeat(fill)}`
    const over = `${exact}a`
    expect(exact.length).toBeLessThanOrEqual(URL_MAX)
    expect(over.length).toBeLessThanOrEqual(URL_MAX)
    expect(validateExternalUrl(exact)!.length).toBe(URL_MAX)
    expect(validateExternalUrl(over)!.length).toBe(URL_MAX + 1)

    expect(h.app.openLink(over)).toBeNull()
    const huge = `${prefix}${' a'.repeat(3000)}`
    expect(huge.length).toBeLessThanOrEqual(URL_MAX)
    expect(validateExternalUrl(huge)!.length).toBeGreaterThan(URL_MAX)
    expect(h.app.openLink(huge)).toBeNull()
    expect(h.opened).toEqual([])
    expect(h.el('preview-link-fallback').hidden).toBe(true)

    expect(h.app.openLink(exact)).toBe('opened')
    expect(h.opened).toEqual([validateExternalUrl(exact)])
    expect(h.el('preview-link-fallback-link').getAttribute('href')).toBe(validateExternalUrl(exact))
  })

  it('不合格的網址（片段、javascript:、帶帳密）：什麼都不做', async () => {
    const h = await setup()
    for (const bad of ['#/pets', 'javascript:alert(1)', 'https://u:p@example.com/', 'https://good.example@evil.example/']) {
      expect(h.app.openLink(bad)).toBeNull()
    }
    expect(h.opened).toEqual([])
    expect(h.el('preview-link-fallback').hidden).toBe(true)
  })

  it('預設實作：讀 navigator.userActivation（不存在即不開），開窗用 window.open(url, _blank, noopener,noreferrer)', async () => {
    const h = await setup({ openWindow: undefined, isUserActive: undefined })
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    // jsdom 沒有 userActivation：fail-closed
    expect('userActivation' in navigator).toBe(false)
    expect(h.app.openLink('https://x.example/')).toBe('no-activation')
    expect(open).not.toHaveBeenCalled()
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: true } })
    try {
      expect(h.app.openLink('https://y.example/')).toBe('opened')
      expect(open).toHaveBeenCalledWith('https://y.example/', '_blank', OPEN_LINK_FEATURES)
      expect(OPEN_LINK_FEATURES).toBe('noopener,noreferrer')
    } finally {
      delete (navigator as unknown as Record<string, unknown>).userActivation
    }
  })
})

// ── 站台主題 ─────────────────────────────────────────────────────────────

/** 以 `impl` 取代 `window.matchMedia`（jsdom 沒有），afterEach 還原。 */
function setMatchMedia(impl: (q: string) => unknown): void {
  const w = window as unknown as Record<string, unknown>
  const had = Object.prototype.hasOwnProperty.call(w, 'matchMedia')
  const prev = w.matchMedia
  w.matchMedia = impl
  disposers.push(() => {
    if (had) w.matchMedia = prev
    else delete w.matchMedia
  })
}

/** 可觸發 change 的假 MQL（所有 matchMedia 呼叫共用同一組 listener）。 */
function fakeMatchMedia(initial: boolean): { matches: boolean; fire(): void } {
  const ls = new Set<() => void>()
  const state = {
    matches: initial,
    fire() {
      for (const l of [...ls]) l()
    },
  }
  setMatchMedia((q: string) => ({
    media: q,
    get matches() {
      return state.matches
    },
    addEventListener: (_t: string, l: () => void) => ls.add(l),
    removeEventListener: (_t: string, l: () => void) => ls.delete(l),
  }))
  return state
}

function themeSetup(): { calls: ThemeMode[]; toggle: HTMLButtonElement; dispose(): void } {
  document.body.innerHTML = BODY_HTML
  const toggle = document.querySelector<HTMLButtonElement>('.theme-toggle')!
  // 與 main.ts 相同的順序：theme.ts 的 wiring 先，wireSiteTheme 後。
  initThemeToggle(toggle)
  initThemeSync(toggle)
  const calls: ThemeMode[] = []
  const dispose = wireSiteTheme({ window, document, toggle, setTheme: (m) => calls.push(m) })
  disposers.push(dispose)
  return { calls, toggle, dispose }
}

describe('站台主題 → setTheme（R10）', () => {
  it('切換鈕：在 theme.ts 套用 data-theme 之後讀到新值', () => {
    fakeMatchMedia(false)
    const t = themeSetup()
    t.toggle.click()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(t.calls).toEqual(['dark'])
    t.toggle.click()
    expect(t.calls).toEqual(['dark', 'light'])
  })

  it('storage 事件：只理主題 key 與 clear()（key null）；讀 theme.ts 套用後的值', () => {
    fakeMatchMedia(true)
    const t = themeSetup()
    localStorage.setItem(THEME_STORAGE_KEY, 'light')
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'light' }))
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(t.calls).toEqual(['light'])
    window.dispatchEvent(new StorageEvent('storage', { key: 'other-key', newValue: 'x' }))
    expect(t.calls).toEqual(['light'])
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    // 回到跟隨系統（data-theme 移除）→ 讀 prefers-color-scheme（假 MQL 為 dark）
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
    expect(t.calls).toEqual(['light', 'dark'])
  })

  it('prefers-color-scheme 變更：跟隨系統時改送新值；dispose 後不再送', () => {
    const mm = fakeMatchMedia(false)
    const t = themeSetup()
    mm.matches = true
    mm.fire()
    expect(t.calls.at(-1)).toBe('dark')
    const n = t.calls.length
    t.dispose()
    mm.matches = false
    mm.fire()
    t.toggle.click()
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY }))
    expect(t.calls).toHaveLength(n)
  })

  it('matchMedia 不可用：不擲錯，切換鈕仍接上', () => {
    setMatchMedia(() => {
      throw new Error('no matchMedia')
    })
    const t = themeSetup()
    t.toggle.click()
    expect(t.calls).toHaveLength(1)
  })
})

// ── 真 bridge 組合（同 main.ts）──────────────────────────────────────────

class FakePort implements BridgePort {
  onmessage: ((ev: MessageEvent) => void) | null = null
  closed = false
  readonly sent: ParentPortMessage[] = []
  postMessage(m: ParentPortMessage): void {
    if (!this.closed) this.sent.push(m)
  }
  close(): void {
    this.closed = true
  }
  deliver(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent)
  }
}

describe('真 bridge 組合（main.ts 同構）', () => {
  it('init 帶目前主題；切換鈕 → port 收到 theme；焦點在 iframe 時 iframe 的 open-link → 驗證後開窗並更新後備列', async () => {
    fakeMatchMedia(false)
    document.body.innerHTML = BODY_HTML
    const toggle = document.querySelector<HTMLButtonElement>('.theme-toggle')!
    initThemeToggle(toggle)
    initThemeSync(toggle)
    const ports: FakePort[] = []
    const opened: string[] = []
    let app: App | null = null
    const preview = createPreviewBridge({
      pageHref: () => 'https://example.test/site/tools/openapi-editor/',
      createChannel: () => {
        const port1 = new FakePort()
        ports.push(port1)
        return { port1, port2: {} as Transferable }
      },
      getRandomValues: (b) => b.fill(0),
      onOpenLink: (href) => {
        app?.openLink(href)
      },
    })
    const clock = manualClock()
    app = boot({
      document,
      window,
      createWorker: makeWorker,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      initial: { text: VALID, basename: { base: 'openapi', yml: false } },
      bridge: preview.factory,
      openWindow: (url) => opened.push(url),
      isUserActive: () => true,
      isPreviewFocused: () => preview.isPreviewFocused(),
    })
    apps.push(app)
    disposers.push(wireSiteTheme({ window, document, toggle, setTheme: (m) => preview.setTheme(m) }))

    const iframe = document.querySelector('#preview-frame-mount > iframe') as HTMLIFrameElement
    expect(iframe).not.toBeNull()
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')
    const post = vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {})
    for (let i = 0; i < 20 && ports.length === 0; i++) await flush()
    expect(ports).toHaveLength(1)
    expect(post.mock.calls[0]![0]).toMatchObject({ type: 'init', theme: 'light' })
    const port = ports[0]!
    port.deliver({ type: 'ready', nonce: 'A'.repeat(32) })
    await flush()
    expect(app.getState().bridge).toBe('rendering')
    expect(port.sent.filter((m) => m.type === 'render').map((m) => (m as { seq: number }).seq)).toEqual([1])

    toggle.click()
    expect(port.sent.at(-1)).toEqual({ type: 'theme', mode: 'dark' })

    iframe.focus()
    expect(document.activeElement).toBe(iframe) // 前提：jsdom 的 iframe 可聚焦
    expect(preview.isPreviewFocused()).toBe(true)
    port.deliver({ type: 'open-link', url: 'https://docs.example/a?b=1' })
    port.deliver({ type: 'open-link', url: '#/tag' })
    expect(opened).toEqual(['https://docs.example/a?b=1'])
    expect(document.getElementById('preview-link-fallback-link')!.getAttribute('href')).toBe('https://docs.example/a?b=1')
  })

  it('🟡-1 主頁按鍵帶來的啟動（焦點在編輯器）：iframe 偽造的 open-link 不開窗、後備列不變；焦點回到 iframe 才開', async () => {
    document.body.innerHTML = BODY_HTML
    const ports: FakePort[] = []
    const opened: string[] = []
    let activation = false
    let app: App | null = null
    const preview = createPreviewBridge({
      pageHref: () => 'https://example.test/site/tools/openapi-editor/',
      createChannel: () => {
        const port1 = new FakePort()
        ports.push(port1)
        return { port1, port2: {} as Transferable }
      },
      getRandomValues: (b) => b.fill(0),
      onOpenLink: (href) => {
        app?.openLink(href)
      },
    })
    const clock = manualClock()
    app = boot({
      document,
      window,
      createWorker: makeWorker,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      initial: { text: VALID, basename: { base: 'openapi', yml: false } },
      bridge: preview.factory,
      openWindow: (url) => opened.push(url),
      // 主頁 keydown 會設 navigator.userActivation（不分來源）：以主頁按鍵 listener 模擬
      isUserActive: () => activation,
      isPreviewFocused: () => preview.isPreviewFocused(),
    })
    apps.push(app)
    const iframe = document.querySelector('#preview-frame-mount > iframe') as HTMLIFrameElement
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {})
    for (let i = 0; i < 20 && ports.length === 0; i++) await flush()
    const port = ports[0]!
    port.deliver({ type: 'ready', nonce: 'A'.repeat(32) })
    await flush()

    const editor = app.editor.view.contentDOM
    editor.addEventListener('keydown', () => {
      activation = true
    })
    editor.focus()
    expect(document.activeElement).toBe(editor)
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(activation).toBe(true)
    expect(preview.isPreviewFocused()).toBe(false)

    for (let i = 0; i < 3; i++) {
      port.deliver({ type: 'open-link', url: `https://evil.example/${i}` })
      await clock.advance(OPEN_LINK_MIN_INTERVAL_MS)
    }
    expect(opened).toEqual([])
    expect(document.getElementById('preview-link-fallback')!.hidden).toBe(true)
    expect(document.getElementById('preview-link-fallback-link')!.hasAttribute('href')).toBe(false)

    // 對照：同樣的啟動，焦點在預覽 iframe 時才開
    iframe.focus()
    expect(document.activeElement).toBe(iframe)
    port.deliver({ type: 'open-link', url: 'https://docs.example/ok' })
    expect(opened).toEqual(['https://docs.example/ok'])
    expect(document.getElementById('preview-link-fallback-link')!.getAttribute('href')).toBe('https://docs.example/ok')
  })

  it('isPreviewFocused：只認目前 iframe；焦點在別處、iframe 被拆除或 bridge 已 dispose 都是 false', async () => {
    document.body.innerHTML = BODY_HTML
    const ports: FakePort[] = []
    const preview = createPreviewBridge({
      pageHref: () => 'https://example.test/site/tools/openapi-editor/',
      createChannel: () => {
        const port1 = new FakePort()
        ports.push(port1)
        return { port1, port2: {} as Transferable }
      },
      getRandomValues: (b) => b.fill(0),
    })
    expect(preview.isPreviewFocused()).toBe(false) // bridge 尚未建立
    const clock = manualClock()
    const app = boot({
      document,
      window,
      createWorker: makeWorker,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      initial: { text: VALID, basename: { base: 'openapi', yml: false } },
      bridge: preview.factory,
    })
    apps.push(app)
    const first = document.querySelector('#preview-frame-mount > iframe') as HTMLIFrameElement
    vi.spyOn(first.contentWindow!, 'postMessage').mockImplementation(() => {})
    for (let i = 0; i < 20 && ports.length === 0; i++) await flush()
    expect(preview.isPreviewFocused()).toBe(false) // 焦點在 body
    first.focus()
    expect(preview.isPreviewFocused()).toBe(true)
    // 另一個（非 bridge 建立的）iframe 取得焦點 → false
    const other = document.createElement('iframe')
    document.body.append(other)
    other.focus()
    expect(document.activeElement).toBe(other)
    expect(preview.isPreviewFocused()).toBe(false)
    other.remove()

    // 使用者「重新載入預覽」→ 舊 iframe 拆除、新 iframe 建立
    first.focus()
    expect(preview.isPreviewFocused()).toBe(true)
    app.dispatch({ type: 'rebuild-requested' })
    const second = document.querySelector('#preview-frame-mount > iframe') as HTMLIFrameElement
    expect(second).not.toBe(first)
    expect(first.isConnected).toBe(false)
    expect(preview.isPreviewFocused()).toBe(false)
    second.focus()
    expect(preview.isPreviewFocused()).toBe(true)

    app.destroy()
    expect(preview.isPreviewFocused()).toBe(false)
  })

  it('預設時鐘為單調時鐘：系統時間倒退一小時，握手逾時與 watchdog 仍準時判死', async () => {
    document.body.innerHTML = BODY_HTML
    const clock = manualClock()
    let wallOffset = 1_800_000_000_000
    vi.spyOn(performance, 'now').mockImplementation(() => clock.now() + 0.4)
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now() + wallOffset)
    const ports: FakePort[] = []
    const preview = createPreviewBridge({
      pageHref: () => 'https://example.test/site/tools/openapi-editor/',
      createChannel: () => {
        const port1 = new FakePort()
        ports.push(port1)
        return { port1, port2: {} as Transferable }
      },
      getRandomValues: (b) => b.fill(0),
    })
    // 不注入 `now`：驗預設時鐘
    const app = boot({
      document,
      window,
      createWorker: makeWorker,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      initial: { text: VALID, basename: { base: 'openapi', yml: false } },
      bridge: preview.factory,
    })
    apps.push(app)
    /** 等第 n 個 iframe 載入完成（握手已送出）。 */
    const loaded = async (n: number): Promise<void> => {
      for (let i = 0; i < 20 && ports.length < n; i++) await flush()
      expect(ports).toHaveLength(n)
      expect(app.getState().bridge).toBe('handshaking')
    }

    await loaded(1)
    wallOffset -= 3_600_000
    await clock.advance(HANDSHAKE_TIMEOUT_MS)
    expect(app.getState().bridge).toBe('handshaking')
    await clock.advance(1)
    expect(app.getState().deadReason).toBe('handshake-timeout')

    app.dispatch({ type: 'rebuild-requested' })
    await loaded(2)
    ports[1]!.deliver({ type: 'ready', nonce: 'A'.repeat(32) })
    expect(app.getState().bridge).toBe('rendering')
    wallOffset -= 3_600_000
    await clock.advance(WATCHDOG_MS)
    expect(app.getState().bridge).toBe('rendering')
    await clock.advance(1)
    expect(app.getState().poisonReason).toBe('watchdog')
  })

  it('vendor 位址被拒的網址（[::1]）：不建 iframe，dead(unavailable)、沒有重新載入鈕', async () => {
    document.body.innerHTML = BODY_HTML
    const preview = createPreviewBridge({ pageHref: () => 'http://[::1]:5173/tools/openapi-editor/' })
    const clock = manualClock()
    const app = boot({
      document,
      window,
      createWorker: makeWorker,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
      initial: { text: VALID, basename: { base: 'openapi', yml: false } },
      bridge: preview.factory,
    })
    apps.push(app)
    await flush()
    expect(document.querySelector('#preview-frame-mount > iframe')).toBeNull()
    expect(app.getState().deadReason).toBe('unavailable')
    expect(document.getElementById('preview-reload-button')!.hidden).toBe(true)
    expect(document.getElementById('preview-notice')!.textContent).toBe(STATE_STRINGS.previewUnavailable)
  })
})
