// @vitest-environment jsdom
/**
 * (internal design doc) T2.6（PLAN r4 R6〈草稿（R6）〉；TASKS T2.6；storage.ts 檔頭契約）：
 * 草稿接線。直接呼叫 `boot`（`drafts: createDraftStore(...)`），以記憶體 storage 模擬
 * localStorage；兩個分頁＝兩個 `boot` 共用同一份 storage、各自的 document 與 window
 * （EventTarget），寫入時對「其他分頁」以 microtask 派送合成的 `storage` 事件（同瀏覽器語意：
 * 寫入者自己不收）。計時器為注入的手動時鐘。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { boot, type App, type BootDeps, type PreviewBridgeFactory } from './app.js'
import { DRAFT_DEBOUNCE_MS, DRAFT_SLOT, DRAFT_STRINGS, wireDrafts } from './drafts.js'
import type { WorkerEventLike, WorkerLike } from './parse-client.js'
import { handleRequest } from './parse.worker.js'
import { SAMPLE_SPEC } from './sample.js'
import { STATE_STRINGS } from './state.js'
import {
  AUTOSAVE_KEY,
  DRAFT_KEY,
  DRAFT_MAX_UNITS,
  RENDER_PENDING_KEY,
  createDraftStore,
  type StorageLike,
} from './storage.js'
import { BODY_HTML, flush, manualClock, stubRangeLayout, type ManualClock } from './test-support.js'
import { PARSE_DEBOUNCE_MS, type WorkerMessage, type WorkerRequest } from './types.js'

const VALID = 'openapi: 3.0.3\ninfo:\n  title: t\n  version: "1"\npaths: {}\n'

function envelope(name: string, text: string): string {
  return JSON.stringify({ v: 1, name, text })
}

// ── 共用 storage（兩個分頁）──────────────────────────────────────────────

interface Shared {
  map: Map<string, string>
  /** setItem 值長度超過即擲 QuotaExceededError。 */
  quota: number
  /** false：不派送 storage 事件（模擬另一分頁還沒收到）。 */
  deliver: boolean
  tab(win: EventTarget): StorageLike
}

function sharedStorage(initial: Record<string, string> = {}): Shared {
  const tabs: Array<{ win: EventTarget; area: StorageLike }> = []
  const shared: Shared = {
    map: new Map(Object.entries(initial)),
    quota: Number.POSITIVE_INFINITY,
    deliver: true,
    tab(win) {
      const area: StorageLike = {
        getItem: (k) => shared.map.get(k) ?? null,
        setItem: (k, v) => {
          if (v.length > shared.quota) throw new DOMException('quota', 'QuotaExceededError')
          const old = shared.map.get(k) ?? null
          shared.map.set(k, v)
          notify(area, k, old, v)
        },
        removeItem: (k) => {
          if (!shared.map.has(k)) return
          const old = shared.map.get(k)!
          shared.map.delete(k)
          notify(area, k, old, null)
        },
      }
      tabs.push({ win, area })
      return area
    },
  }
  function notify(src: StorageLike, key: string, oldValue: string | null, newValue: string | null): void {
    if (!shared.deliver) return
    for (const t of tabs) {
      if (t.area === src) continue
      queueMicrotask(() =>
        t.win.dispatchEvent(Object.assign(new Event('storage'), { key, oldValue, newValue, storageArea: t.area })),
      )
    }
  }
  return shared
}

// ── Worker：預設不回應（草稿測試不需要解析結果）；`respond: true` 以真 handleRequest 回應 ──

