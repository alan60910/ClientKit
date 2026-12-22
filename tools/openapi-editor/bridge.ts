/**
 * openapi-editor 預覽 bridge（sprint 19 T3.5；PLAN r4.1〈Bridge 協定（單一狀態機）〉
 * 〈預覽文件（`srcdoc`）〉〈M3 交接〉2–4）。
 *
 * ── 職責切分 ──
 * 狀態機只有一個：`state.ts` 的 reducer（creating／handshaking／idle／rendering／dead、
 * 待送一格、poisoned seq、自動 rebuild 額度、時限值）。本檔只是**執行者**：
 * - 把 reducer 的 bridge 效果（`BridgeEffect`）落到 DOM／port／計時器；
 * - 把 iframe 端的事實（load 次數、經 port 驗證後的訊息、計時器到點）以 `StateEvent`
 *   回送 `ctx.dispatch`。
 * 因此本檔**不持有待送 spec、不自行重送**：`send-render` 只在目前 iframe 已 `ready` 時
 * 送出，否則丟棄（reducer 只在 idle／rendering 才發 `send-render`，待送格由它的
 * `lastRenderable`＋`pump` 擔任）。iframe 拆除後任何殘留都隨實例消失，所以 poisoned seq
 * 不可能經 bridge 被重送。時限數值（握手 10 s、watchdog 15 s）也只在 reducer／types.ts，
 * 本檔只照 `arm-*{deadline}` 排計時器。
 *
 * ── 唯一 iframe 工廠（`build`）──
 * 建構序（S1a 唯一正確序）：`createElement('iframe')` → `sandbox`（恰為 `allow-scripts`）
 * 與 `title` → `srcdoc` → `load` listener → `mount.append`。四條建立路徑（`start()` 首建、
 * load#2 後 reducer 發的 `rebuild-iframe`、watchdog 致死後的 `rebuild-iframe`、使用者
 * 「重新載入預覽」＝`rebuild-requested` → `rebuild-iframe`）都只呼叫 `build`。
 * iframe 插入後不移動；拆除只移除自己建立的 iframe。
 *
 * ── DOM 擁有權（`BridgeContext` JSDoc）──
 * 只碰 `ctx.mount` 的子節點（只 append／remove 自己的 iframe）；不碰 host、overlay、
 * placeholder，不移動 mount。placeholder 的顯示由 style.css 以 `:has()` 判定。
 *
 * ── 握手 ──
 * load#1：產生 nonce（`crypto.getRandomValues` 24 bytes → base64url 32 字元，再經
 * `makeInit` 以 `isValidNonce` 驗證）、建 `MessageChannel`、先掛 `port1.onmessage`，再
 * `contentWindow.postMessage(init, '*', [port2])`（唯一一次 `'*'`；內容只有 nonce、
 * vendorBase、theme），之後 dispatch `iframe-loaded`。
 * **只信任 port1**：本檔從不在 window 上監聽 `message`（iframe 是 opaque origin，window
 * 訊息無從驗證來源）。port 訊息一律先過 `parseChildMessage`；不合形狀即丟、不 dispatch。
 * `ready` 只接受 nonce 相符的第一則（`ready` 只代表 vendor 已載入，r4）。
 *
 * ── load#2 ──
 * 任何後續 `load`（iframe 被導航）：**先**在本地關 port（`onmessage = null`＋`close()`）、
 * 移除 listener、拆除 iframe，**再** dispatch `iframe-navigated`；之後 reducer 決定自動
 * rebuild（→ `rebuild-iframe`）或 dead（→ `teardown-iframe`，冪等）。
 *
 * ── 預覽文件無法組出（`previewDocForPage` 回 `ok:false`）──
 * 不建立 iframe，dispatch `preview-unavailable`（T3.6；state.ts 決策 14）：dead(unavailable)
 * ＋alert（文案不叫使用者重新載入）、不 poison、不自動 rebuild。原本（T3.5）借用
 * `iframe-loaded`＋`iframe-error{seq:0}` 的 vendor-error 路徑，但其警示叫使用者「重新載入
 * 預覽」而重載無效；且 `error{seq:0}` 也可能由 iframe 經 port 送出，無法以訊息文字區分，
 * 所以改為只有本工廠能送出的專屬事件。手動重新載入若仍被觸發，會再走一次同樣路徑（結果
 * 決定於頁面網址，不會變）。
 *
 * ── 主題（R10，PLAN〈M3 交接〉3）──
 * `src/theme.ts` 沒有訂閱 API（只有 toggle／storage／matchMedia 各自的 wiring），所以本檔
 * 不自行訂閱：`init.theme` 取 `setTheme` 最後設定的值，未設定過則讀 `getTheme()`（預設讀
 * `<html data-theme>`，沒有則 `prefers-color-scheme`——與頁面實際呈現一致）；站台主題
 * 變更時由接線端（T3.6）呼叫 `setTheme(mode)`，已交 port 的 iframe 即收到 `theme{mode}`
 * （同值不重送）。
 *
 * ── `open-link`／`csp-violation` ──
 * 先同步呼叫 `onOpenLink`／`onCspViolation`（使用者啟動有時效，開窗須在 port 訊息的同一
 * task 內），再 dispatch `iframe-message`（重置 watchdog）。`onOpenLink` 收到的已是
 * `validateExternalUrl` 通過的正規化 href；驗證失敗（相對路徑、`#…` 片段、非 http(s)／
 * mailto）一律忽略，不呼叫回呼（PLAN〈Bridge 協定〉連結）。是否真的開窗由主頁
 * `link-opener.ts` 決定；本檔另提供 `isPreviewFocused()`（主頁 activeElement 是否為目前
 * iframe，review r3 🟡-1）供其判斷手勢來源。
 */
