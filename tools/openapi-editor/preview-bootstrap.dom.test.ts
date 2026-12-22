// @vitest-environment jsdom
/**
 * `preview-bootstrap.js`（T3.3）：在 jsdom window 內執行 `?raw` 原文。
 *
 * - 執行環境以**獨立的 JSDOM 實例**原生構成（不覆寫 `origin`／`parent`）：
 *   頂層 about:blank（origin `null`、top）＝自檢 `top` 失敗；http 頂層下的
 *   iframe（origin 非 `null`）＝自檢 `origin` 失敗；about:blank 頂層下的
 *   iframe（origin `null`、非 top）＝通過（jsdom 沒有 sandbox，以此代用）。
 * - jsdom 沒有 MessageChannel：init 以一般 `Event` 補 `data`／`source`／
 *   `ports` 派送，port 為記錄 `postMessage` 的假物件。
 * - 渲染路徑（Swagger UI、CSP、真實點擊）只能在真實瀏覽器證明，本檔只驗
 *   bootstrap 自己的分支邏輯；Swagger UI 以假物件代替。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import BOOT from './preview-bootstrap.js?raw'
import {
  BLOCKED_MAX,
  DIRECTIVE_MAX,
  MESSAGE_MAX,
  NO_RENDER_SEQ,
  NONCE_MAX,
  NONCE_MIN,
  OPERATION_COUNT_MAX,
  URL_MAX,
  parseChildMessage,
} from './bridge-protocol.js'
import { VENDOR_BASE_CHARSET } from './preview-doc.js'

const BOOT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'preview-bootstrap.js')
const STOP_TEXT = '預覽已停用：非預期的執行環境'
const VB = 'http://127.0.0.1:5173/vendor/swagger-ui/'
const NONCE = 'abcdefghijklmnop_-0123456789'
const EMPTY_DOC = '<!doctype html><html><head></head><body></body></html>'

type Win = Window & typeof globalThis
interface JsdomInstance {
  readonly window: Win
}
type JsdomCtor = new (
  html: string,
  opts: { runScripts: 'outside-only'; url?: string },
) => JsdomInstance

// 以非字面 specifier 動態載入：repo 沒有 @types/jsdom，避免 TS7016。
const JSDOM_MODULE = 'jsdom'
async function jsdomCtor(): Promise<JsdomCtor> {
  const mod = (await import(/* @vite-ignore */ JSDOM_MODULE)) as { JSDOM: JsdomCtor }
  return mod.JSDOM
}

async function makeTop(url?: string): Promise<Win> {
  const JSDOM = await jsdomCtor()
  return new JSDOM(EMPTY_DOC, url === undefined ? { runScripts: 'outside-only' } : { runScripts: 'outside-only', url }).window
}

function childOf(top: Win): Win {
  const f = top.document.createElement('iframe')
  top.document.body.appendChild(f)
  return f.contentWindow as Win
}

interface Probe {
  readonly added: string[]
  readonly removed: string[]
  observers(): number
}

/**
 * jsdom 的 selector 引擎（@asamuzakjp/dom-selector）在第一次 `querySelector*`
 * 時自行對 window 掛 focus／mouse／key 等 listener，不屬於 bootstrap，排除。
 */
function fromJsdomInternals(): boolean {
  return (new Error().stack ?? '').includes('dom-selector')
}

/** 在執行 bootstrap 前於該 realm 掛上 listener／MutationObserver 計數。 */
function instrument(w: Win): Probe {
  const added: string[] = []
  const removed: string[] = []
  let observers = 0
  const proto = w.EventTarget.prototype
  const origAdd = proto.addEventListener
  const origRemove = proto.removeEventListener
  proto.addEventListener = function (this: EventTarget, ...args: Parameters<EventTarget['addEventListener']>) {
    if (!fromJsdomInternals()) added.push(args[0])
    origAdd.apply(this, args)
  }
  proto.removeEventListener = function (this: EventTarget, ...args: Parameters<EventTarget['removeEventListener']>) {
    removed.push(args[0])
    origRemove.apply(this, args)
  }
  const OrigMO = w.MutationObserver
  w.MutationObserver = class extends OrigMO {
    constructor(cb: MutationCallback) {
      super(cb)
      observers += 1
    }
  }
  return { added, removed, observers: () => observers }
}