function makeWorker(respond: boolean): WorkerLike {
  const ls: Record<string, Array<(e: WorkerEventLike) => void>> = { message: [], error: [], messageerror: [] }
  let dead = false
  return {
    postMessage(req: WorkerRequest) {
      if (!respond) return
      const res = handleRequest(req) as WorkerMessage | null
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

// ── 分頁 ────────────────────────────────────────────────────────────────

// jsdom 沒有版面：CM6 measure（rAF）呼叫 Range#getClientRects（見 test-support.ts）。
beforeAll(stubRangeLayout)

const apps: App[] = []

afterEach(() => {
  for (const a of apps.splice(0)) a.destroy()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

interface Tab {
  app: App
  doc: Document
  win: EventTarget
  el<T extends HTMLElement = HTMLElement>(id: string): T
  /** 以一個 transaction 取代全文（打字／貼上）。 */
  type(text: string): void
}

type Clock = ManualClock

function openTab(
  shared: Shared | null,
  clock: Clock,
  opts: { second?: boolean; respond?: boolean; over?: Partial<BootDeps> } = {},
): Tab {
  let doc: Document = document
  if (opts.second === true) {
    doc = document.implementation.createHTMLDocument('tab-b')
  }
  doc.body.innerHTML = BODY_HTML
  const win = new EventTarget()
  const store = createDraftStore(shared === null ? null : shared.tab(win))
  const app = boot({
    document: doc,
    window: win as unknown as Window,
    createWorker: () => makeWorker(opts.respond === true),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    drafts: store,
    ...opts.over,
  })
  apps.push(app)
  const el = <T extends HTMLElement = HTMLElement>(id: string): T => doc.getElementById(id) as T
  return {
    app,
    doc,
    win,
    el,
    type(text: string) {
      const view = app.editor.view
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: 'input.paste' })
    },
  }
}

function storedDraft(shared: Shared): { v: number; name: string; text: string } | null {
  const raw = shared.map.get(DRAFT_KEY)
  return raw === undefined ? null : (JSON.parse(raw) as { v: number; name: string; text: string })
}

function statusText(tab: Tab): string {
  return tab.el('status-bar').textContent ?? ''
}

// ── 測試 ────────────────────────────────────────────────────────────────

describe('開頁還原', () => {
  it('草稿存在 → 還原文字與 basename（經閘口：CRLF 正規化）；沒有播報', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('pets.yml', 'openapi: 3.0.3\r\npaths: {}\r\n') })
    const tab = openTab(shared, clock)
    await flush()
    expect(tab.app.editor.getText()).toBe('openapi: 3.0.3\npaths: {}\n')
    expect(tab.app.editor.getBasename()).toEqual({ base: 'pets', yml: true })
    expect(tab.app.getState().manualMode).toBe(false)
    expect(tab.el('live-status').textContent).toBe('')
    expect(statusText(tab)).toBe('')
    // 只開頁、沒有編輯：不寫回
    await clock.advance(DRAFT_DEBOUNCE_MS * 2)
    expect(shared.map.get(DRAFT_KEY)).toBe(envelope('pets.yml', 'openapi: 3.0.3\r\npaths: {}\r\n'))
  })

  it('沒有草稿 → 範例；autosave 勾選框依 key 謂詞（缺失＝開）', () => {
    const tab = openTab(sharedStorage(), manualClock())
    expect(tab.app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(tab.el<HTMLInputElement>('autosave-toggle').checked).toBe(true)
  })

  it("autosave key 為 '0' → 勾選框覆寫靜態 checked 為未勾", () => {
    const tab = openTab(sharedStorage({ [AUTOSAVE_KEY]: '0' }), manualClock())
    expect(tab.el<HTMLInputElement>('autosave-toggle').checked).toBe(false)
  })

  it("F4／R6：autosave key 為 '0' 且草稿仍在（跨分頁競態）→ 不還原、草稿被刪、載入範例、勾選框未勾、無狀態列說明", async () => {
    const shared = sharedStorage({
      [AUTOSAVE_KEY]: '0',
      [DRAFT_KEY]: envelope('secret.yaml', VALID),
      [RENDER_PENDING_KEY]: '1',
    })
    const tab = openTab(shared, manualClock())
    await flush()
    expect(tab.app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(tab.app.editor.getBasename()).toEqual({ base: 'openapi', yml: false })
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.get(AUTOSAVE_KEY)).toBe('0')
    expect(tab.app.getState().manualMode).toBe(false)
    expect(tab.el<HTMLInputElement>('autosave-toggle').checked).toBe(false)
    expect(statusText(tab)).toBe('')
  })

  it("F4：autosave '0'＋壞信封 → 一樣刪除、不顯示「無法還原」", () => {
    const shared = sharedStorage({ [AUTOSAVE_KEY]: '0', [DRAFT_KEY]: '{nope' })
    const tab = openTab(shared, manualClock())
    expect(tab.app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(statusText(tab)).not.toContain(DRAFT_STRINGS.restoreFailed)
  })

  it.each([
    ['版本不符', JSON.stringify({ v: 2, name: 'a.yaml', text: 'x: 1\n' })],
    ['多餘的鍵', JSON.stringify({ v: 1, name: 'a.yaml', text: 'x: 1\n', extra: true })],
    ['不是 JSON', '{nope'],
    ['超過草稿上限', envelope('a.yaml', 'a'.repeat(DRAFT_MAX_UNITS + 1))],
  ])('竄改／無效的信封（%s）→ 忽略、改載範例，狀態列說明（不播報）', async (_label, raw) => {
    const tab = openTab(sharedStorage({ [DRAFT_KEY]: raw }), manualClock())
    await flush()
    expect(tab.app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(statusText(tab)).toContain(DRAFT_STRINGS.restoreFailed)
    expect(tab.el('live-status').textContent).toBe('')
  })

  it('storage 不可用（null）→ 範例、勾選框開；寫入失敗顯示「草稿未儲存」', async () => {
    const clock = manualClock()
    const tab = openTab(null, clock)
    expect(tab.app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(tab.el<HTMLInputElement>('autosave-toggle').checked).toBe(true)
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(statusText(tab)).toContain('草稿未儲存')
  })
})

describe('開機哨兵與手動預覽模式', () => {
  it("草稿＋哨兵 '1' → 手動預覽模式：顯示「預覽」鈕與提示；打字不退出；只有按鈕退出", async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID), [RENDER_PENDING_KEY]: '1' })
    const tab = openTab(shared, clock, { respond: true })
    await flush()
    const btn = tab.el<HTMLButtonElement>('preview-manual-button')
    expect(tab.app.getState().manualMode).toBe(true)
    expect(btn.hidden).toBe(false)
    expect(tab.el('preview-badge').hidden).toBe(false)
    expect(tab.el('preview-badge').textContent).toBe(STATE_STRINGS.manualHint)
    expect(btn.getAttribute('aria-describedby')).toBe('preview-badge')

    tab.type(`${VALID}# edit\n`)
    await clock.advance(PARSE_DEBOUNCE_MS)
    expect(tab.app.getState().latest?.outcome.kind).toBe('ok')
    expect(tab.app.getState().manualMode).toBe(true)
    expect(btn.hidden).toBe(false)

    btn.focus()
    btn.click()
    expect(tab.app.getState().manualMode).toBe(false)
    expect(btn.hidden).toBe(true)
    expect(tab.el('preview-badge').hidden).toBe(true)
    expect(tab.doc.activeElement).toBe(tab.el('preview-section'))
  })

  it("沒有草稿時哨兵 '1' 不使用（範例、非手動模式）", () => {
    const tab = openTab(sharedStorage({ [RENDER_PENDING_KEY]: '1' }), manualClock())
    expect(tab.app.getState().manualMode).toBe(false)
    expect(tab.el('preview-manual-button').hidden).toBe(true)
  })

  it('M2（no-op bridge）從不寫哨兵：還原、編輯、解析完成後 render-pending key 都不存在', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const tab = openTab(shared, clock, { respond: true })
    tab.type(`${VALID}# x\n`)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(tab.app.getState().latest?.outcome.kind).toBe('ok')
    expect(tab.app.getState().bridge).toBe('creating')
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('哨兵效果接到 storage：bridge 送出 render 前寫 \'1\'（草稿存在且 autosave 開），rendered 後清除', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const seen: Array<string | null> = []
    const bridge: PreviewBridgeFactory = (ctx) => ({
      start() {
        queueMicrotask(() => {
          ctx.dispatch({ type: 'iframe-loaded', now: ctx.now() })
          ctx.dispatch({ type: 'bridge-ready', now: ctx.now() })
        })
      },
      handle(fx) {
        if (fx.type !== 'send-render') return
        seen.push(shared.map.get(RENDER_PENDING_KEY) ?? null)
        queueMicrotask(() =>
          ctx.dispatch({ type: 'rendered', seq: fx.seq, operationCount: 0, hasErrors: false, blocked: 0, now: ctx.now() }),
        )
      },
      dispose() {},
    })
    openTab(shared, clock, { respond: true, over: { bridge } })
    await flush()
    expect(seen).toEqual(['1'])
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
  })
})