import type { BridgeContext, BridgeEffect, PreviewBridge, PreviewBridgeFactory } from './app.js'
import {
  makeInit,
  makeRender,
  makeTheme,
  parseChildMessage,
  validateExternalUrl,
  type ParentPortMessage,
  type ThemeMode,
} from './bridge-protocol.js'
import { previewDocForPage, type PreviewDocResult } from './preview-doc.js'

/** iframe 的可及名稱（PLAN〈架構與資料流〉圖：`title="API 文件預覽"`；U7 本專案照管）。 */
export const IFRAME_TITLE = 'API 文件預覽'
/** sandbox token 集合恰為此值（不得有 `allow-same-origin`／`allow-popups` 等）。 */
export const IFRAME_SANDBOX = 'allow-scripts'
/** nonce 原始位元組數（base64url 後 32 字元，落在 `NONCE_MIN`–`NONCE_MAX`）。 */
export const NONCE_BYTES = 24

/** 主頁端 port（`MessagePort` 的子集；測試注入假 port）。 */
export interface BridgePort {
  onmessage: ((ev: MessageEvent) => void) | null
  postMessage(message: ParentPortMessage): void
  close(): void
}

export interface BridgeChannel {
  readonly port1: BridgePort
  /** 轉移給 iframe 的一端。 */
  readonly port2: Transferable
}

export interface PreviewBridgeDeps {
  /** 推導 vendorBase 的頁面網址；預設 `ctx.document.location.href`。 */
  pageHref?: () => string
  /** 預設 `previewDocForPage`（測試可注入）。 */
  previewDoc?: (pageHref: string) => PreviewDocResult
  /** `init.theme` 的來源（`setTheme` 未呼叫過時）；預設讀 `<html data-theme>`，否則 `prefers-color-scheme`。 */
  getTheme?: () => ThemeMode
  /** 預設 `new MessageChannel()`。 */
  createChannel?: () => BridgeChannel
  /** 填亂數；預設 `crypto.getRandomValues`。 */
  getRandomValues?: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array
  /** iframe 要求開外部連結（已經 `validateExternalUrl`）。在 port 訊息處理中同步呼叫。 */
  onOpenLink?: (href: string) => void
  /** iframe 回報的 CSP 違規指令（已截斷至 `DIRECTIVE_MAX`）。 */
  onCspViolation?: (directive: string) => void
}

export interface PreviewBridgeController {
  /** 交給 `boot({ bridge })`。同一個 controller 同時只應有一個活著的 bridge。 */
  readonly factory: PreviewBridgeFactory
  /**
   * 站台主題變更時呼叫：記為之後 `init.theme` 的值；目前 iframe 已交 port 且上次送出的
   * 主題不同時，經 port 送 `theme{mode}`。bridge 尚未建立時只記值。
   */
  setTheme(mode: ThemeMode): void
  /**
   * 主頁焦點是否在**目前**的預覽 iframe（`ctx.document.activeElement === current.iframe`；
   * review r3 🟡-1）。沒有活著的 bridge、沒有 iframe、iframe 已拆除或讀取擲錯 → false。
   * 交給 `boot({ isPreviewFocused })`，由 `link-opener.ts` 在開窗前判斷手勢是否來自預覽。
   */
  isPreviewFocused(): boolean
}

