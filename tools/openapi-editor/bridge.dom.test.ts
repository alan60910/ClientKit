// @vitest-environment jsdom
/**
 * sprint 19 T3.5（PLAN r4.1〈Bridge 協定（單一狀態機）〉；TASKS T3.5）：`bridge.ts`。
 *
 * 範圍（PLAN 模組表）：jsdom 只驗**屬性設定順序**、**sandbox token 集合**（四條建立路徑各一）、
 * **合成**的第二次 `load` 觸發拆除與 port `close()` 後零訊息，以及 poisoned seq 行為。真實
 * load 次數與 opaque origin 由 S1a／e2e 7 驗證（jsdom 的 iframe load 行為不代表瀏覽器）。
 *
 * 驅動方式：以真 reducer（`state.ts` `reduce`）跑一個與 app.ts 同語意的 run-to-completion
 * dispatch 迴圈（不經 `boot`），bridge 效果交給受測的 bridge。port 為假物件（jsdom 沒有
 * `MessageChannel`，其 `postMessage` 也不轉移 port）；iframe 的 `contentWindow.postMessage`
 * 以 spy 攔下 init。jsdom 在 append 後會非同步發一次真的 `load`——測試以 `flush()` 等它，
 * 當作 load#1；之後的 load 一律以 `dispatchEvent(new Event('load'))` 合成。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BridgeContext, BridgeEffect, PreviewBridge } from './app.js'
import {
  IFRAME_SANDBOX,
  IFRAME_TITLE,
  NONCE_BYTES,
  createPreviewBridge,
  siteThemeOf,
  type BridgePort,
  type PreviewBridgeController,
  type PreviewBridgeDeps,
} from './bridge.js'
import { NO_RENDER_SEQ, isValidNonce, type ParentInit, type ParentPortMessage } from './bridge-protocol.js'
import { previewDocForPage } from './preview-doc.js'
import {
  STATE_STRINGS,
  initialState,
  isAutoRenderStopped,
  reduce,
  type EditorState,
  type StateEffect,
  type StateEvent,
} from './state.js'
import { flush, manualClock, type ManualClock } from './test-support.js'
import { HANDSHAKE_TIMEOUT_MS, WATCHDOG_MS, type ClientOutcome } from './types.js'

const PAGE = 'https://example.test/eztools/tools/openapi-editor/'
const DOC = previewDocForPage(PAGE)
if (!DOC.ok) throw new Error('fixture PAGE 應可組出預覽文件')

const BRIDGE_TYPES: ReadonlySet<string> = new Set([
  'send-render',
  'rebuild-iframe',
  'teardown-iframe',
  'arm-watchdog',
  'disarm-watchdog',
  'arm-handshake',
  'disarm-handshake',
])
const isBridgeEffect = (fx: StateEffect): fx is BridgeEffect => BRIDGE_TYPES.has(fx.type)

// ── 假 port ─────────────────────────────────────────────────────────────

class FakePort implements BridgePort {
  onmessage: ((ev: MessageEvent) => void) | null = null
  closed = false
  /** close 前送出的訊息。 */
  readonly sent: ParentPortMessage[] = []
  /** close 後仍被呼叫 postMessage 的次數（應恆為 0）。 */
  postsAfterClose = 0
  postMessage(m: ParentPortMessage): void {
    if (this.closed) this.postsAfterClose += 1
    else this.sent.push(m)
  }
  close(): void {
    this.closed = true
  }
  /** iframe → 主頁（模擬 port2 端送來的訊息）。 */
  deliver(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent)
  }
}

// ── 受測 iframe 的儀器 ────────────────────────────────────────────────────

interface Frame {
  readonly iframe: HTMLIFrameElement
  /** 建構過程中對此 iframe 的操作序。 */
  readonly ops: string[]
  /** append 當下的屬性快照。 */
  atAppend: { sandbox: string | null; title: string | null; srcdoc: string | null } | null
  /** `contentWindow.postMessage` 的呼叫（init）。 */
  readonly posts: unknown[][]
}