/** 完成握手、收下 render 但永不回 rendered 的 bridge（模擬卡住的預覽）。 */
function stuckBridge(sent: number[]): PreviewBridgeFactory {
  return (ctx) => ({
    start() {
      queueMicrotask(() => {
        ctx.dispatch({ type: 'iframe-loaded', now: ctx.now() })
        ctx.dispatch({ type: 'bridge-ready', now: ctx.now() })
      })
    },
    handle(fx) {
      if (fx.type === 'send-render') sent.push(fx.seq)
    },
    dispose() {},
  })
}

/** 每次 render 都在 microtask 內回 rendered 的 bridge。 */
function answeringBridge(): PreviewBridgeFactory {
  return (ctx) => ({
    start() {
      queueMicrotask(() => {
        ctx.dispatch({ type: 'iframe-loaded', now: ctx.now() })
        ctx.dispatch({ type: 'bridge-ready', now: ctx.now() })
      })
    },
    handle(fx) {
      if (fx.type !== 'send-render') return
      queueMicrotask(() =>
        ctx.dispatch({ type: 'rendered', seq: fx.seq, operationCount: 0, hasErrors: false, blocked: 0, now: ctx.now() }),
      )
    },
    dispose() {},
  })
}

describe('F5：開機哨兵首份草稿補寫', () => {
  it('首訪：t=300 render 送出（尚無草稿、哨兵不寫）→ t=1000 草稿寫入成功即補寫 \'1\' → 同一 storage 重開為手動預覽模式', async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const sent: number[] = []
    const tab = openTab(shared, clock, { respond: true, over: { bridge: stuckBridge(sent) } })
    await flush()
    tab.type(VALID)
    await clock.advance(PARSE_DEBOUNCE_MS)
    expect(sent.length).toBeGreaterThan(0)
    expect(tab.app.getState().bridge).toBe('rendering')
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)

    await clock.advance(DRAFT_DEBOUNCE_MS - PARSE_DEBOUNCE_MS)
    expect(storedDraft(shared)?.text).toBe(VALID)
    expect(shared.map.get(RENDER_PENDING_KEY)).toBe('1')

    tab.app.destroy()
    const reopened = openTab(shared, manualClock(), { respond: true })
    await flush()
    expect(reopened.app.editor.getText()).toBe(VALID)
    expect(reopened.app.getState().manualMode).toBe(true)
    expect(reopened.el<HTMLButtonElement>('preview-manual-button').hidden).toBe(false)
  })

  it('對照：render 已確認（rendered）後才寫草稿 → 不補寫哨兵；重開自動渲染', async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const tab = openTab(shared, clock, { respond: true, over: { bridge: answeringBridge() } })
    await flush()
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(tab.app.getState().bridge).toBe('idle')
    expect(storedDraft(shared)?.text).toBe(VALID)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)

    tab.app.destroy()
    const reopened = openTab(shared, manualClock(), { respond: true })
    expect(reopened.app.getState().manualMode).toBe(false)
  })

  it('render 未確認就使預覽致死（navigated → 換 iframe、bridge 已不是 rendering）後才寫首份草稿 → 仍補寫 \'1\'', async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const navigating: PreviewBridgeFactory = (ctx) => ({
      start() {
        queueMicrotask(() => {
          ctx.dispatch({ type: 'iframe-loaded', now: ctx.now() })
          ctx.dispatch({ type: 'bridge-ready', now: ctx.now() })
        })
      },
      handle(fx) {
        if (fx.type === 'send-render') queueMicrotask(() => ctx.dispatch({ type: 'iframe-navigated' }))
      },
      dispose() {},
    })
    const tab = openTab(shared, clock, { respond: true, over: { bridge: navigating } })
    await flush()
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(tab.app.getState().bridge).not.toBe('rendering')
    expect(storedDraft(shared)?.text).toBe(VALID)
    expect(shared.map.get(RENDER_PENDING_KEY)).toBe('1')

    tab.app.destroy()
    const reopened = openTab(shared, manualClock(), { respond: true })
    expect(reopened.app.getState().manualMode).toBe(true)
  })

  it('M2（no-op bridge）首訪寫草稿也不寫哨兵', async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const tab = openTab(shared, clock, { respond: true })
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(storedDraft(shared)?.text).toBe(VALID)
    expect(tab.app.getState().bridge).toBe('creating')
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('autosave 關閉時不補寫（草稿不存在）', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [AUTOSAVE_KEY]: '0' })
    const tab = openTab(shared, clock, { respond: true, over: { bridge: stuckBridge([]) } })
    await flush()
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    tab.win.dispatchEvent(new Event('pagehide'))
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
  })
})

