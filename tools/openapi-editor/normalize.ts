/**
 * openapi-editor normalize（sprint 19 T1.2；PLAN r4〈模組切分〉normalize.ts、R11、R14）。
 *
 * 輸入：parse.ts（preview 模式）產出的 JS 值；輸出：送 Swagger UI 的 **JSON 字串**（R11）。
 * - **迭代**深層走訪（不遞迴），在 `JSON.stringify` 之前先驗證，所以 stringify 的原生遞迴
 *   深度已被限制在 98 以內。
 * - 深度：巢狀**容器數**（根算 1）> `NORMALIZE_MAX_CONTAINER_DEPTH`（98）即拒絕。依據：
 *   Swagger UI 首渲 `updateSpec(JSON 文字)` 由 js-yaml 解析，物件與陣列都在 99 層報
 *   "nesting exceeded maxDepth (100)"（golden depth 表 obj-json／arr-json／wrapped-json）。
 * - 循環（自參照 anchor）：以「目前路徑上」的集合偵測；alias 造成的共用子樹（DAG）合法。
 * - 展開預算（取代 yaml maxAliasCount）：走訪時把共用子樹的每一次出現都計為展開，累計值
 *   個數與 `JSON.stringify` 結果的精確長度；超過 `EXPANSION_MAX_NODES`／
 *   `EXPANSION_MAX_OUTPUT_UNITS` 立即拒絕（alias 炸彈在 stringify 之前就停下）。
 * - 非有限數（`.nan`／`.inf`）：Swagger UI 保留為 JS number，但 JSON 文字無法承載 →
 *   明確降級為 null 並列 `degraded` warning（殘餘差異：官方畫面顯示 NaN／Infinity）。
 * - 不安全整數維持（失真的）number（U10），位置由 parse 另行記錄。
 * - 只接受 plain object（原型為 Object.prototype 或 null）與陣列；只讀**自有可列舉資料
 *   屬性**（以屬性描述子讀值，不觸發 getter／setter；`__proto__` 等鍵照常輸出）。
 * - `Map`／`Set`／`Date`／`Uint8Array`／BigInt／其他物件、函式、symbol、undefined：parse
 *   的 tag 處理之後不會出現；若出現一律拒絕（`normalize-rejected`），不做猜測性的降級。
 */
import { EXPANSION_MAX_NODES, EXPANSION_MAX_OUTPUT_UNITS, NORMALIZE_MAX_CONTAINER_DEPTH } from './types.js'
import type { Diagnostic } from './types.js'
import { linkSegments, pointerTail, type ValueSite } from './parse.js'

/** 展開預算覆寫（只給測試用小數值驗證邊界；正式路徑一律用 types.ts 的常數）。 */
export interface ExpansionLimits {
  maxNodes?: number
  maxOutputUnits?: number
}

export interface NormalizeHints extends ExpansionLimits {
  /**
   * parse 記錄的非有限數原文位置（前 `SITE_LIST_MAX` 筆），以 JSON Pointer 對應。只有**未截斷**
   * 的 pointer（不以「…」開頭，≤ `POINTER_MAX_UNITS`）參與對應：截斷後兩個不同路徑可能同字串，
   * 寧可不附位置也不附錯位置。對應不到的降級照常列出，只是沒有原文位置。
   */
  nonFinite?: readonly ValueSite[]
}

export type NormalizeResult = { ok: true; json: string; degraded: Diagnostic[] } | { ok: false; diagnostics: Diagnostic[] }

/** degraded 清單上限（alias 展開可能讓同一個 `.nan` 出現很多次）。 */
const MAX_DEGRADED = 100

interface Frame {
  parent: Frame | null
  seg: string
}

interface Enter {
  value: object
  depth: number
  frame: Frame | null
}

/** 走訪堆疊的「離開」標記：把物件從目前路徑集合移除。 */
interface Exit {
  exit: object
}

/**
 * 訊息／位點對應用的 pointer，超過 `POINTER_MAX_UNITS` 截斷為「…」＋尾段（修復批 F2／F7）。
 * 由葉往根只取尾段，成本與鍵長無關。
 */