function run(w: Win): void {
  ;(w as unknown as { eval(code: string): unknown }).eval(BOOT)
}

interface FakePort {
  readonly sent: unknown[]
  onmessage: ((ev: { data: unknown }) => void) | null
  postMessage(m: unknown): void
}
function fakePort(): FakePort {
  const sent: unknown[] = []
  return {
    sent,
    onmessage: null,
    postMessage(m: unknown) {
      sent.push(m)
    },
  }
}

function fireMessage(w: Win, source: unknown, data: unknown, ports: readonly unknown[]): void {
  const ev = new w.Event('message')
  Object.defineProperties(ev, {
    data: { value: data },
    source: { value: source },
    ports: { value: ports },
  })
  w.dispatchEvent(ev)
}

function initMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'init', nonce: NONCE, vendorBase: VB, theme: 'light', ...over }
}

/** 通過自檢的 iframe window（about:blank 頂層之下），已執行 bootstrap。 */
async function bootedChild(): Promise<{ top: Win; w: Win; probe: Probe }> {
  const top = await makeTop()
  const w = childOf(top)
  const probe = instrument(w)
  run(w)
  return { top, w, probe }
}

/** 完成握手：回傳 port。 */
function handshake(w: Win, over: Record<string, unknown> = {}): FakePort {
  const port = fakePort()
  fireMessage(w, w.parent, initMsg(over), [port])
  return port
}

function headTags(w: Win): string[] {
  return [...w.document.head.children].map((e) => e.localName)
}

function overrideCssLiteral(text: string): string {
  const m = /var OVERRIDE_CSS = ("(?:[^"\\]|\\.)*");/.exec(text)
  if (!m) throw new Error('OVERRIDE_CSS literal not found')
  return JSON.parse(m[1]!) as string
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ── 位元組與字元集 ────────────────────────────────────────────────────────

describe('preview-bootstrap.js 位元組與字元集', () => {
  const bytes = readFileSync(BOOT_PATH)

  it('?raw 值與 fs 位元組相同（UTF-8 解碼後逐字相等）', () => {
    expect(BOOT).toBe(bytes.toString('utf8'))
  })

  it('無 BOM、無 \\r、ASCII-only（只允許 LF 與 0x20–0x7e）', () => {
    expect([bytes[0], bytes[1], bytes[2]]).not.toEqual([0xef, 0xbb, 0xbf])
    expect(bytes.includes(0x0d)).toBe(false)
    const bad = [...bytes].findIndex((b) => !(b === 0x0a || (b >= 0x20 && b <= 0x7e)))
    expect(bad).toBe(-1)
  })

  it('不含 </script、<script、<!--（HTML 解析器會改變 inline script 邊界）', () => {
    const lower = BOOT.toLowerCase()
    for (const s of ['</script', '<script', '<!--']) expect(lower.includes(s), s).toBe(false)
  })

  it('不含發佈殘留掃描的內部路徑字樣', () => {
    // 字樣於執行期組字：本測試檔自己也會被發佈端殘留掃描，不能寫出字面值
    const word = ['ma', 'gi'].join('')
    const lower = BOOT.toLowerCase()
    for (const s of [`${word}/`, `${word}_`, `/${word}:`]) expect(lower.includes(s), s).toBe(false)
  })

  it('非 ASCII 文字以 \\u 跳脫保存，解碼後為停用文字', () => {
    const m = /var STOP_TEXT = '((?:[^'\\]|\\.)*)';/.exec(BOOT)
    expect(m).not.toBeNull()
    expect(JSON.parse(`"${m![1]!}"`)).toBe(STOP_TEXT)
  })

  it('覆寫 CSS 常數為 JSON 相容字面值', () => {
    expect(overrideCssLiteral(BOOT)).toContain('.swagger-ui .topbar{display:none}')
  })

  it('檔內限制常數與 bridge-protocol.ts 對齊（純 JS 無法 import）', () => {
    const num = (name: string): number => {
      const m = new RegExp(`var ${name} = (\\d+);`).exec(BOOT)
      if (!m) throw new Error(name)
      return Number(m[1])
    }
    expect(num('NONCE_MIN')).toBe(NONCE_MIN)
    expect(num('NONCE_MAX')).toBe(NONCE_MAX)
    expect(num('URL_MAX')).toBe(URL_MAX)
    expect(num('MESSAGE_MAX')).toBe(MESSAGE_MAX)
    expect(num('DIRECTIVE_MAX')).toBe(DIRECTIVE_MAX)
    expect(num('OPERATION_COUNT_MAX')).toBe(OPERATION_COUNT_MAX)
    expect(num('BLOCKED_MAX')).toBe(BLOCKED_MAX)
    expect(num('NO_RENDER_SEQ')).toBe(NO_RENDER_SEQ)
    expect(BOOT).toContain("var VENDOR_SUFFIX = '/vendor/swagger-ui/';")
    expect(BOOT).toContain(`var VENDOR_CHARSET = /${VENDOR_BASE_CHARSET.source}/;`)
  })
})

