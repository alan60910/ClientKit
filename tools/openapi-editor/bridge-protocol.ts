/**
 * openapi-editor bridge 協定：主頁 ⇄ 預覽 iframe 的訊息型別、builder 與
 * 嚴格形狀驗證（純邏輯，不碰 DOM；只用 `URL` 全域）。
 *
 * 通道：
 * - 主頁 → iframe，一次：`contentWindow.postMessage(init, '*', [port2])`。
 * - 主頁 → iframe，經 port：`render{seq, specJson}`（規格一律為 JSON 字串，
 *   R11）、`theme{mode}`。
 * - iframe → 主頁，經 port：`ready`／`rendered`／`error`／`open-link`／
 *   `csp-violation`。**一律視為不可信**（規格內容可能已攻陷 iframe），
 *   進主頁前必須經 `parseChildMessage`。
 *
 * `parseChildMessage` 規則：
 * - 只接受一般物件（原型為 null 或某個 realm 的 `Object.prototype`）；陣列、
 *   類別實例、Date／Map、原始值、函式一律拒絕。
 * - 欄位只讀**自有資料屬性**（`Object.getOwnPropertyDescriptor`），accessor
 *   直接拒絕、**不呼叫 getter**；原型鏈上的欄位不算。整段包 try/catch，
 *   Proxy trap 擲錯也只回 null。
 * - `type` 白名單以 `switch` 分派（不查表，避免 `constructor`／`__proto__`
 *   之類鍵命中原型）。
 * - 未知的多餘欄位**忽略**；合法時回傳只含已知欄位的新物件，絕不回傳輸入。
 * - 本函式無狀態：`ready.nonce` 只驗形狀，是否等於本次握手的 nonce 由
 *   bridge 比對；`open-link.url` 只驗型別與長度，開窗前另經
 *   `validateExternalUrl`。
 *
 * 注意：`preview-bootstrap.js` 無法 import 本檔（純 JS、`?raw` 嵌入），
 * 其中 nonce／vendorBase 規則須與此處常數手動對齊。
 */

export type ThemeMode = 'light' | 'dark'

/** 主頁 → iframe 的握手訊息（只經 `postMessage(…, '*', [port2])` 送一次）。 */
export interface ParentInit {
  readonly type: 'init'
  readonly nonce: string
  readonly vendorBase: string
  readonly theme: ThemeMode
}

export interface RenderMessage {
  readonly type: 'render'
  readonly seq: number
  /** 規格的 JSON 字串（R11：不傳物件）。 */
  readonly specJson: string
}

export interface ThemeMessage {
  readonly type: 'theme'
  readonly mode: ThemeMode
}

/** 主頁 → iframe 經 port 的訊息。 */
export type ParentPortMessage = RenderMessage | ThemeMessage

export interface ReadyMessage {
  readonly type: 'ready'
  readonly nonce: string
}

export interface RenderedMessage {
  readonly type: 'rendered'
  readonly seq: number
  readonly operationCount: number
  readonly hasErrors: boolean
  readonly blocked: number
}

export interface ErrorMessage {
  readonly type: 'error'
  /** 對應的 render seq；`NO_RENDER_SEQ`（0）＝不屬於任何 render（握手期 vendor 載入失敗）。 */
  readonly seq: number
  /** 已截斷至 `MESSAGE_MAX`、控制與 bidi 字元換成空白（單行）；主頁顯示一律 `textContent`。 */
  readonly message: string
}

export interface OpenLinkMessage {
  readonly type: 'open-link'
  /** `getAttribute('href')` 原文，未驗證——開窗前須經 `validateExternalUrl`。 */
  readonly url: string
}

export interface CspViolationMessage {
  readonly type: 'csp-violation'
  /** 已截斷至 `DIRECTIVE_MAX`。 */
  readonly directive: string
}

/** iframe → 主頁經 port 的訊息（經 `parseChildMessage` 驗證後）。 */
export type ChildMessage =
  | ReadyMessage
  | RenderedMessage
  | ErrorMessage
  | OpenLinkMessage
  | CspViolationMessage