/** 讀頁面實際呈現的主題：`<html data-theme>` 優先，否則 `prefers-color-scheme`，皆不可得即淺色。 */
export function siteThemeOf(doc: Document): ThemeMode {
  const attr = doc.documentElement.getAttribute('data-theme')
  if (attr === 'dark' || attr === 'light') return attr
  try {
    return doc.defaultView?.matchMedia('(prefers-color-scheme: dark)').matches === true ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/** base64url（無 padding）。 */
function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 一個 iframe 實例（工廠每次建立一個；拆除後永不復用）。 */
interface Instance {
  readonly iframe: HTMLIFrameElement
  readonly onLoad: () => void
  loads: number
  port: BridgePort | null
  nonce: string | null
  ready: boolean
  sentTheme: ThemeMode | null
  closed: boolean
}

export function createPreviewBridge(deps: PreviewBridgeDeps = {}): PreviewBridgeController {
  let themeOverride: ThemeMode | null = null
  let active: { setTheme(mode: ThemeMode): void; isPreviewFocused(): boolean } | null = null

  const factory = (ctx: BridgeContext): PreviewBridge => {
    const pageHref = deps.pageHref ?? ((): string => ctx.document.location.href)
    const previewDoc = deps.previewDoc ?? previewDocForPage
    const getTheme = deps.getTheme ?? ((): ThemeMode => siteThemeOf(ctx.document))
    const createChannel = deps.createChannel ?? ((): BridgeChannel => new MessageChannel())
    const fillRandom =
      deps.getRandomValues ??
      ((b: Uint8Array<ArrayBuffer>): Uint8Array => {
        crypto.getRandomValues(b)
        return b
      })

    let current: Instance | null = null
    let disposed = false
    let docResult: PreviewDocResult | null = null
    let watchdogTimer: unknown = null
    let handshakeTimer: unknown = null

    const themeNow = (): ThemeMode => themeOverride ?? getTheme()

    function makeNonce(): string {
      return base64url(fillRandom(new Uint8Array(NONCE_BYTES)))
    }

    function send(inst: Instance, msg: ParentPortMessage): void {
      if (inst.closed || inst.port === null) return
      try {
        inst.port.postMessage(msg)
      } catch {
        // port 已失效：交給 watchdog／握手逾時收尾。
      }
    }

    /** 冪等：關 port、移除 listener、拆除 iframe（只移除自己建立、仍掛在 mount 下的節點）。 */
    function teardown(inst: Instance): void {
      if (inst.closed) return
      inst.closed = true
      inst.iframe.removeEventListener('load', inst.onLoad)
      if (inst.port !== null) {
        inst.port.onmessage = null
        try {
          inst.port.close()
        } catch {
          // 已關閉
        }
        inst.port = null
      }
      if (inst.iframe.parentNode === ctx.mount) ctx.mount.removeChild(inst.iframe)
      if (current === inst) current = null
    }

    function onPortMessage(inst: Instance, ev: MessageEvent): void {
      if (inst.closed || inst !== current) return
      const msg = parseChildMessage(ev.data)
      if (msg === null) return
      const now = ctx.now()
      switch (msg.type) {
        case 'ready':
          if (inst.ready || msg.nonce !== inst.nonce) return
          inst.ready = true
          ctx.dispatch({ type: 'bridge-ready', now })
          return
        case 'rendered':
          ctx.dispatch({
            type: 'rendered',
            seq: msg.seq,
            operationCount: msg.operationCount,
            hasErrors: msg.hasErrors,
            blocked: msg.blocked,
            now,
          })
          return
        case 'error':
          ctx.dispatch({ type: 'iframe-error', seq: msg.seq, message: msg.message, now })
          return
        case 'open-link': {
          const href = validateExternalUrl(msg.url)
          if (href !== null) deps.onOpenLink?.(href)
          ctx.dispatch({ type: 'iframe-message', now })
          return
        }
        case 'csp-violation':
          deps.onCspViolation?.(msg.directive)
          ctx.dispatch({ type: 'iframe-message', now })
          return
      }
    }

    function handshake(inst: Instance, vendorBase: string): void {
      const channel = createChannel()
      const port = channel.port1
      inst.port = port
      port.onmessage = (ev: MessageEvent): void => onPortMessage(inst, ev)
      const nonce = makeNonce()
      const theme = themeNow()
      const init = makeInit(nonce, vendorBase, theme)
      inst.nonce = nonce
      inst.sentTheme = theme
      try {
        inst.iframe.contentWindow?.postMessage(init, '*', [channel.port2])
      } catch {
        // 送不出去：iframe 永遠不會 ready，由握手逾時進 dead。
      }
    }

    function onLoad(inst: Instance): void {
      if (inst.closed || inst !== current) return
      inst.loads += 1
      if (inst.loads === 1) {
        if (docResult !== null && docResult.ok) handshake(inst, docResult.vendorBase)
        ctx.dispatch({ type: 'iframe-loaded', now: ctx.now() })
        return
      }
      // load#2 以上：iframe 被導航。先在本地關 port 與拆除，再告知 reducer。
      teardown(inst)
      ctx.dispatch({ type: 'iframe-navigated' })
    }

    /** 唯一的 iframe 工廠（四條建立路徑共用）。 */
    function build(): void {
      if (disposed) return
      if (current !== null) teardown(current)
      docResult ??= previewDoc(pageHref())
      if (!docResult.ok) {
        ctx.dispatch({ type: 'preview-unavailable' })
        return
      }
      const iframe = ctx.document.createElement('iframe')
      iframe.setAttribute('sandbox', IFRAME_SANDBOX)
      iframe.setAttribute('title', IFRAME_TITLE)
      iframe.srcdoc = docResult.srcdoc
      const inst: Instance = {
        iframe,
        onLoad: () => onLoad(inst),
        loads: 0,
        port: null,
        nonce: null,
        ready: false,
        sentTheme: null,
        closed: false,
      }
      iframe.addEventListener('load', inst.onLoad)
      current = inst
      ctx.mount.append(iframe)
    }

    function clearWatchdog(): void {
      if (watchdogTimer !== null) ctx.clearTimeout(watchdogTimer)
      watchdogTimer = null
    }

    function clearHandshake(): void {
      if (handshakeTimer !== null) ctx.clearTimeout(handshakeTimer)
      handshakeTimer = null
    }

    function delayUntil(deadline: number): number {
      return Math.max(0, deadline - ctx.now())
    }

    function handle(effect: BridgeEffect): void {
      if (disposed) return
      switch (effect.type) {
        case 'send-render':
          if (current !== null && current.ready) send(current, makeRender(effect.seq, effect.specJson))
          return
        case 'rebuild-iframe':
          build()
          return
        case 'teardown-iframe':
          if (current !== null) teardown(current)
          return
        case 'arm-watchdog':
          clearWatchdog()
          watchdogTimer = ctx.setTimeout(() => {
            watchdogTimer = null
            ctx.dispatch({ type: 'watchdog-check', now: ctx.now() })
          }, delayUntil(effect.deadline))
          return
        case 'disarm-watchdog':
          clearWatchdog()
          return
        case 'arm-handshake':
          clearHandshake()
          handshakeTimer = ctx.setTimeout(() => {
            handshakeTimer = null
            ctx.dispatch({ type: 'handshake-check', now: ctx.now() })
          }, delayUntil(effect.deadline))
          return
        case 'disarm-handshake':
          clearHandshake()
          return
        default: {
          const unhandled: never = effect
          void unhandled
        }
      }
    }

    const self = {
      setTheme(mode: ThemeMode): void {
        const inst = current
        if (disposed || inst === null || inst.closed || inst.port === null) return
        if (inst.sentTheme === mode) return
        inst.sentTheme = mode
        send(inst, makeTheme(mode))
      },
      isPreviewFocused(): boolean {
        const inst = current
        if (disposed || inst === null || inst.closed) return false
        try {
          return ctx.document.activeElement === inst.iframe
        } catch {
          return false
        }
      },
    }
    active = self

    return {
      start(): void {
        build()
      },
      handle,
      dispose(): void {
        if (disposed) return
        disposed = true
        if (current !== null) teardown(current)
        clearWatchdog()
        clearHandshake()
        if (active === self) active = null
      },
    }
  }

  return {
    factory,
    setTheme(mode: ThemeMode): void {
      makeTheme(mode) // 驗值（不合法即擲錯，與 builder 一致）
      themeOverride = mode
      active?.setTheme(mode)
    },
    isPreviewFocused(): boolean {
      return active?.isPreviewFocused() === true
    },
  }
}