// ── 自檢 ──────────────────────────────────────────────────────────────────

describe('自檢失敗：零注入、零 listener、只顯示固定文字', () => {
  async function assertStopped(w: Win, probe: Probe, reason: string): Promise<void> {
    const html = w.document.documentElement
    expect(html.getAttribute('data-preview-selfcheck')).toBe(reason)
    expect(w.document.head.children.length).toBe(0)
    expect(w.document.body.children.length).toBe(0)
    expect(w.document.querySelectorAll('*').length).toBe(3) // html, head, body
    expect(html.lastChild?.nodeType).toBe(3)
    expect(html.lastChild?.textContent).toBe(STOP_TEXT)
    expect(probe.added).toEqual([])
    expect(probe.observers()).toBe(0)
    expect((w as unknown as { noZensmooth?: unknown }).noZensmooth).toBeUndefined()
    // 之後送來的 init 不會有任何效果
    const port = fakePort()
    fireMessage(w, w.parent, initMsg(), [port])
    await sleep(0)
    expect(port.onmessage).toBeNull()
    expect(port.sent).toEqual([])
    expect(w.document.head.children.length).toBe(0)
  }

  it('origin 非 null（非 sandbox 的 iframe）→ 停在 origin', async () => {
    const top = await makeTop('http://localhost/tools/openapi-editor/')
    const w = childOf(top)
    expect(w.origin).toBe('http://localhost')
    expect(w.parent === w).toBe(false)
    const probe = instrument(w)
    run(w)
    await assertStopped(w, probe, 'origin')
  })

  it('origin 為 null 但自己就是頂層 → 停在 top', async () => {
    const w = await makeTop()
    expect(w.origin).toBe('null')
    expect(w.parent === w).toBe(true)
    const probe = instrument(w)
    run(w)
    await assertStopped(w, probe, 'top')
  })

  it('對照：origin null 且非頂層 → 通過（注入 base、註冊 listener）', async () => {
    const { w, probe } = await bootedChild()
    expect(w.document.documentElement.hasAttribute('data-preview-selfcheck')).toBe(false)
    expect(headTags(w)).toEqual(['base'])
    const base = w.document.head.firstElementChild!
    expect(base.getAttribute('target')).toBe('_blank')
    expect(base.hasAttribute('href')).toBe(false)
    expect([...probe.added].sort()).toEqual(['auxclick', 'click', 'message', 'securitypolicyviolation'])
    expect(probe.observers()).toBe(1)
  })
})

// ── 握手 ──────────────────────────────────────────────────────────────────