/** `error.message` 上限（UTF-16 code unit；超過即截斷，不拒絕）。 */
export const MESSAGE_MAX = 500
/** `rendered.operationCount` 上限（含）。 */
export const OPERATION_COUNT_MAX = 100000
/** `rendered.blocked` 上限（含）。 */
export const BLOCKED_MAX = 100000
/** `open-link.url` 與 `validateExternalUrl` 輸入的長度上限（超過即拒絕，不截斷）；亦為 vendorBase 長度上限。 */
export const URL_MAX = 8192
/** `csp-violation.directive` 上限（超過即截斷）。 */
export const DIRECTIVE_MAX = 100
/** nonce 長度下限／上限；字元集為 base64url `[A-Za-z0-9_-]`。 */
export const NONCE_MIN = 16
export const NONCE_MAX = 128
/** `error.seq` 專用：錯誤不屬於任何 render（例如握手期 vendor `onerror`）。 */
export const NO_RENDER_SEQ = 0

const NONCE_RE = /^[A-Za-z0-9_-]+$/
const VENDOR_SUFFIX = '/vendor/swagger-ui/'
const EXTERNAL_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:'])

/** nonce 形狀：16–128 個 `[A-Za-z0-9_-]` 字元。 */
export function isValidNonce(n: unknown): n is string {
  return (
    typeof n === 'string' && n.length >= NONCE_MIN && n.length <= NONCE_MAX && NONCE_RE.test(n)
  )
}

/**
 * vendorBase：絕對 `http:`／`https:` URL，pathname 以 `/vendor/swagger-ui/`
 * 結尾，無帳密、無 query、無 hash（含空的 `?`／`#`），且必須是正規形
 * （`new URL(s).href === s`——`vendorAssetUrl` 回傳的正是 `.href`；前導空白、
 * 大寫 scheme、反斜線、dot-segment、tab 等都因此被拒）。
 *
 * 不含 CSP 字元集檢查（`;`／`'`／`,` 等）——那是 `preview-doc.ts` 組 `<V>`
 * 時的白名單職責。
 */
export function isValidVendorBase(s: unknown): s is string {
  if (typeof s !== 'string' || s.length === 0 || s.length > URL_MAX) return false
  if (s.includes('?') || s.includes('#')) return false
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return false
  }
  return (
    (u.protocol === 'http:' || u.protocol === 'https:') &&
    u.username === '' &&
    u.password === '' &&
    u.search === '' &&
    u.hash === '' &&
    u.href === s &&
    u.pathname.endsWith(VENDOR_SUFFIX)
  )
}

function isThemeMode(v: unknown): v is ThemeMode {
  return v === 'light' || v === 'dark'
}

/** render／rendered 的 seq：正的安全整數。 */
function isSeq(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

function isIntInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max
}

/** 截斷至 `max` 個 UTF-16 code unit；切點落在 surrogate pair 中間時一併捨棄高位。 */
function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  let out = s.slice(0, max)
  const last = out.charCodeAt(out.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  return out
}

/** 控制字元（含換行）、行／段分隔、bidi 控制字元。 */
const UNPRINTABLE_RUN = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu

/**
 * 不可信訊息 → 單行純文字。狀態列以換行分隔各槽位，訊息若能帶換行，被攻陷的 iframe 就能
 * 偽造出看似本工具自己的狀態行；bidi 控制字元則會打亂顯示順序。先截斷再替換，成本有上限。
 */
function singleLine(s: string, max: number): string {
  return truncate(s, max).replace(UNPRINTABLE_RUN, ' ')
}

// ── builders（自家程式碼：輸入不合法即擲錯） ─────────────────────────────

export function makeInit(nonce: string, vendorBase: string, theme: ThemeMode): ParentInit {
  if (!isValidNonce(nonce)) throw new Error('makeInit: nonce 不合法')
  if (!isValidVendorBase(vendorBase)) throw new Error(`makeInit: vendorBase 不合法（${String(vendorBase)}）`)
  if (!isThemeMode(theme)) throw new Error(`makeInit: theme 不合法（${String(theme)}）`)
  return { type: 'init', nonce, vendorBase, theme }
}

export function makeRender(seq: number, specJson: string): RenderMessage {
  if (!isSeq(seq)) throw new Error(`makeRender: seq 須為正的安全整數（${String(seq)}）`)
  if (typeof specJson !== 'string') throw new Error('makeRender: specJson 須為 JSON 字串（R11）')
  return { type: 'render', seq, specJson }
}