function instrument(el: HTMLIFrameElement, frames: Frame[]): void {
  const frame: Frame = { iframe: el, ops: [], atAppend: null, posts: [] }
  frames.push(frame)
  const setAttr = el.setAttribute.bind(el)
  el.setAttribute = (name: string, value: string): void => {
    frame.ops.push(`attr:${name}`)
    setAttr(name, value)
  }
  const srcdoc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc')!
  Object.defineProperty(el, 'srcdoc', {
    configurable: true,
    get: () => srcdoc.get!.call(el) as string,
    set: (v: string) => {
      frame.ops.push('srcdoc')
      srcdoc.set!.call(el, v)
    },
  })
  const add = el.addEventListener.bind(el)
  el.addEventListener = ((type: string, ...rest: [EventListenerOrEventListenerObject, unknown?]) => {
    frame.ops.push(`listen:${type}`)
    add(type, rest[0], rest[1] as AddEventListenerOptions | undefined)
  }) as typeof el.addEventListener
}

// ── 迴圈 ─────────────────────────────────────────────────────────────────

interface Harness {
  /** 每個事件進 reducer 之前呼叫（觀察 bridge 送出事件當下的 DOM／port 狀態）。 */
  onEvent: ((e: StateEvent) => void) | null
  readonly clock: ManualClock
  readonly mount: HTMLElement
  readonly host: HTMLElement
  readonly frames: Frame[]
  readonly ports: FakePort[]
  readonly events: StateEvent[]
  readonly effects: StateEffect[]
  readonly alerts: string[]
  readonly openLinks: string[]
  readonly cspViolations: string[]
  readonly controller: PreviewBridgeController
  readonly bridge: PreviewBridge
  state(): EditorState
  dispatch(e: StateEvent): void
  /** 排程並交付一份可渲染結果（seq 由呼叫端給）。 */
  parseOk(seq: number, specJson?: string): void
  /** 等 jsdom 的真 load（load#1），回傳該 iframe 收到的 init 與其 port。 */
  awaitInit(frame: Frame): Promise<{ init: ParentInit; port: FakePort }>
  /** load#1 → 回 nonce 相符的 ready。 */
  connect(frame: Frame): Promise<FakePort>
}

function okOutcome(specJson: string): ClientOutcome {
  return {
    kind: 'ok',
    source: 'yaml',
    version: { field: 'openapi', raw: '3.0.3' },
    specJson,
    unsafeIntegers: [],
    unsafeIntegerTotal: 0,
    degraded: [],
  }
}

function spec(seq: number): string {
  return JSON.stringify({ openapi: '3.0.3', info: { title: `t${seq}`, version: '1' }, paths: {} })
}