describe('握手：只收 window.parent 的第一則帶 port 的 init', () => {
  it('競爭的 init（他者、缺 port、非 init、第二則）一律被拒', async () => {
    const { top, w, probe } = await bootedChild()
    const rival = childOf(top)

    const fromRival = fakePort()
    fireMessage(w, rival, initMsg(), [fromRival])
    fireMessage(w, top.window.opener, initMsg(), [fromRival])
    fireMessage(w, null, initMsg(), [fromRival])
    expect(fromRival.onmessage).toBeNull()
    expect(fromRival.sent).toEqual([])

    const noPort = fakePort()
    fireMessage(w, w.parent, initMsg(), [])
    fireMessage(w, w.parent, initMsg(), [noPort, fakePort()])
    fireMessage(w, w.parent, { ...initMsg(), type: 'render' }, [noPort])
    fireMessage(w, w.parent, 'init', [noPort])
    expect(noPort.onmessage).toBeNull()
    expect(headTags(w)).toEqual(['base'])
    expect(probe.removed).toEqual([])

    const port = handshake(w)
    expect(typeof port.onmessage).toBe('function')
    expect(probe.removed).toEqual(['message'])
    expect(headTags(w)).toEqual(['base', 'link', 'style', 'script'])

    const second = fakePort()
    fireMessage(w, w.parent, initMsg({ vendorBase: 'http://evil.test/vendor/swagger-ui/' }), [second])
    expect(second.onmessage).toBeNull()
    expect(second.sent).toEqual([])
    expect(headTags(w)).toEqual(['base', 'link', 'style', 'script'])
  })

  it('接受後注入 vendor CSS、覆寫 CSS、bundle（皆以 init.vendorBase 為前綴）並設 noZensmooth', async () => {
    const { w } = await bootedChild()
    handshake(w)
    const link = w.document.head.querySelector('link')!
    expect(link.getAttribute('rel')).toBe('stylesheet')
    expect(link.getAttribute('href')).toBe(`${VB}swagger-ui.css`)
    expect(w.document.head.querySelector('style')!.textContent).toBe(overrideCssLiteral(BOOT))
    const script = w.document.head.querySelector('script')!
    expect(script.getAttribute('src')).toBe(`${VB}swagger-ui-bundle.js`)
    expect(script.hasAttribute('crossorigin')).toBe(false)
    expect((w as unknown as { noZensmooth?: unknown }).noZensmooth).toBe(true)
  })

  it.each([
    ['CSP 分隔字元 ;', { vendorBase: 'http://h.test/a;b/vendor/swagger-ui/' }],
    ["引號 '", { vendorBase: "http://h.test/a'b/vendor/swagger-ui/" }],
    ['逗號', { vendorBase: 'http://h.test/a,b/vendor/swagger-ui/' }],
    ['星號', { vendorBase: 'http://h.test/a*b/vendor/swagger-ui/' }],
    ['空白', { vendorBase: 'http://h.test/a b/vendor/swagger-ui/' }],
    ['尾段不符', { vendorBase: 'http://h.test/vendor/swagger-ui' }],
    ['非 http(s)', { vendorBase: 'ftp://h.test/vendor/swagger-ui/' }],
    ['帶帳密', { vendorBase: 'http://u:p@h.test/vendor/swagger-ui/' }],
    ['帶 query', { vendorBase: 'http://h.test/vendor/swagger-ui/?x' }],
    ['非正規形', { vendorBase: 'HTTP://h.test/vendor/swagger-ui/' }],
    ['nonce 太短', { nonce: 'short' }],
    ['nonce 字元集', { nonce: 'abcdefghijklmnop=' }],
    ['theme', { theme: 'blue' }],
  ])('init 欄位不合法（%s）→ error{seq:0}、不注入 vendor', async (_name, over) => {
    const { w } = await bootedChild()
    const port = handshake(w, over)
    expect(headTags(w)).toEqual(['base'])
    expect(port.sent).toHaveLength(1)
    const parsed = parseChildMessage(port.sent[0])
    expect(parsed).toEqual({ type: 'error', seq: NO_RENDER_SEQ, message: 'invalid init' })
  })

  it('vendor bundle onerror → 立即回報 error{seq:0}（握手期 vendor 失敗），不送 ready', async () => {
    const { w } = await bootedChild()
    const port = handshake(w)
    w.document.head.querySelector('script')!.dispatchEvent(new w.Event('error'))
    w.document.head.querySelector('script')!.dispatchEvent(new w.Event('load'))
    expect(port.sent.map(parseChildMessage)).toEqual([
      { type: 'error', seq: NO_RENDER_SEQ, message: 'vendor script failed to load' },
    ])
  })

  it('vendor CSS onerror 也回報 error{seq:0}，且只回報一次', async () => {
    const { w } = await bootedChild()
    const port = handshake(w)
    w.document.head.querySelector('link')!.dispatchEvent(new w.Event('error'))
    w.document.head.querySelector('script')!.dispatchEvent(new w.Event('error'))
    expect(port.sent.map(parseChildMessage)).toEqual([
      { type: 'error', seq: NO_RENDER_SEQ, message: 'vendor stylesheet failed to load' },
    ])
  })

  it('bundle 載入但沒有 SwaggerUIBundle → error{seq:0}', async () => {
    const { w } = await bootedChild()
    const port = handshake(w)
    w.document.head.querySelector('script')!.dispatchEvent(new w.Event('load'))
    expect(port.sent.map(parseChildMessage)).toEqual([
      { type: 'error', seq: NO_RENDER_SEQ, message: 'vendor script did not define SwaggerUIBundle' },
    ])
  })

  it('N-12 init 前的訊息排隊（上限 100），握手後依序先沖出', async () => {
    const { w } = await bootedChild()
    const violation = (directive: string): void => {
      const ev = new w.Event('securitypolicyviolation')
      Object.defineProperty(ev, 'effectiveDirective', { value: directive })
      w.document.dispatchEvent(ev)
    }
    for (let i = 0; i < 150; i++) violation(`d${i}`)
    const port = handshake(w)
    const msgs = port.sent.map(parseChildMessage)
    expect(msgs).toHaveLength(100)
    expect(msgs[0]).toEqual({ type: 'csp-violation', directive: 'd0' })
    expect(msgs[99]).toEqual({ type: 'csp-violation', directive: 'd99' })
    // 握手後直接送出（不再排隊）
    violation('after')
    expect(port.sent.map(parseChildMessage).at(-1)).toEqual({ type: 'csp-violation', directive: 'after' })
  })

  it('init.theme 立即套用；port 上的 theme 訊息切換 html.dark-mode', async () => {
    const { w } = await bootedChild()
    const port = handshake(w, { theme: 'dark' })
    const cls = w.document.documentElement.classList
    expect(cls.contains('dark-mode')).toBe(true)
    port.onmessage!({ data: { type: 'theme', mode: 'light' } })
    expect(cls.contains('dark-mode')).toBe(false)
    port.onmessage!({ data: { type: 'theme', mode: 'dark' } })
    expect(cls.contains('dark-mode')).toBe(true)
    port.onmessage!({ data: { type: 'theme', mode: 'sepia' } })
    expect(cls.contains('dark-mode')).toBe(true)
  })
})

