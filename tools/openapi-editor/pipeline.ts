/**
 * openapi-editor 解析管線（sprint 19 T1.2／T1.3）：parse → normalize（→ convert）。
 * Worker（T1.9）只呼叫這裡；所有函式**永不擲錯**，回傳值可 structured clone（規格為 JSON 字串，R11）。
 *
 * - `analyze`（預覽）：parse 的 preview 模式（一般物件、不安全整數為 number）。
 * - `analyzeAndConvert`（下載）：**只解析一次**——以 convert 模式（保序 Map、RawInt）解析，
 *   轉成與 preview 模式相同的一般物件樹後走 normalize 得到 outcome，再用同一棵 Map 樹轉換。
 *   大文件的 `yaml` 解析佔大部分時間（3.2 MB YAML 約 2–3 s），解析兩次會逼近 Worker 10 s 時限。
 *   兩條路徑的 outcome 必須相同（convert.test.ts 以 golden 全案驗證）。
 */
import { convert } from './convert.js'
import { normalize } from './normalize.js'
import { guessSourceFormat, keyString, parse, RawInt, RawNumber, type ParseResult } from './parse.js'
import { PREVIEW_MAX_UNITS, type ConvertResult, type ConvertTarget, type ParseOutcome } from './types.js'

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function internalError(text: string, e: unknown): ParseOutcome {
  return {
    kind: 'syntax-error',
    source: guessSourceFormat(text),
    diagnostics: [{ severity: 'error', message: `解析器內部錯誤：${errorMessage(e)}` }],
  }
}

function outcomeOf(p: ParseResult, toPreviewValue: (v: unknown) => unknown): ParseOutcome {
  if (p.kind !== 'parsed') return { kind: p.kind, source: p.source, diagnostics: p.diagnostics }
  const n = normalize(toPreviewValue(p.value), { nonFinite: p.nonFinite })
  if (!n.ok) return { kind: 'normalize-rejected', source: p.source, diagnostics: n.diagnostics }
  return {
    kind: p.version ? 'ok' : 'object-unknown-version',
    source: p.source,
    version: p.version,
    specJson: n.json,
    unsafeIntegers: p.unsafeIntegers,
    unsafeIntegerTotal: p.unsafeIntegerTotal,
    degraded: n.degraded,
  }
}

/**
 * 預覽專用上限（T3.8，U18）：可渲染 outcome 的 `specJson` 長度 > `maxUnits` 時，回傳拿掉
 * `specJson`、改帶 `previewTooLarge{units, maxUnits}` 的新 outcome（分類與其餘欄位不變）；
 * `=== maxUnits` 照常通過。其餘 outcome 原樣回傳（同一個物件）。
 * Worker（`handleRequest`）對**每一則**回應在分析／轉換完成後才套用，所以轉換下載照常
 * （`convert` 拿到的是完整 outcome），超大字串只是不跨到主頁。`maxUnits` 只給測試注入小值。
 */
export function capPreview(outcome: ParseOutcome, maxUnits: number = PREVIEW_MAX_UNITS): ParseOutcome {
  if (!('specJson' in outcome) || outcome.specJson.length <= maxUnits) return outcome
  const { specJson, ...rest } = outcome
  return { ...rest, previewTooLarge: { units: specJson.length, maxUnits } }
}

/** 預覽用：文字 → ParseOutcome。 */
export function analyze(text: string): ParseOutcome {
  try {
    return outcomeOf(parse(text, 'preview'), (v) => v)
  } catch (e) {
    return internalError(text, e)
  }
}

/**
 * convert 模式的樹（Map／陣列／RawInt）→ preview 模式的等價值：Map → 一般物件（鍵以
 * `keyString` 字串化、`defineProperty` 寫入，`__proto__` 為自有資料屬性）、RawInt → 其
 * js-yaml number、RawNumber → 原文字串（js-yaml 對溢位字面的讀法）。
 * 以 identity 記憶，每個 Map／陣列只轉一次——成本與 parse 建出的節點數同階、**不展開**
 * alias，所以不需要展開預算（展開只發生在之後的 normalize 與 convert 輸出器，兩者都有預算）。迭代實作；以 identity 記憶，保留 alias 的共用子樹與循環（交給 normalize 判定）。
 */
export function previewValueOf(root: unknown): unknown {
  const leaf = (v: unknown): unknown => (v instanceof RawInt ? v.value : v instanceof RawNumber ? v.source : v)
  if (!(root instanceof Map) && !Array.isArray(root)) return leaf(root)
  const memo = new Map<object, object>()
  const stack: Array<[Map<unknown, unknown> | unknown[], object]> = []
  const alloc = (src: Map<unknown, unknown> | unknown[]): object => {
    const dst: object = Array.isArray(src) ? [] : {}
    memo.set(src, dst)
    stack.push([src, dst])
    return dst
  }
  const child = (v: unknown): unknown => {
    if (v instanceof Map || Array.isArray(v)) return memo.get(v) ?? alloc(v as Map<unknown, unknown> | unknown[])
    return leaf(v)
  }
  const out = alloc(root as Map<unknown, unknown> | unknown[])
  while (stack.length > 0) {
    const [src, dst] = stack.pop()!
    if (Array.isArray(src)) {
      const arr = dst as unknown[]
      for (const v of src) arr.push(child(v))
    } else {
      for (const [k, v] of src) {
        Object.defineProperty(dst, keyString(k), { value: child(v), writable: true, enumerable: true, configurable: true })
      }
    }
  }
  return out
}

/**
 * 下載用：當下重新解析（PLAN〈下載矩陣〉）並依矩陣轉換。`convert` 一律附上——停用格為
 * `{ ok: false, reason }`，供 UI 說明原因。
 */
export function analyzeAndConvert(text: string, target: ConvertTarget): { outcome: ParseOutcome; convert: ConvertResult } {
  let p: ParseResult
  let outcome: ParseOutcome
  try {
    p = parse(text, 'convert')
    outcome = outcomeOf(p, previewValueOf)
  } catch (e) {
    outcome = internalError(text, e)
    return { outcome, convert: convert(text, outcome, target) }
  }
  return { outcome, convert: convert(text, outcome, target, p) }
}