function setup(over: PreviewBridgeDeps = {}): Harness {
  document.body.innerHTML =
    '<div id="preview-frame-host"><p id="preview-overlay" hidden></p>' +
    '<p id="preview-placeholder">佔位</p><div id="preview-frame-mount"></div></div>'
  const host = document.getElementById('preview-frame-host')!
  const mount = document.getElementById('preview-frame-mount')!
  const clock = manualClock()
  const frames: Frame[] = []
  const ports: FakePort[] = []
  const events: StateEvent[] = []
  const effects: StateEffect[] = []
  const alerts: string[] = []
  const openLinks: string[] = []
  const cspViolations: string[] = []

  const realCreate = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
    const el = realCreate(tag, opts)
    if (tag.toLowerCase() === 'iframe') instrument(el as HTMLIFrameElement, frames)
    return el
  }) as typeof document.createElement)

  const realAppend = mount.append.bind(mount)
  mount.append = (...nodes: (Node | string)[]): void => {
    for (const n of nodes) {
      const f = frames.find((x) => x.iframe === n)
      if (f === undefined) continue
      f.ops.push('append')
      f.atAppend = {
        sandbox: f.iframe.getAttribute('sandbox'),
        title: f.iframe.getAttribute('title'),
        srcdoc: f.iframe.getAttribute('srcdoc'),
      }
    }
    realAppend(...nodes)
    for (const n of nodes) {
      const f = frames.find((x) => x.iframe === n)
      if (f === undefined || f.iframe.contentWindow === null) continue
      vi.spyOn(f.iframe.contentWindow, 'postMessage').mockImplementation(((...args: unknown[]) => {
        f.posts.push(args)
      }) as Window['postMessage'])
    }
  }

  let state = initialState()
  const queue: StateEvent[] = []
  let draining = false
  let bridge: PreviewBridge | null = null

  function dispatch(e: StateEvent): void {
    harness.onEvent?.(e)
    events.push(e)
    queue.push(e)
    if (draining) return
    draining = true
    try {
      while (queue.length > 0) {
        const r = reduce(state, queue.shift()!)
        state = r.state
        for (const fx of r.effects) {
          effects.push(fx)
          if (fx.type === 'announce' && fx.mode === 'alert') alerts.push(fx.text)
          if (isBridgeEffect(fx)) bridge!.handle(fx)
        }
      }
    } finally {
      draining = false
    }
  }

  const controller = createPreviewBridge({
    pageHref: () => PAGE,
    getTheme: () => 'light',
    createChannel: () => {
      const port1 = new FakePort()
      ports.push(port1)
      return { port1, port2: {} as Transferable }
    },
    onOpenLink: (href) => openLinks.push(href),
    onCspViolation: (d) => cspViolations.push(d),
    ...over,
  })
  const ctx: BridgeContext = {
    dispatch,
    getState: () => state,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    mount,
    document,
  }
  bridge = controller.factory(ctx)

  async function awaitInit(frame: Frame): Promise<{ init: ParentInit; port: FakePort }> {
    for (let i = 0; i < 20 && frame.posts.length === 0; i++) await flush()
    expect(frame.posts).toHaveLength(1)
    const [init, origin, transfer] = frame.posts[0]!
    expect(origin).toBe('*')
    expect(Array.isArray(transfer) && transfer.length === 1).toBe(true)
    return { init: init as ParentInit, port: ports[ports.length - 1]! }
  }

  const harness: Harness = {
    onEvent: null,
    clock,
    mount,
    host,
    frames,
    ports,
    events,
    effects,
    alerts,
    openLinks,
    cspViolations,
    controller,
    bridge,
    state: () => state,
    dispatch,
    parseOk(seq, specJson = spec(seq)) {
      dispatch({ type: 'parse-scheduled', seq })
      dispatch({ type: 'parse-result', seq, outcome: okOutcome(specJson), now: clock.now() })
    },
    awaitInit,
    async connect(frame) {
      const { init, port } = await awaitInit(frame)
      port.deliver({ type: 'ready', nonce: init.nonce })
      return port
    },
  }
  return harness
}

/** 建構序與 sandbox token 集合（每條建立路徑都以此斷言）。 */
function expectBuiltByFactory(f: Frame): void {
  expect(f.ops).toEqual(['attr:sandbox', 'attr:title', 'srcdoc', 'listen:load', 'append'])
  expect(f.atAppend).toEqual({ sandbox: IFRAME_SANDBOX, title: IFRAME_TITLE, srcdoc: DOC.ok ? DOC.srcdoc : null })
  const tokens = new Set((f.iframe.getAttribute('sandbox') ?? '').split(/\s+/).filter((t) => t !== ''))
  expect(tokens).toEqual(new Set(['allow-scripts']))
}

function rendersOn(port: FakePort): number[] {
  return port.sent.flatMap((m) => (m.type === 'render' ? [m.seq] : []))
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-theme')
})

// ── 工廠 ─────────────────────────────────────────────────────────────────

describe('唯一 iframe 工廠：建構序與 sandbox', () => {
  it('路徑 1（start 首建）：sandbox／title → srcdoc → load listener → append；token 恰為 {allow-scripts}', () => {
    const h = setup()
    h.bridge.start()
    expect(h.frames).toHaveLength(1)
    expectBuiltByFactory(h.frames[0]!)
    expect(h.mount.children).toHaveLength(1)
    // 擁有權：host 其他子節點原封不動。
    expect([...h.host.children].map((c) => c.id)).toEqual(['preview-overlay', 'preview-placeholder', 'preview-frame-mount'])
    expect(h.state().bridge).toBe('creating')
  })

  it('路徑 2（load#2 後自動 rebuild）', async () => {
    const h = setup()
    h.bridge.start()
    await h.connect(h.frames[0]!)
    h.parseOk(1)
    h.frames[0]!.iframe.dispatchEvent(new Event('load'))
    expect(h.frames).toHaveLength(2)
    expectBuiltByFactory(h.frames[1]!)
  })

  it('路徑 3（watchdog 致死後自動 rebuild）', async () => {
    const h = setup()
    h.bridge.start()
    await h.connect(h.frames[0]!)
    h.parseOk(1)
    expect(h.state().bridge).toBe('rendering')
    await h.clock.advance(WATCHDOG_MS)
    expect(h.frames).toHaveLength(1) // 恰 15 s 尚未「超過」
    await h.clock.advance(1)
    expect(h.frames).toHaveLength(2)
    expectBuiltByFactory(h.frames[1]!)
    expect(h.ports[0]!.closed).toBe(true)
  })

  it('路徑 4（使用者「重新載入預覽」＝rebuild-requested）', async () => {
    const h = setup()
    h.bridge.start()
    await h.connect(h.frames[0]!)
    h.dispatch({ type: 'rebuild-requested' })
    expect(h.frames).toHaveLength(2)
    expectBuiltByFactory(h.frames[1]!)
    expect(h.ports[0]!.closed).toBe(true)
    expect(h.frames[0]!.iframe.isConnected).toBe(false)
    expect(h.mount.children).toHaveLength(1)
  })
})