// ── 渲染（假 Swagger UI） ───────────────────────────────────────────────

interface FakeUi {
  readonly calls: Array<[string, unknown]>
  configs: Record<string, unknown>[]
  tags: Record<string, number>
  errors: number
}

function installFakeSwagger(w: Win): FakeUi {
  const state: FakeUi = { calls: [], configs: [], tags: { pets: 4, admin: 2, default: 1 }, errors: 0 }
  const list = (n: number) => ({ size: n })
  ;(w as unknown as { SwaggerUIBundle: unknown }).SwaggerUIBundle = (cfg: Record<string, unknown>) => {
    state.configs.push(cfg)
    const root = cfg.domNode as HTMLElement
    return {
      specActions: {
        updateUrl: (u: string) => state.calls.push(['updateUrl', u]),
        updateLoadingStatus: (s: string) => state.calls.push(['updateLoadingStatus', s]),
        updateSpec: (text: string) => {
          state.calls.push(['updateSpec', text])
          root.appendChild(w.document.createElement('section'))
        },
        updateJsonSpec: (obj: unknown) => {
          state.calls.push(['updateJsonSpec', obj])
          root.appendChild(w.document.createElement('section'))
        },
      },
      specSelectors: {
        taggedOperations: () => ({
          forEach(fn: (v: unknown) => unknown) {
            for (const n of Object.values(state.tags)) fn({ get: (k: string) => (k === 'operations' ? list(n) : undefined) })
          },
        }),
      },
      errSelectors: { allErrors: () => list(state.errors) },
      errActions: {
        clearBy: (f: () => boolean) => {
          state.calls.push(['clearBy', f()])
          state.errors = 0
        },
      },
    }
  }
  return state
}