describe('T3.0：哨兵隨草稿刪除（review N9）', () => {
  it("F4 開機清理（autosave '0'）連帶刪哨兵 → 之後重新開啟 autosave 寫的新草稿不沿用 '1'，重開不進手動預覽", async () => {
    const clock = manualClock()
    const shared = sharedStorage({
      [AUTOSAVE_KEY]: '0',
      [DRAFT_KEY]: envelope('secret.yaml', VALID),
      [RENDER_PENDING_KEY]: '1',
    })
    const tab = openTab(shared, clock)
    await flush()
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
    const box = tab.el<HTMLInputElement>('autosave-toggle')
    box.checked = true
    box.dispatchEvent(new Event('change'))
    expect(storedDraft(shared)?.text).toBe(SAMPLE_SPEC)
    tab.app.destroy()
    const reopened = openTab(shared, manualClock())
    expect(reopened.app.editor.getText()).toBe(SAMPLE_SPEC)
    expect(reopened.app.getState().manualMode).toBe(false)
  })

  it("開機沒有可還原的草稿而殘留哨兵 '1' → 清掉；之後寫的首份草稿重開不進手動預覽", async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [RENDER_PENDING_KEY]: '1' })
    const tab = openTab(shared, clock)
    expect(tab.app.getState().manualMode).toBe(false)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(storedDraft(shared)?.text).toBe(VALID)
    tab.app.destroy()
    const reopened = openTab(shared, manualClock())
    expect(reopened.app.editor.getText()).toBe(VALID)
    expect(reopened.app.getState().manualMode).toBe(false)
  })

  it("render 未確認時關閉 autosave → 草稿與哨兵都刪；勾回立即寫入 → F5 補寫 '1'（M2「刻意不刪」防的路徑）", async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const tab = openTab(shared, clock, { respond: true, over: { bridge: stuckBridge([]) } })
    await flush()
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.get(RENDER_PENDING_KEY)).toBe('1')

    const box = tab.el<HTMLInputElement>('autosave-toggle')
    box.checked = false
    box.dispatchEvent(new Event('change'))
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)

    box.checked = true
    box.dispatchEvent(new Event('change'))
    expect(storedDraft(shared)?.text).toBe(VALID)
    expect(shared.map.get(RENDER_PENDING_KEY)).toBe('1')
    tab.app.destroy()
    expect(openTab(shared, manualClock()).app.getState().manualMode).toBe(true)
  })

  it("render 未確認時「清空」→ 草稿與哨兵都刪；之後的內容寫入成功即補寫 '1'", async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const tab = openTab(shared, clock, { respond: true, over: { bridge: stuckBridge([]) } })
    await flush()
    tab.type(VALID)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.get(RENDER_PENDING_KEY)).toBe('1')
    tab.el<HTMLButtonElement>('clear-button').click()
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
    tab.type(`${VALID}# next\n`)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(storedDraft(shared)?.text).toBe(`${VALID}# next\n`)
    expect(shared.map.get(RENDER_PENDING_KEY)).toBe('1')
  })

  it("手動預覽模式中關閉再開啟 autosave → 重寫的草稿仍帶 '1'（內容尚未證明可渲染；重開仍為手動預覽）", async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID), [RENDER_PENDING_KEY]: '1' })
    const tab = openTab(shared, clock)
    await flush()
    expect(tab.app.getState().manualMode).toBe(true)
    const box = tab.el<HTMLInputElement>('autosave-toggle')
    box.checked = false
    box.dispatchEvent(new Event('change'))
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
    box.checked = true
    box.dispatchEvent(new Event('change'))
    expect(storedDraft(shared)?.text).toBe(VALID)
    expect(shared.map.get(RENDER_PENDING_KEY)).toBe('1')
    tab.app.destroy()
    expect(openTab(shared, manualClock()).app.getState().manualMode).toBe(true)
  })
})