// ── 握手 ─────────────────────────────────────────────────────────────────

describe('握手', () => {
  it('load#1 後送 init（nonce／vendorBase／theme）＋一個 port；之後才 dispatch iframe-loaded', async () => {
    const h = setup()
    h.bridge.start()
    const { init } = await h.awaitInit(h.frames[0]!)
    expect(init.type).toBe('init')
    expect(isValidNonce(init.nonce)).toBe(true)
    expect(init.nonce).toHaveLength(Math.ceil((NONCE_BYTES * 4) / 3))
    expect(init.vendorBase).toBe(DOC.ok ? DOC.vendorBase : '')
    expect(init.theme).toBe('light')
    expect(h.state().bridge).toBe('handshaking')
    expect(h.events.map((e) => e.type)).toEqual(['iframe-loaded'])
  })

  it('每個 iframe 的 nonce 不同', async () => {
    const h = setup()
    h.bridge.start()
    const a = await h.awaitInit(h.frames[0]!)
    h.dispatch({ type: 'rebuild-requested' })
    const b = await h.awaitInit(h.frames[1]!)
    expect(a.init.nonce).not.toBe(b.init.nonce)
  })

  it('nonce 不符或形狀不合的 ready 被丟棄；相符者 → idle；重複 ready 不再 dispatch', async () => {
    const h = setup()
    h.bridge.start()
    const { init, port } = await h.awaitInit(h.frames[0]!)
    port.deliver({ type: 'ready', nonce: 'A'.repeat(32) })
    port.deliver({ type: 'ready', nonce: 'short' })
    port.deliver('ready')
    expect(h.state().bridge).toBe('handshaking')
    port.deliver({ type: 'ready', nonce: init.nonce })
    expect(h.state().bridge).toBe('idle')
    port.deliver({ type: 'ready', nonce: init.nonce })
    expect(h.events.filter((e) => e.type === 'bridge-ready')).toHaveLength(1)
  })

  it('不信任 window message：從不在 window 上掛 message listener，偽造的 window ready 無效', async () => {
    const add = vi.spyOn(window, 'addEventListener')
    const h = setup()
    h.bridge.start()
    const { init } = await h.awaitInit(h.frames[0]!)
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ready', nonce: init.nonce } }))
    await flush()
    expect(h.state().bridge).toBe('handshaking')
    expect(add.mock.calls.filter((c) => c[0] === 'message')).toHaveLength(0)
  })

  it('render 經 port 以 JSON 字串送出（R11），只在 ready 之後', async () => {
    const h = setup()
    h.bridge.start()
    const { init, port } = await h.awaitInit(h.frames[0]!)
    h.parseOk(1) // 握手中：reducer 只存待送格，不發 send-render
    expect(port.sent).toEqual([])
    port.deliver({ type: 'ready', nonce: init.nonce })
    expect(port.sent).toEqual([{ type: 'render', seq: 1, specJson: spec(1) }])
    expect(typeof (port.sent[0] as { specJson: unknown }).specJson).toBe('string')
    expect(h.state().bridge).toBe('rendering')
  })

  it('握手逾時（10 s）→ dead、拆除 iframe、關 port，不自動 rebuild', async () => {
    const h = setup()
    h.bridge.start()
    const { port } = await h.awaitInit(h.frames[0]!)
    await h.clock.advance(HANDSHAKE_TIMEOUT_MS)
    expect(h.state().bridge).toBe('handshaking')
    await h.clock.advance(1)
    expect(h.state().bridge).toBe('dead')
    expect(h.state().deadReason).toBe('handshake-timeout')
    expect(port.closed).toBe(true)
    expect(h.mount.children).toHaveLength(0)
    expect(h.frames).toHaveLength(1)
  })
})