async function readyChild(): Promise<{ w: Win; port: FakePort; ui: FakeUi }> {
  const { w } = await bootedChild()
  const port = handshake(w)
  const ui = installFakeSwagger(w)
  w.document.head.querySelector('script')!.dispatchEvent(new w.Event('load'))
  return { w, port, ui }
}

async function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v !== undefined) return v
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout')
    await sleep(20)
  }
}

function renderedFor(port: FakePort, seq: number) {
  return () =>
    port.sent.map(parseChildMessage).find((m) => m !== null && m.type === 'rendered' && m.seq === seq) ?? undefined
}

describe('渲染流程（假 Swagger UI；真實渲染由瀏覽器實測證明）', () => {
  it('onload → ready{nonce}；鎖定設定與 requestInterceptor 一律拒絕', async () => {
    const { port, ui } = await readyChild()
    expect(port.sent.map(parseChildMessage)).toEqual([{ type: 'ready', nonce: NONCE }])
    expect(ui.configs).toEqual([]) // 實例在第一則 render 才建立
    port.onmessage!({ data: { type: 'render', seq: 1, specJson: '{"openapi":"3.0.3"}' } })
    expect(ui.configs).toHaveLength(1)
    const cfg = ui.configs[0]!
    expect(cfg).toMatchObject({
      validatorUrl: null,
      supportedSubmitMethods: [],
      tryItOutEnabled: false,
      queryConfigEnabled: false,
      deepLinking: false,
      persistAuthorization: false,
      docExpansion: 'list',
    })
    expect(cfg).not.toHaveProperty('spec')
    expect(cfg).not.toHaveProperty('url')
    // 先確認攔截器存在：少了這行，屬性不見時呼叫 undefined 的 TypeError 也會讓下一行通過
    expect(cfg.requestInterceptor).toBeTypeOf('function')
    expect(() => (cfg.requestInterceptor as () => unknown)()).toThrow('request blocked by preview')
    const plugin = (cfg.plugins as Array<() => { wrapComponents: Record<string, () => () => unknown> }>)[0]!()
    expect(Object.keys(plugin.wrapComponents).sort()).toEqual([
      'AuthorizeBtnContainer',
      'authorizationPopup',
      'authorizeBtn',
      'authorizeOperationBtn',
    ])
    for (const wrap of Object.values(plugin.wrapComponents)) expect(wrap()()).toBeNull()
  })

  it('首渲 updateSpec(jsonText)、之後 updateJsonSpec(JSON.parse)；rendered 帶依 tag 加總的 operationCount', async () => {
    const { port, ui } = await readyChild()
    port.onmessage!({ data: { type: 'render', seq: 1, specJson: '{"a":1}' } })
    const r1 = await waitFor(renderedFor(port, 1))
    expect(r1).toEqual({ type: 'rendered', seq: 1, operationCount: 7, hasErrors: false, blocked: 0 })
    ui.errors = 2
    ui.tags = { a: 1 }
    port.onmessage!({ data: { type: 'render', seq: 2, specJson: '{"b":2}' } })
    const r2 = await waitFor(renderedFor(port, 2))
    expect(r2).toMatchObject({ seq: 2, operationCount: 1, hasErrors: false })
    expect(ui.calls).toEqual([
      ['updateUrl', ''],
      ['updateLoadingStatus', 'success'],
      ['updateSpec', '{"a":1}'],
      ['clearBy', false],
      ['updateJsonSpec', { b: 2 }],
    ])
  })

  it('單格合併：渲染中收到多則 render，只渲染最新一則', async () => {
    const { port, ui } = await readyChild()
    for (const seq of [1, 2, 3, 4]) port.onmessage!({ data: { type: 'render', seq, specJson: `{"s":${seq}}` } })
    await waitFor(renderedFor(port, 4))
    const seqs = port.sent.map(parseChildMessage).filter((m) => m?.type === 'rendered').map((m) => (m as { seq: number }).seq)
    expect(seqs).toEqual([1, 4])
    expect(ui.calls.filter((c) => c[0] === 'updateJsonSpec').map((c) => c[1])).toEqual([{ s: 4 }])
  })

  it('🟡-4 完成靜默窗：updateSpec 後 DOM 持續突變約 250 ms，rendered 在（送出前）最後一次突變 ≥ 100 ms 後才送出', async () => {
    const { w, port } = await readyChild()
    const perf = w.performance // 與 bootstrap 同一個 realm 的時鐘
    const QUIET = 100
    const BURST_MS = 250
    const mutations: number[] = []
    let burstDone = false
    let sentAt: number | null = null
    const post = port.postMessage.bind(port)
    port.postMessage = (m: unknown) => {
      if (sentAt === null && (m as { type?: unknown }).type === 'rendered') sentAt = perf.now()
      post(m)
    }
    // 包裝假 Swagger UI：首渲 updateSpec 之後每 20 ms 在 domNode 下突變一次，持續 BURST_MS
    const host = w as unknown as { SwaggerUIBundle: (cfg: Record<string, unknown>) => { specActions: Record<string, (x: unknown) => void> } }
    const makeUi = host.SwaggerUIBundle
    host.SwaggerUIBundle = (cfg) => {
      const inst = makeUi(cfg)
      const root = cfg.domNode as HTMLElement
      const updateSpec = inst.specActions.updateSpec!
      inst.specActions.updateSpec = (text) => {
        updateSpec(text)
        const t0 = perf.now()
        const tick = (): void => {
          root.appendChild(w.document.createElement('div'))
          root.lastElementChild!.setAttribute('data-n', String(mutations.length))
          mutations.push(perf.now()) // 突變之後才取時間：bootstrap 的 MO 回呼只會更晚
          if (perf.now() - t0 < BURST_MS) setTimeout(tick, 20)
          else burstDone = true
        }
        tick()
      }
      return inst
    }

    port.onmessage!({ data: { type: 'render', seq: 1, specJson: '{"a":1}' } })
    const r = await waitFor(renderedFor(port, 1))
    await waitFor(() => (burstDone ? true : undefined))
    expect(r).toMatchObject({ type: 'rendered', seq: 1 })
    expect(sentAt).not.toBeNull()
    const sent = sentAt!
    expect(mutations.length).toBeGreaterThanOrEqual(5)
    const before = mutations.filter((t) => t <= sent)
    expect(before.length).toBeGreaterThan(0)
    // 決定性：送出前最後一次突變之後，至少靜默了 QUIET ms
    expect(sent - before.at(-1)!).toBeGreaterThanOrEqual(QUIET)
    // 正常排程（突變間隔都 < QUIET）時，rendered 不會在突變還持續時送出
    const gaps = mutations.slice(1).map((t, i) => t - mutations[i]!)
    if (gaps.every((g) => g < QUIET)) {
      expect(before).toHaveLength(mutations.length)
      expect(sent - mutations.at(-1)!).toBeGreaterThanOrEqual(QUIET)
    }
  })

  it('N-12 operationCount 夾在 OPERATION_COUNT_MAX（各 tag 加總後才夾）', async () => {
    const { port, ui } = await readyChild()
    ui.tags = { a: 60_000, b: 60_000 }
    port.onmessage!({ data: { type: 'render', seq: 1, specJson: '{"a":1}' } })
    const r1 = await waitFor(renderedFor(port, 1))
    expect(r1).toMatchObject({ seq: 1, operationCount: OPERATION_COUNT_MAX })
    ui.tags = { a: 150_000 }
    port.onmessage!({ data: { type: 'render', seq: 2, specJson: '{"a":2}' } })
    const r2 = await waitFor(renderedFor(port, 2))
    expect(r2).toMatchObject({ seq: 2, operationCount: OPERATION_COUNT_MAX })
    ui.tags = { a: OPERATION_COUNT_MAX - 1 }
    port.onmessage!({ data: { type: 'render', seq: 3, specJson: '{"a":3}' } })
    const r3 = await waitFor(renderedFor(port, 3))
    expect(r3).toMatchObject({ seq: 3, operationCount: OPERATION_COUNT_MAX - 1 })
  })

  it('不合形狀的 render 被忽略；dispatch 擲錯回 error{seq}', async () => {
    const { port } = await readyChild()
    for (const data of [
      { type: 'render', seq: 0, specJson: '{}' },
      { type: 'render', seq: 1.5, specJson: '{}' },
      { type: 'render', seq: 1, specJson: {} },
      null,
      'render',
    ]) port.onmessage!({ data })
    expect(port.sent).toHaveLength(1) // 只有 ready
    port.onmessage!({ data: { type: 'render', seq: 1, specJson: '{}' } })
    await waitFor(renderedFor(port, 1))
    port.onmessage!({ data: { type: 'render', seq: 2, specJson: 'not json' } })
    const err = port.sent.map(parseChildMessage).find((m) => m?.type === 'error')
    expect(err).toMatchObject({ type: 'error', seq: 2 })
  })
})