describe('F7：草稿寫入先以長度判斷上限', () => {
  function fakeEditor(length: number) {
    const getText = vi.fn(() => 'x'.repeat(Math.min(length, 10)))
    return {
      getText,
      getLength: vi.fn(() => length),
      getBasename: () => ({ base: 'big', yml: false }),
    }
  }

  function wire(shared: Shared, editor: ReturnType<typeof fakeEditor>, clock: Clock) {
    document.body.innerHTML = BODY_HTML
    const win = new EventTarget()
    const slots = new Map<string, readonly string[]>()
    const w = wireDrafts({
      store: createDraftStore(shared.tab(win)),
      editor,
      checkbox: document.getElementById('autosave-toggle') as HTMLInputElement,
      setStatusSlot: (slot, lines) => {
        if (lines.length === 0) slots.delete(slot)
        else slots.set(slot, lines)
      },
      window: win as unknown as Window,
      document,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    })
    return { w, slots }
  }

  it('超過草稿上限 → 不呼叫 getText()；刪舊草稿、狀態列「草稿未儲存」', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const editor = fakeEditor(DRAFT_MAX_UNITS + 1)
    const { w, slots } = wire(shared, editor, clock)
    w.onDocChange()
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(editor.getLength).toHaveBeenCalled()
    expect(editor.getText).not.toHaveBeenCalled()
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(slots.get(DRAFT_SLOT)).toEqual([DRAFT_STRINGS.notSavedTooLarge])
    w.dispose()
  })

  it("超過上限但 autosave 已被其他分頁關閉（'0'）→ 不呼叫 getText()、不動草稿 key、勾選框改為未勾", async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const editor = fakeEditor(DRAFT_MAX_UNITS + 1)
    const { w, slots } = wire(shared, editor, clock)
    shared.map.set(AUTOSAVE_KEY, '0')
    w.onDocChange()
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(editor.getText).not.toHaveBeenCalled()
    expect((document.getElementById('autosave-toggle') as HTMLInputElement).checked).toBe(false)
    expect(slots.has(DRAFT_SLOT)).toBe(false)
    w.dispose()
  })

  it('恰等於上限 → 照常取全文寫入', async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const editor = fakeEditor(DRAFT_MAX_UNITS)
    const { w } = wire(shared, editor, clock)
    w.onDocChange()
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(editor.getText).toHaveBeenCalledTimes(1)
    expect(shared.map.has(DRAFT_KEY)).toBe(true)
    w.dispose()
  })
})