// ── load#2 ───────────────────────────────────────────────────────────────

describe('合成的第二次 load', () => {
  it('即關 port、拆除 iframe；close 後零訊息（送 render、setTheme、舊 port 再來訊息都無效）', async () => {
    const h = setup()
    h.bridge.start()
    const old = await h.connect(h.frames[0]!)
    h.parseOk(1)
    expect(rendersOn(old)).toEqual([1])
    const sentBefore = old.sent.length
    const staleHandler = old.onmessage!
    // load#2 的處理順序：先拆除、關 port，再告知 reducer——在 iframe-navigated 送出當下取樣。
    let atNavigated: { closed: boolean; connected: boolean } | null = null
    h.onEvent = (e) => {
      if (e.type === 'iframe-navigated') atNavigated = { closed: old.closed, connected: h.frames[0]!.iframe.isConnected }
    }

    h.frames[0]!.iframe.dispatchEvent(new Event('load'))
    expect(atNavigated).toEqual({ closed: true, connected: false })
    expect(old.closed).toBe(true)
    expect(old.onmessage).toBeNull()
    expect(h.frames[0]!.iframe.isConnected).toBe(false)

    const eventsBefore = h.events.length
    // 已排入佇列、close 前就被取走的 handler 仍被呼叫（模擬競態）：必須被忽略。
    staleHandler({ data: { type: 'rendered', seq: 1, operationCount: 0, hasErrors: false, blocked: 0 } } as MessageEvent)
    h.frames[0]!.iframe.dispatchEvent(new Event('load'))
    h.controller.setTheme('dark')
    h.parseOk(2)
    expect(old.sent.length).toBe(sentBefore)
    expect(old.postsAfterClose).toBe(0)
    // 舊 port／舊 iframe 不再產生任何事件（只有測試自己 dispatch 的 parse 事件）。
    expect(h.events.slice(eventsBefore).map((e) => e.type)).toEqual(['parse-scheduled', 'parse-result'])
  })

  it('握手期（尚未送任何 seq）的 load#2 也拆除並自動 rebuild 一次', async () => {
    const h = setup()
    h.bridge.start()
    const { port } = await h.awaitInit(h.frames[0]!)
    h.frames[0]!.iframe.dispatchEvent(new Event('load'))
    expect(port.closed).toBe(true)
    expect(h.frames).toHaveLength(2)
    expect(h.state().bridge).toBe('creating')
  })
})

// ── poisoned seq ─────────────────────────────────────────────────────────