// ── 連結 ──────────────────────────────────────────────────────────────────

describe('連結：capture 攔截＋target 全改寫', () => {
  it('click／中鍵 auxclick 一律 preventDefault 並轉送 getAttribute(href) 原文；右鍵不轉送', async () => {
    const { w } = await bootedChild()
    const port = handshake(w)
    port.sent.length = 0
    w.document.body.innerHTML =
      '<p><a id="a" href="https://x.test/p?q=1"><span id="inner">x</span></a></p>' +
      '<a id="rel" href="./rel">rel</a><a id="nohref">n</a>'
    const click = (id: string, type = 'click', button = 0, mods: MouseEventInit = {}) => {
      const ev = new w.MouseEvent(type, { bubbles: true, cancelable: true, button, ...mods })
      w.document.getElementById(id)!.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    expect(click('inner')).toBe(true)
    expect(click('a', 'click', 0, { ctrlKey: true })).toBe(true)
    expect(click('a', 'click', 0, { shiftKey: true })).toBe(true)
    expect(click('a', 'auxclick', 1)).toBe(true)
    expect(click('a', 'auxclick', 2)).toBe(false)
    expect(click('rel')).toBe(true)
    expect(click('nohref')).toBe(false)
    expect(port.sent.map(parseChildMessage)).toEqual([
      { type: 'open-link', url: 'https://x.test/p?q=1' },
      { type: 'open-link', url: 'https://x.test/p?q=1' },
      { type: 'open-link', url: 'https://x.test/p?q=1' },
      { type: 'open-link', url: 'https://x.test/p?q=1' },
      { type: 'open-link', url: './rel' },
    ])
  })

  it('MutationObserver 把所有 a／area（含沒寫 target、_self、SVG a）改寫為 _blank', async () => {
    const { w } = await bootedChild()
    w.document.body.innerHTML =
      '<a href="https://x.test/1">1</a><a href="https://x.test/2" target="_self">2</a>' +
      '<map name="m"><area href="https://x.test/3" target="_top"></map>' +
      '<svg><a href="https://x.test/4"><text>4</text></a></svg>'
    await sleep(0)
    const links = [...w.document.querySelectorAll('a,area')]
    expect(links).toHaveLength(4)
    expect(links.some((a) => a.namespaceURI === 'http://www.w3.org/2000/svg')).toBe(true)
    for (const a of links) expect(a.getAttribute('target')).toBe('_blank')
    links[0]!.setAttribute('target', '_parent')
    await sleep(0)
    expect(links[0]!.getAttribute('target')).toBe('_blank')
  })
})