export function makeTheme(mode: ThemeMode): ThemeMessage {
  if (!isThemeMode(mode)) throw new Error(`makeTheme: mode 不合法（${String(mode)}）`)
  return { type: 'theme', mode }
}

// ── iframe → 主頁驗證 ───────────────────────────────────────────────────

const MISSING = Symbol('missing')

/** 讀自有資料屬性；不存在回 MISSING；accessor 擲錯（由外層 catch 轉 null），不呼叫 getter。 */
function own(obj: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(obj, key)
  if (d === undefined) return MISSING
  if (!('value' in d)) throw new Error('accessor')
  return d.value
}

function isPlainObject(v: unknown): v is object {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto: unknown = Object.getPrototypeOf(v)
  // null 原型，或某個 realm 的 Object.prototype（其原型為 null；跨 realm 的
  // 結構化複製結果也成立）。類別實例、Date、Map 等的原型鏈更長，被拒。
  return proto === null || (typeof proto === 'object' && Object.getPrototypeOf(proto) === null)
}

function parseUnsafe(data: unknown): ChildMessage | null {
  if (!isPlainObject(data)) return null
  const type = own(data, 'type')
  if (typeof type !== 'string') return null
  switch (type) {
    case 'ready': {
      const nonce = own(data, 'nonce')
      return isValidNonce(nonce) ? { type: 'ready', nonce } : null
    }
    case 'rendered': {
      const seq = own(data, 'seq')
      const operationCount = own(data, 'operationCount')
      const hasErrors = own(data, 'hasErrors')
      const blocked = own(data, 'blocked')
      if (!isSeq(seq)) return null
      if (!isIntInRange(operationCount, 0, OPERATION_COUNT_MAX)) return null
      if (typeof hasErrors !== 'boolean') return null
      if (!isIntInRange(blocked, 0, BLOCKED_MAX)) return null
      return { type: 'rendered', seq, operationCount, hasErrors, blocked }
    }
    case 'error': {
      const seq = own(data, 'seq')
      const message = own(data, 'message')
      if (!(seq === NO_RENDER_SEQ || isSeq(seq))) return null
      if (typeof message !== 'string') return null
      return { type: 'error', seq, message: singleLine(message, MESSAGE_MAX) }
    }
    case 'open-link': {
      const url = own(data, 'url')
      if (typeof url !== 'string' || url.length > URL_MAX) return null
      return { type: 'open-link', url }
    }
    case 'csp-violation': {
      const directive = own(data, 'directive')
      if (typeof directive !== 'string') return null
      return { type: 'csp-violation', directive: truncate(directive, DIRECTIVE_MAX) }
    }
    default:
      return null
  }
}

/** 驗證 iframe 經 port 送來的資料；任何形狀不符回 null，永不擲錯。 */
export function parseChildMessage(data: unknown): ChildMessage | null {
  try {
    return parseUnsafe(data)
  } catch {
    return null
  }
}

/**
 * 外部連結驗證（`window.open` 之前）：以**無 base** 的 `new URL(raw)` 解析，
 * 失敗（相對路徑、協定相對、`#…` 片段含 Swagger UI 的 `#/…` 錨點、空字串）
 * 即回 null、不報錯；成功時 scheme 只允許 `http:`／`https:`／`mailto:`。
 *
 * 回傳 `url.href` 而非原文：URL 解析會剝除前後 C0 控制字元／空白與中間的
 * tab／換行，回傳正規化後的 href 保證「開啟的」就是「驗證過的」。
 * 非字串或長度超過 `URL_MAX` 一律 null。
 *
 * （T3.6，PLAN〈M3 交接〉6）帶帳密（`user:pass@`／`user@`，含空密碼 `user:@`）的
 * URL 一律 null：`https://trusted.example@evil.example/` 這類寫法會讓顯示的主機與實際
 * 主機不同，也會把憑證送往外部。判定以解析後的 `username`／`password` 為準——`mailto:`
 * 的 `a@b` 是不透明路徑、沒有 userinfo，照常接受；`http://@host/` 解析後帳密皆空，
 * `href` 也已不含 `@`，視為無帳密。
 */
export function validateExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > URL_MAX) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.username !== '' || u.password !== '') return null
  return EXTERNAL_SCHEMES.has(u.protocol) ? u.href : null
}