describe('poisoned seq', () => {
  it('load#2：致死的 seq 在自動 rebuild 後不重送；新 seq 恢復；同一 poisoned seq 不再自動 rebuild', async () => {
    const h = setup()
    h.bridge.start()
    await h.connect(h.frames[0]!)
    h.parseOk(1)
    h.frames[0]!.iframe.dispatchEvent(new Event('load'))
    expect(h.alerts).toContain(STATE_STRINGS.poisonedNavigated)

    const p2 = await h.connect(h.frames[1]!)
    expect(h.state().bridge).toBe('idle')
    expect(isAutoRenderStopped(h.state())).toBe(true)
    expect(rendersOn(p2)).toEqual([])

    // 手動重新載入也不放行 poisoned seq。
    h.dispatch({ type: 'rebuild-requested' })
    const p3 = await h.connect(h.frames[2]!)
    expect(rendersOn(p3)).toEqual([])

    // 「仍要渲染」放行 → 送出；再度致死 → 額度用完，dead 不自動 rebuild。
    h.dispatch({ type: 'force-render', now: h.clock.now() })
    expect(rendersOn(p3)).toEqual([1])
    h.frames[2]!.iframe.dispatchEvent(new Event('load'))
    expect(h.state().bridge).toBe('dead')
    expect(h.frames).toHaveLength(3)
    expect(h.mount.children).toHaveLength(0)

    // 使用者再編輯（新 seq）＋重新載入 → 新 seq 送出。
    h.parseOk(2)
    h.dispatch({ type: 'rebuild-requested' })
    const p4 = await h.connect(h.frames[3]!)
    expect(rendersOn(p4)).toEqual([2])
  })

  it('watchdog：致死的 seq 不重送；之後的新 seq 照常送出', async () => {
    const h = setup()
    h.bridge.start()
    await h.connect(h.frames[0]!)
    h.parseOk(1)
    await h.clock.advance(WATCHDOG_MS + 1)
    expect(h.alerts).toContain(STATE_STRINGS.poisonedWatchdog)
    const p2 = await h.connect(h.frames[1]!)
    expect(rendersOn(p2)).toEqual([])
    h.parseOk(2)
    expect(rendersOn(p2)).toEqual([2])
  })

  it('非 poisoned 的最新可渲染 spec 在手動 rebuild 後重送（待送格由 reducer 擔任）', async () => {
    const h = setup()
    h.bridge.start()
    const p1 = await h.connect(h.frames[0]!)
    h.parseOk(1)
    p1.deliver({ type: 'rendered', seq: 1, operationCount: 3, hasErrors: false, blocked: 0 })
    expect(h.state().bridge).toBe('idle')
    h.dispatch({ type: 'rebuild-requested' })
    const p2 = await h.connect(h.frames[1]!)
    expect(rendersOn(p2)).toEqual([1])
  })
})

// ── port 訊息對應 ────────────────────────────────────────────────────────

describe('port 訊息', () => {
  it('rendered／error 轉成 reducer 事件；不合形狀的訊息丟棄', async () => {
    const h = setup()
    h.bridge.start()
    const p = await h.connect(h.frames[0]!)
    h.parseOk(1)
    const n = h.events.length
    p.deliver({ type: 'rendered', seq: 1, operationCount: -1, hasErrors: false, blocked: 0 })
    p.deliver({ type: 'nope' })
    p.deliver(null)
    expect(h.events.length).toBe(n)
    p.deliver({ type: 'rendered', seq: 1, operationCount: 2, hasErrors: true, blocked: 1 })
    expect(h.state().bridge).toBe('idle')
    expect(h.state().renderInfo).toEqual({ seq: 1, operationCount: 2, hasErrors: true, blocked: 1 })
    h.parseOk(2)
    p.deliver({ type: 'error', seq: 2, message: 'boom' })
    expect(h.state().iframeError).toEqual({ seq: 2, message: 'boom' })
  })

  it('error{seq:0}（握手期 vendor 失敗）→ dead(vendor-error)、拆除、不 rebuild', async () => {
    const h = setup()
    h.bridge.start()
    const { port } = await h.awaitInit(h.frames[0]!)
    port.deliver({ type: 'error', seq: NO_RENDER_SEQ, message: 'bundle failed' })
    expect(h.state().deadReason).toBe('vendor-error')
    expect(port.closed).toBe(true)
    expect(h.frames).toHaveLength(1)
  })

  it('open-link：驗證通過才呼叫 onOpenLink（正規化 href）；任何 open-link／csp-violation 都重置 watchdog', async () => {
    const h = setup()
    h.bridge.start()
    const p = await h.connect(h.frames[0]!)
    h.parseOk(1)
    await h.clock.advance(10_000)
    p.deliver({ type: 'open-link', url: 'https://example.com/a b' })
    p.deliver({ type: 'open-link', url: '#/pets' })
    p.deliver({ type: 'open-link', url: 'javascript:alert(1)' })
    expect(h.openLinks).toEqual(['https://example.com/a%20b'])
    await h.clock.advance(10_000)
    p.deliver({ type: 'csp-violation', directive: 'img-src' })
    expect(h.cspViolations).toEqual(['img-src'])
    await h.clock.advance(10_000)
    expect(h.state().bridge).toBe('rendering') // 距最後一則 iframe 訊息未超過 15 s
    await h.clock.advance(WATCHDOG_MS)
    expect(h.frames).toHaveLength(2) // 之後才判死並 rebuild
  })
})