describe('自動存檔', () => {
  it('1 s debounce：連續編輯只寫一次，寫入當下的內容與 basename', async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const tab = openTab(shared, clock)
    tab.type('a: 1\n')
    await clock.advance(500)
    tab.type('a: 2\n')
    await clock.advance(DRAFT_DEBOUNCE_MS - 1)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    await clock.advance(1)
    expect(storedDraft(shared)).toEqual({ v: 1, name: 'openapi.yaml', text: 'a: 2\n' })
  })

  it('pagehide 立即寫入待寫內容；visibilitychange→hidden 亦同；沒有待寫時不寫', async () => {
    const clock = manualClock()
    const shared = sharedStorage()
    const tab = openTab(shared, clock)
    tab.win.dispatchEvent(new Event('pagehide'))
    expect(shared.map.has(DRAFT_KEY)).toBe(false)

    tab.type('a: 1\n')
    tab.win.dispatchEvent(new Event('pagehide'))
    expect(storedDraft(shared)?.text).toBe('a: 1\n')

    tab.type('a: 2\n')
    Object.defineProperty(tab.doc, 'visibilityState', { configurable: true, value: 'hidden' })
    tab.doc.dispatchEvent(new Event('visibilitychange'))
    expect(storedDraft(shared)?.text).toBe('a: 2\n')
    // flush 後 debounce 不再重寫
    shared.map.delete(DRAFT_KEY)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
  })

  it('取消勾選 → 立即刪草稿、寫 \'0\'、之後不再寫回；勾回 → 恢復並立即寫入目前內容', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const tab = openTab(shared, clock)
    const box = tab.el<HTMLInputElement>('autosave-toggle')
    tab.type('pending: 1\n')
    box.checked = false
    box.dispatchEvent(new Event('change'))
    expect(shared.map.get(AUTOSAVE_KEY)).toBe('0')
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    tab.type('more: 1\n')
    await clock.advance(DRAFT_DEBOUNCE_MS)
    tab.win.dispatchEvent(new Event('pagehide'))
    expect(shared.map.has(DRAFT_KEY)).toBe(false)

    box.checked = true
    box.dispatchEvent(new Event('change'))
    expect(shared.map.has(AUTOSAVE_KEY)).toBe(false)
    expect(storedDraft(shared)).toEqual({ v: 1, name: 'a.yaml', text: 'more: 1\n' })
  })

  it('T3.0（review N8）：取消勾選但「關閉」偏好寫不進 storage（setAutosave(false) 回 false）→ 草稿照刪、本分頁停寫、狀態列常駐告知；勾回或成功寫入後撤下', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const tab = openTab(shared, clock)
    shared.quota = 0 // 任何 setItem 都擲 QuotaExceededError（含 '0'）
    const box = tab.el<HTMLInputElement>('autosave-toggle')
    box.checked = false
    box.dispatchEvent(new Event('change'))
    expect(shared.map.has(AUTOSAVE_KEY)).toBe(false)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(statusText(tab)).toContain(DRAFT_STRINGS.autosaveOffNotSaved)
    tab.type('more: 1\n')
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(statusText(tab)).toContain(DRAFT_STRINGS.autosaveOffNotSaved)

    shared.quota = Number.POSITIVE_INFINITY
    box.checked = true
    box.dispatchEvent(new Event('change'))
    expect(storedDraft(shared)?.text).toBe('more: 1\n')
    expect(statusText(tab)).not.toContain(DRAFT_STRINGS.autosaveOffNotSaved)
  })

  it('空內容 ⇒ 刪草稿（不存空信封）', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const tab = openTab(shared, clock)
    tab.type('')
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
  })

  it('「清空」立即刪草稿，debounce 到點也不寫空信封；undo 後的內容照常寫回', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const tab = openTab(shared, clock)
    tab.el<HTMLButtonElement>('clear-button').click()
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)

    const { undo } = await import('@codemirror/commands')
    undo(tab.app.editor.view)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(storedDraft(shared)).toEqual({ v: 1, name: 'a.yaml', text: VALID })
  })

  it('超過 1,000,000 units → 刪舊草稿、狀態列常駐「草稿未儲存」；之後成功寫入即撤下', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const tab = openTab(shared, clock)
    tab.type('a'.repeat(DRAFT_MAX_UNITS + 1))
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(statusText(tab)).toContain(DRAFT_STRINGS.notSavedTooLarge)
    expect(statusText(tab)).toContain('草稿未儲存')
    // 其他狀態列訊息（notice）不會蓋掉它
    tab.app.setStatusSlot('notice', ['其他訊息'])
    expect(statusText(tab)).toContain('草稿未儲存')

    tab.type('small: 1\n')
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(storedDraft(shared)?.text).toBe('small: 1\n')
    expect(statusText(tab)).not.toContain('草稿未儲存')
  })

  it('setItem 擲錯（QuotaExceededError）→ 刪舊草稿、「草稿未儲存」', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const tab = openTab(shared, clock)
    shared.quota = 50
    tab.type(`${VALID}# ${'x'.repeat(100)}\n`)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(statusText(tab)).toContain(DRAFT_STRINGS.notSavedFailed)
  })
})