function pointerOf(frame: Frame | null, last?: string): string {
  return pointerTail(linkSegments(frame, last))
}

/** 截斷後的 pointer 以「…」開頭（未截斷者為空字串或以 `/` 開頭）。 */
function isTruncated(pointer: string): boolean {
  return pointer.length > 0 && pointer.charCodeAt(0) !== 0x2f
}

function describeType(v: unknown): string {
  if (v === undefined) return 'undefined'
  if (typeof v === 'bigint') return 'BigInt'
  if (typeof v === 'function') return '函式'
  if (typeof v === 'symbol') return 'symbol'
  if (typeof v === 'object' && v !== null) {
    const name = (Object.getPrototypeOf(v) as { constructor?: { name?: unknown } } | null)?.constructor?.name
    return typeof name === 'string' && name ? name : '非一般物件'
  }
  return typeof v
}

function rejected(message: string): NormalizeResult {
  return { ok: false, diagnostics: [{ severity: 'error', message }] }
}

/** 展開預算超限訊息的固定開頭（convert 據此辨認 normalize-rejected 的原因）。 */
export const EXPANSION_TOO_LARGE = '展開 anchor／alias 後內容過大'

/** 展開預算超限的訊息（預覽與下載共用語意）。 */
export function expansionTooLargeMessage(what: 'nodes' | 'output', limit: number, action: string): string {
  const amount = what === 'nodes' ? `${limit} 個值` : `${limit} 字元`
  return `${EXPANSION_TOO_LARGE}（超過 ${amount}），${action}。`
}

/**
 * `JSON.stringify(s).length` 的精確值，不建字串：`"`／`\`／\b\f\n\r\t 為 2，其餘 C0 為 6
 * （\u00XX），孤立代理（lone surrogate）為 6（well-formed stringify），其餘 1。
 */
export function jsonStringLength(s: string): number {
  let n = 2
  const len = s.length
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0x20 && c !== 0x22 && c !== 0x5c && (c < 0xd800 || c > 0xdfff)) n++
    else if (c === 0x22 || c === 0x5c || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) n += 2
    else if (c < 0x20) n += 6
    else if (c <= 0xdbff && i + 1 < len && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 2
      i++
    } else n += 6
  }
  return n
}

/** 葉值的緊湊 JSON 長度（非有限數輸出為 null）。 */
function leafJsonLength(v: unknown): number {
  switch (typeof v) {
    case 'string':
      return jsonStringLength(v)
    case 'number':
      return Number.isFinite(v) ? String(v).length : 4
    case 'boolean':
      return v ? 4 : 5
    default:
      return 4 // null
  }
}