// ── 預覽文件無法組出 ──────────────────────────────────────────────────────

describe('previewDocForPage 回 ok:false', () => {
  // T3.6 刻意改變行為：原為 iframe-loaded＋iframe-error{seq:0} → dead(vendor-error)（警示叫使用者
  // 重新載入，但重載無效）；改為專屬事件 preview-unavailable → dead(unavailable)，不經握手計時。
  it('不建立 iframe；只送 preview-unavailable 進 dead(unavailable)；重新載入亦同', () => {
    const h = setup({ pageHref: () => 'http://[::1]:5173/tools/openapi-editor/' })
    h.bridge.start()
    expect(h.frames).toHaveLength(0)
    expect(h.mount.children).toHaveLength(0)
    expect(h.events.map((e) => e.type)).toEqual(['preview-unavailable'])
    expect(h.state().bridge).toBe('dead')
    expect(h.state().deadReason).toBe('unavailable')
    expect(h.alerts).toEqual([STATE_STRINGS.previewUnavailable])
    expect(h.state().poisonedSeq).toBeNull()
    h.dispatch({ type: 'rebuild-requested' })
    expect(h.frames).toHaveLength(0)
    expect(h.state().bridge).toBe('dead')
    expect(h.state().deadReason).toBe('unavailable')
    expect(h.alerts).toEqual([STATE_STRINGS.previewUnavailable, STATE_STRINGS.previewUnavailable])
    // 沒有 iframe 就沒有握手：不排握手計時器，也不經 iframe-loaded／iframe-error。
    expect(h.effects.filter((e) => e.type === 'arm-handshake')).toHaveLength(0)
    expect(h.events.some((e) => e.type === 'iframe-loaded' || e.type === 'iframe-error')).toBe(false)
  })

  it('iframe 經 port 送 error{seq:0} 仍是 vendor-error（可重新載入），不會冒充 unavailable', async () => {
    const h = setup()
    h.bridge.start()
    const { port } = await h.awaitInit(h.frames[0]!)
    port.deliver({ type: 'error', seq: NO_RENDER_SEQ, message: 'preview document rejected' })
    expect(h.state().deadReason).toBe('vendor-error')
    expect(h.alerts).toEqual([STATE_STRINGS.vendorError])
  })
})

// ── 主題 ─────────────────────────────────────────────────────────────────

describe('主題（R10）', () => {
  it('setTheme：已交 port 即送 theme；同值不重送；之後的 init 帶新值', async () => {
    const h = setup()
    h.controller.setTheme('dark') // bridge 未啟動：只記值
    h.bridge.start()
    const { init, port } = await h.awaitInit(h.frames[0]!)
    expect(init.theme).toBe('dark')
    h.controller.setTheme('dark')
    expect(port.sent).toEqual([])
    h.controller.setTheme('light')
    h.controller.setTheme('light')
    expect(port.sent).toEqual([{ type: 'theme', mode: 'light' }])
    h.dispatch({ type: 'rebuild-requested' })
    const b = await h.awaitInit(h.frames[1]!)
    expect(b.init.theme).toBe('light')
    expect(() => h.controller.setTheme('blue' as 'dark')).toThrow()
  })

  it('預設 getTheme 讀 <html data-theme>（setTheme 未呼叫時）', async () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    expect(siteThemeOf(document)).toBe('dark')
    const h = setup({ getTheme: undefined })
    h.bridge.start()
    const { init } = await h.awaitInit(h.frames[0]!)
    expect(init.theme).toBe('dark')
  })
})

// ── dispose ──────────────────────────────────────────────────────────────

describe('dispose', () => {
  it('關 port、拆 iframe、清計時器；之後 handle 為 no-op', async () => {
    const h = setup()
    h.bridge.start()
    const p = await h.connect(h.frames[0]!)
    h.parseOk(1)
    h.bridge.dispose()
    expect(p.closed).toBe(true)
    expect(h.mount.children).toHaveLength(0)
    const n = h.events.length
    await h.clock.advance(WATCHDOG_MS * 2)
    expect(h.events.length).toBe(n) // watchdog 計時器已清
    h.bridge.handle({ type: 'rebuild-iframe' })
    expect(h.frames).toHaveLength(1)
    expect(p.postsAfterClose).toBe(0)
  })
})