describe('兩個分頁', () => {
  it('A 關閉 autosave → B 經 storage 事件同步勾選框、丟掉待寫，之後不再寫回', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const a = openTab(shared, clock)
    const b = openTab(shared, clock, { second: true })
    b.type('b-pending: 1\n')
    const boxA = a.el<HTMLInputElement>('autosave-toggle')
    boxA.checked = false
    boxA.dispatchEvent(new Event('change'))
    await flush()
    expect(b.el<HTMLInputElement>('autosave-toggle').checked).toBe(false)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    b.type('b-more: 1\n')
    await clock.advance(DRAFT_DEBOUNCE_MS)
    b.win.dispatchEvent(new Event('pagehide'))
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.get(AUTOSAVE_KEY)).toBe('0')
  })

  it('T3.0（review N8）：B 的草稿寫入落在 A 關閉 autosave 之後（跨分頁競態）→ B 收到關閉事件時自行刪草稿與哨兵', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const a = openTab(shared, clock)
    const b = openTab(shared, clock, { second: true })
    await flush()
    const boxA = a.el<HTMLInputElement>('autosave-toggle')
    boxA.checked = false
    boxA.dispatchEvent(new Event('change'))
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    // B 在 A 寫 '0' 之前已通過 autosave 檢查，setItem 卻晚於 A 的 removeItem 才落地（事件尚未送達 B）。
    shared.map.set(DRAFT_KEY, envelope('a.yaml', 'raced: 1\n'))
    shared.map.set(RENDER_PENDING_KEY, '1')
    await flush()
    expect(b.el<HTMLInputElement>('autosave-toggle').checked).toBe(false)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(shared.map.has(RENDER_PENDING_KEY)).toBe(false)
    expect(shared.map.get(AUTOSAVE_KEY)).toBe('0')
  })

  it('B 尚未收到事件：寫入前重讀 autosave key → 不寫、勾選框更新為未勾', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const a = openTab(shared, clock)
    const b = openTab(shared, clock, { second: true })
    b.type('b-pending: 1\n')
    shared.deliver = false
    const boxA = a.el<HTMLInputElement>('autosave-toggle')
    boxA.checked = false
    boxA.dispatchEvent(new Event('change'))
    await flush()
    expect(b.el<HTMLInputElement>('autosave-toggle').checked).toBe(true)
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(b.el<HTMLInputElement>('autosave-toggle').checked).toBe(false)
  })

  it('另一分頁改寫草稿 → 狀態列提示「此草稿已在其他分頁變更，下次寫入會覆蓋」；本分頁寫入後撤下（last-writer-wins）', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID) })
    const a = openTab(shared, clock)
    const b = openTab(shared, clock, { second: true })
    a.type('from-a: 1\n')
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(storedDraft(shared)?.text).toBe('from-a: 1\n')
    expect(statusText(b)).toContain(DRAFT_STRINGS.otherTab)
    expect(statusText(a)).not.toContain(DRAFT_STRINGS.otherTab)

    b.type('from-b: 1\n')
    await clock.advance(DRAFT_DEBOUNCE_MS)
    expect(storedDraft(shared)?.text).toBe('from-b: 1\n')
    expect(statusText(b)).not.toContain(DRAFT_STRINGS.otherTab)
    expect(statusText(a)).toContain(DRAFT_STRINGS.otherTab)
  })

  it('另一分頁刪除草稿（清空）→ 撤下提示；另一分頁重新開啟 autosave → 同步勾選框', async () => {
    const clock = manualClock()
    const shared = sharedStorage({ [DRAFT_KEY]: envelope('a.yaml', VALID), [AUTOSAVE_KEY]: '0' })
    const a = openTab(shared, clock)
    const b = openTab(shared, clock, { second: true })
    expect(b.el<HTMLInputElement>('autosave-toggle').checked).toBe(false)
    const boxA = a.el<HTMLInputElement>('autosave-toggle')
    boxA.checked = true
    boxA.dispatchEvent(new Event('change'))
    await flush()
    expect(b.el<HTMLInputElement>('autosave-toggle').checked).toBe(true)
    expect(statusText(b)).toContain(DRAFT_STRINGS.otherTab)

    a.el<HTMLButtonElement>('clear-button').click()
    await flush()
    expect(shared.map.has(DRAFT_KEY)).toBe(false)
    expect(statusText(b)).not.toContain(DRAFT_STRINGS.otherTab)
  })
})