export function normalize(value: unknown, hints: NormalizeHints = {}): NormalizeResult {
  // 鍵一律 ≤ POINTER_MAX_UNITS：修復前以完整 pointer 當鍵，鍵長 > 16,383（V8 不再為長字串
  // 計算完整雜湊）時全部撞在同一桶，O(n²) 長字串比較（審查實證 17.4 s）。
  const sites = new Map<string, ValueSite>()
  for (const s of hints.nonFinite ?? []) if (!isTruncated(s.pointer) && !sites.has(s.pointer)) sites.set(s.pointer, s)
  const degraded: Diagnostic[] = []
  let degradedCount = 0

  /** 檢查一個值；容器回傳 true（需展開），葉值就地處理。回傳字串表示拒絕訊息。 */
  const checkLeaf = (v: unknown, frame: Frame | null, seg: string | undefined): string | null => {
    switch (typeof v) {
      case 'string':
      case 'boolean':
        return null
      case 'number':
        if (!Number.isFinite(v)) {
          degradedCount++
          if (degraded.length < MAX_DEGRADED) {
            const pointer = pointerOf(frame, seg)
            const site = isTruncated(pointer) ? undefined : sites.get(pointer)
            const what = Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity'
            degraded.push({
              severity: 'warning',
              message: `非有限數 ${what} 無法以 JSON 表示，已改為 null（${pointer || '/'}）。`,
              ...(site ? { from: site.from, to: site.to, line: site.line, col: site.col } : {}),
            })
          }
        }
        return null
      case 'object':
        return null // null 與容器由呼叫端處理
      default:
        return `不支援的值型別 ${describeType(v)}（${pointerOf(frame, seg) || '/'}）。`
    }
  }

  if (typeof value !== 'object' || value === null) {
    const msg = checkLeaf(value, null, undefined)
    if (msg) return rejected(msg)
    return { ok: true, json: JSON.stringify(value) ?? 'null', degraded }
  }

  // 展開預算：每個值（含 alias 共用子樹的每一次出現）算 1 個節點；out 為 JSON.stringify
  // 結果的精確長度（逐值累加，不建字串）。任一超限即中止，JSON.stringify 不會被呼叫。
  const maxNodes = hints.maxNodes ?? EXPANSION_MAX_NODES
  const maxOut = hints.maxOutputUnits ?? EXPANSION_MAX_OUTPUT_UNITS
  let nodes = 1
  let out = 2
  const overBudget = (): NormalizeResult | null => {
    if (nodes > maxNodes) return rejected(expansionTooLargeMessage('nodes', maxNodes, '無法預覽'))
    if (out > maxOut) return rejected(expansionTooLargeMessage('output', maxOut, '無法預覽'))
    return null
  }

  const onPath = new Set<object>()
  const stack: Array<Enter | Exit> = [{ value, depth: 1, frame: null }]
  while (stack.length > 0) {
    const item = stack.pop()!
    if ('exit' in item) {
      onPath.delete(item.exit)
      continue
    }
    const { value: obj, depth, frame } = item
    const here = (): string => pointerOf(frame) || '/'
    const isArray = Array.isArray(obj)
    if (!isArray) {
      const proto = Object.getPrototypeOf(obj) as unknown
      if (proto !== Object.prototype && proto !== null) return rejected(`不支援的值型別 ${describeType(obj)}（${here()}）。`)
    }
    if (onPath.has(obj)) return rejected(`自我參照的錨點形成循環（${here()}），無法轉成 JSON。`)
    if (depth > NORMALIZE_MAX_CONTAINER_DEPTH) {
      return rejected(`巢狀層數超過 ${NORMALIZE_MAX_CONTAINER_DEPTH} 層（${here()}），Swagger UI 無法顯示。`)
    }
    onPath.add(obj)
    stack.push({ exit: obj })
    const children: Enter[] = []
    const visit = (child: unknown, seg: string): string | null => {
      nodes++
      if (typeof child === 'object' && child !== null) {
        out += 2 // 括號；內容於進入時累加
        children.push({ value: child, depth: depth + 1, frame: { parent: frame, seg } })
        return null
      }
      const msg = checkLeaf(child, frame, seg)
      if (msg === null) out += leafJsonLength(child)
      return msg
    }
    if (isArray) {
      const arr = obj as unknown[]
      if (arr.length > 1) out += arr.length - 1 // 逗號
      for (let i = 0; i < arr.length; i++) {
        const msg = visit(arr[i], String(i))
        if (msg) return rejected(msg)
        const over = overBudget()
        if (over) return over
      }
    } else {
      let first = true
      for (const k of Object.keys(obj)) {
        const d = Object.getOwnPropertyDescriptor(obj, k)
        if (!d) continue
        if (!('value' in d)) return rejected(`不支援 accessor 屬性（${pointerOf(frame, k)}）。`)
        out += jsonStringLength(k) + (first ? 1 : 2) // "鍵": 與前置逗號
        first = false
        const msg = visit(d.value, k)
        if (msg) return rejected(msg)
        const over = overBudget()
        if (over) return over
      }
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!)
  }

  if (degradedCount > degraded.length) {
    const omitted = degradedCount - degraded.length
    degraded.push({ severity: 'warning', message: `另有 ${omitted} 處非有限數已改為 null。`, omitted })
  }
  let json: string
  try {
    json = JSON.stringify(value)
  } catch (e) {
    return rejected(`無法轉成 JSON：${e instanceof Error ? e.message : String(e)}`)
  }
  return { ok: true, json, degraded }
}
