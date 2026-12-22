/**
 * openapi-editor 下載轉換（sprint 19 T1.3；PLAN r4〈下載矩陣〉、R4、R5）。
 *
 * - 同格式（YAML→YAML、JSON→JSON）：原文，只做 LF 正規化與去開頭 BOM（R4）。除 `empty`
 *   外一律可下載（半成品也能存）。
 * - 轉換（YAML→JSON、JSON→YAML）：只在可渲染分類（`ok`／`object-unknown-version`）提供；
 *   其餘回 `{ ok: false, reason }`。轉換時以 parse 的 convert 模式**重新解析原文**：物件為
 *   保序 Map（鍵順序照原文）、不安全整數為 RawInt（輸出精確十進位位數，R5——十六／八／
 *   二進位與 `+`、前導零無法原樣寫進 JSON，故換算成十進位精確值）。
 * - YAML→JSON：`JSON.stringify(v, null, 2)` 同格式＋結尾換行；非有限數寫 null（與預覽的
 *   `degraded` 相同）。alias 共用子樹逐次展開，受展開預算限制（`EXPANSION_MAX_NODES`、
 *   `CONVERT_MAX_OUTPUT_UNITS`；邊輸出邊計費，超限即 `{ ok: false }`）。
 * - JSON→YAML：自寫區塊樣式輸出器。字串只有在「YAML 1.1 讀者、YAML 1.2 core 讀者、js-yaml
 *   （Swagger UI）都只可能讀成同一字串」時才不加引號（白名單字元＋保留字黑名單），否則用
 *   雙引號（JSON 跳脫，另把 U+0085／U+2028／U+2029／U+FEFF／DEL 與 C1 控制字元轉成 \u）。
 *   多行字串在安全時用 literal block（`|`／`|-`／`|+`）。沒有 alias，但每行重複前導空白，
 *   深巢狀時輸出約為輸入的 98 倍：同樣受 `CONVERT_MAX_OUTPUT_UNITS` 限制（逐行計費，超限即
 *   `{ ok: false }`，訊息「轉換後的 YAML 內容過大…」）。
 * - 輸出一律 LF、無 BOM、結尾換行。遞迴深度受 analyze 的 98 層上限約束。
 */
import { parse, keyString, RawInt, RawNumber, type ParseResult } from './parse.js'
import { EXPANSION_TOO_LARGE, expansionTooLargeMessage, jsonStringLength, type ExpansionLimits } from './normalize.js'
import { CONVERT_MAX_OUTPUT_UNITS, EXPANSION_MAX_NODES } from './types.js'
import type { ConvertResult, ConvertTarget, Diagnostic, ParseOutcome } from './types.js'

/** 原文下載：CRLF／CR → LF，去掉開頭 BOM（R4）。 */
export function toLfNoBom(text: string): string {
  const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return t.replace(/\r\n?/g, '\n')
}

const DISABLED_REASON: Record<string, string> = {
  'syntax-error': '內容有語法錯誤，無法轉換格式；請先修正，或下載原格式。',
  'not-object': '頂層不是物件，不是有效的 OpenAPI 文件，無法轉換格式。',
  'normalize-rejected': '內容無法表示為 JSON（循環參照或巢狀過深），無法轉換格式。',
  'multi-document': 'JSON 無法表示多個 YAML 文件，無法轉換為 JSON。',
  empty: '沒有內容可下載。',
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 依下載矩陣產生下載內容。`outcome` 必須是對同一份 `text` 的 `analyze()` 結果（pipeline 的
 * `analyzeAndConvert` 會配好）。轉換格需要 convert 模式的解析結果：有傳 `parsed`（必須是
 * `parse(text, 'convert')`）就直接用，否則自行重新解析 `text`。永不擲錯。
 * `limits` 只給測試以小數值驗證展開預算邊界；正式路徑不傳（用 types.ts 常數）。
 */
export function convert(
  text: string,
  outcome: ParseOutcome,
  target: ConvertTarget,
  parsed?: ParseResult,
  limits: ExpansionLimits = {},
): ConvertResult {
  try {
    if (outcome.kind === 'empty') return { ok: false, target, reason: DISABLED_REASON.empty! }
    // 可渲染分類＝不帶 diagnostics 的形狀（T3.8：可渲染 outcome 可能因預覽上限不帶 specJson，
    // 仍可轉換，所以不能再以 'specJson' in 判定）
    const renderable = !('diagnostics' in outcome)
    if (target === outcome.source) {
      return {
        ok: true,
        target,
        text: toLfNoBom(text),
        unsafeIntegerCount: renderable ? outcome.unsafeIntegerTotal : 0,
        degraded: [],
      }
    }
    if (!renderable) {
      // 預覽因展開預算被拒時，下載說明同一原因（其餘 normalize-rejected 為循環／過深）
      const first = outcome.diagnostics[0]?.message ?? ''
      if (outcome.kind === 'normalize-rejected' && first.startsWith(EXPANSION_TOO_LARGE)) {
        return { ok: false, target, reason: `${EXPANSION_TOO_LARGE}，無法轉換格式。` }
      }
      return { ok: false, target, reason: DISABLED_REASON[outcome.kind] ?? '無法轉換格式。' }
    }
    const p = parsed ?? parse(text, 'convert')
    if (p.kind !== 'parsed') return { ok: false, target, reason: '轉換時重新解析失敗，請重試。' }
    const maxOut = limits.maxOutputUnits ?? CONVERT_MAX_OUTPUT_UNITS
    if (target === 'json') {
      const jc: JsonCounter = {
        rawInts: 0,
        nodes: 0,
        out: 0,
        maxNodes: limits.maxNodes ?? EXPANSION_MAX_NODES,
        maxOut,
      }
      let out: string
      try {
        out = emitJson(p.value, '', jc) + '\n'
      } catch (e) {
        if (e instanceof ExpansionTooLarge) return { ok: false, target, reason: e.message }
        throw e
      }
      const degraded: Diagnostic[] = outcome.degraded
      return { ok: true, target, text: out, unsafeIntegerCount: jc.rawInts, degraded }
    }
    // JSON→YAML：JSON 來源沒有 alias（不需節點預算），但區塊樣式每行重複前導空白，深巢狀時
    // 輸出約為輸入的 98 倍——同樣受 CONVERT_MAX_OUTPUT_UNITS 限制（邊輸出邊計費，修復批 F3）。
    const sink: YamlSink = { lines: [], out: 0, max: maxOut, rawInts: 0 }
    let out: string
    try {
      out = emitYamlDocument(p.value, sink)
    } catch (e) {
      if (e instanceof ExpansionTooLarge) return { ok: false, target, reason: e.message }
      throw e
    }
    return { ok: true, target, text: out, unsafeIntegerCount: sink.rawInts, degraded: [] }
  } catch (e) {
    return { ok: false, target, reason: `轉換失敗：${errorMessage(e)}` }
  }
}

// ───────────────────────────── JSON 輸出 ─────────────────────────────

/** 展開預算超限（YAML→JSON 輸出時 alias 共用子樹逐次展開）。 */
class ExpansionTooLarge extends Error {}

interface JsonCounter {
  rawInts: number
  /** 已輸出的值個數（含 alias 共用子樹的每一次出現）。 */
  nodes: number
  /** 已產生的輸出長度（逐片段累加，等於最終文字長度減結尾換行；超限時中止，不先組出超大字串）。 */
  out: number
  maxNodes: number
  maxOut: number
}

/**
 * 縮排輸出超過 `CONVERT_MAX_OUTPUT_UNITS` 的訊息開頭。不沿用「展開 anchor／alias」：沒有 alias 的
 * 大型深巢狀文件也可能只因縮排而超限（實測：深巢狀約 98 倍放大）。
 */
export const CONVERT_OUTPUT_TOO_LARGE = '轉換後的 JSON 內容過大'

/**
 * JSON→YAML 輸出超過 `CONVERT_MAX_OUTPUT_UNITS` 的訊息開頭（修復批 F3）。完整訊息：
 * 「轉換後的 YAML 內容過大（超過 N 字元），無法轉換格式。」；N 計最終文字完整長度（含結尾換行）。
 */
export const CONVERT_YAML_OUTPUT_TOO_LARGE = '轉換後的 YAML 內容過大'

function charge(counter: JsonCounter, units: number): void {
  counter.out += units
  if (counter.out > counter.maxOut) {
    throw new ExpansionTooLarge(`${CONVERT_OUTPUT_TOO_LARGE}（超過 ${counter.maxOut} 字元），無法轉換格式。`)
  }
}

function emitJson(v: unknown, indent: string, counter: JsonCounter): string {
  if (++counter.nodes > counter.maxNodes) {
    throw new ExpansionTooLarge(expansionTooLargeMessage('nodes', counter.maxNodes, '無法轉換格式'))
  }
  const leaf = (s: string): string => {
    charge(counter, s.length)
    return s
  }
  if (v === null) return leaf('null')
  if (v instanceof RawInt) {
    counter.rawInts++
    return leaf(v.digits)
  }
  // 只來自 JSON 來源（JSON→JSON 走原文，實際不會到這裡）；原文本身就是合法 JSON 數字字面。
  if (v instanceof RawNumber) return leaf(v.source)
  switch (typeof v) {
    case 'string':
      // 先以精確長度計費再建字串（單一超長字串被 alias 重複引用時也不先組出來）
      charge(counter, jsonStringLength(v))
      return JSON.stringify(v)
    case 'boolean':
      return leaf(v ? 'true' : 'false')
    case 'number':
      return leaf(Number.isFinite(v) ? JSON.stringify(v) : 'null')
  }
  const inner = indent + '  '
  if (Array.isArray(v)) {
    if (v.length === 0) return leaf('[]')
    // "[\n" ＋ 每項（縮排＋值）＋ 項間 ",\n" ＋ "\n" ＋ 縮排 ＋ "]"
    charge(counter, 2 + 1 + indent.length + 1)
    const parts: string[] = []
    for (let i = 0; i < v.length; i++) {
      charge(counter, inner.length + (i > 0 ? 2 : 0))
      parts.push(inner + emitJson(v[i], inner, counter))
    }
    return '[\n' + parts.join(',\n') + '\n' + indent + ']'
  }
  if (v instanceof Map) {
    if (v.size === 0) return leaf('{}')
    charge(counter, 2 + 1 + indent.length + 1)
    const parts: string[] = []
    for (const [k, x] of v) {
      const key = JSON.stringify(keyString(k))
      charge(counter, inner.length + key.length + 2 + (parts.length > 0 ? 2 : 0))
      parts.push(inner + key + ': ' + emitJson(x, inner, counter))
    }
    return '{\n' + parts.join(',\n') + '\n' + indent + '}'
  }
  throw new Error(`不支援的值型別 ${typeof v}`)
}

// ───────────────────────────── YAML 輸出 ─────────────────────────────

/**
 * 不加引號的白名單：開頭為英文字母、`_`、`$`、`/`；其餘為英數與 `_ $ / . ( ) { } -`，字詞間
 * 單一空白。排除了所有 YAML 指示字元開頭、`: `、` #`、數字／正負號／點開頭（數字、時間戳、
 * 六十進位、`.inf` 等）、非 ASCII 與控制字元。
 */
const PLAIN_SAFE = /^[A-Za-z_$/][A-Za-z0-9_$/.(){}-]*(?: [A-Za-z0-9_$/.(){}-]+)*$/
/** YAML 1.1 布林與 null（大小寫不分，涵蓋 y／n／yes／no／on／off／true／false／null 全部變體）。 */
const RESERVED_WORDS = /^(?:y|n|yes|no|on|off|true|false|null)$/i
/** 實作鍵長上限（YAML implicit key ≤ 1024 字元）；超過改用顯式鍵 `? `。 */
const MAX_IMPLICIT_KEY = 1000

/**
 * 以 code point 組字元類：原始碼不放這些字元的字面或 regex 跳脫（編輯工具曾把 regex 內的
 * 行分隔跳脫還原成實際字元，破壞 regex 字面）。
 */
const cp = (...codes: number[]): string => String.fromCharCode(...codes)
/** U+2028、U+2029、U+FEFF、U+FFFE、U+FFFF（NEL U+0085 落在 C1 範圍內）。 */
const SPECIAL_CHARS = cp(0x2028, 0x2029, 0xfeff, 0xfffe, 0xffff)

/** 雙引號字串內需改寫成 \u 的字元（JSON.stringify 不會跳脫它們，但 YAML 1.1 讀者視為換行或不可列印）。 */
const EXTRA_ESCAPE = new RegExp(`[${cp(0x7f)}-${cp(0x9f)}${SPECIAL_CHARS}]`, 'g')

function doubleQuoted(s: string): string {
  return JSON.stringify(s).replace(EXTRA_ESCAPE, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
}

function scalarString(s: string): string {
  return PLAIN_SAFE.test(s) && !RESERVED_WORDS.test(s) ? s : doubleQuoted(s)
}

/** literal block 不可含的字元：\n、\t 以外的 C0、\r、DEL、C1、行分隔、BOM、非字元。 */
const LITERAL_UNSAFE = new RegExp(`[${cp(0)}-${cp(8)}${cp(0x0b)}-${cp(0x1f)}${cp(0x7f)}-${cp(0x9f)}${SPECIAL_CHARS}]`)
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

/** 多行字串能否用 literal block 安全表示；可以則回 header 與內容行（未縮排）。 */
function literalBlock(s: string): { header: string; lines: string[] } | null {
  if (!s.includes('\n') || LITERAL_UNSAFE.test(s) || LONE_SURROGATE.test(s)) return null
  let end = s.length
  while (end > 0 && s[end - 1] === '\n') end--
  const trailing = s.length - end
  const content = s.slice(0, end)
  if (content === '') return null
  const lines = content.split('\n')
  if (lines.some((l) => /[ \t]$/.test(l))) return null
  const firstNonEmpty = lines.find((l) => l !== '')
  if (firstNonEmpty === undefined || /^[ \t]/.test(firstNonEmpty)) return null
  const chomp = trailing === 0 ? '-' : trailing === 1 ? '' : '+'
  for (let k = 1; k < trailing; k++) lines.push('')
  return { header: '|' + chomp, lines }
}

const pad = (n: number): string => ' '.repeat(n)

function isEmptyContainer(v: unknown): boolean {
  return (Array.isArray(v) && v.length === 0) || (v instanceof Map && v.size === 0)
}

function scalarYaml(v: unknown, counter: { rawInts: number }): string {
  if (v === null) return 'null'
  if (v instanceof RawInt) {
    counter.rawInts++
    return v.digits
  }
  // JSON 溢位數字字面：照原文、不加引號（R5；使用者裁決）。js-yaml 讀回仍是同一字串（預覽
  // 一致）；YAML 1.1／1.2 讀者則依各自規則（整數讀成大整數、`1e400` 無小數點讀成字串）。
  if (v instanceof RawNumber) return v.source
  switch (typeof v) {
    case 'string':
      return scalarString(v)
    case 'boolean':
      return v ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(v)) throw new Error('非有限數不應出現在 JSON 來源')
      return yamlNumber(v)
  }
  throw new Error(`不支援的值型別 ${typeof v}`)
}

/**
 * 數字的 YAML 寫法。指數形式補成 `1.0e+21`／`5.0e-7`：YAML 1.1 的 float 規則要求有小數點
 * 且指數帶正負號（嚴格的 1.1 讀者會把 `1e+21` 讀成字串）；js-yaml、YAML 1.2 core 也都接受。
 */
export function yamlNumber(v: number): string {
  const s = String(v)
  const e = s.indexOf('e')
  if (e < 0) return s
  let mantissa = s.slice(0, e)
  let exponent = s.slice(e + 1)
  if (!mantissa.includes('.')) mantissa += '.0'
  if (exponent[0] !== '-' && exponent[0] !== '+') exponent = '+' + exponent
  return `${mantissa}e${exponent}`
}

/**
 * YAML 輸出的行收集器：所有行直接推進同一個陣列（不逐層複製子孫行），每行推入時計費
 * `行長 + 1`（換行），累計即最終文字的完整長度（含結尾換行）；超過 `max` 立即中止。
 */
interface YamlSink {
  lines: string[]
  out: number
  max: number
  rawInts: number
}

function emitLine(sink: YamlSink, line: string): void {
  sink.out += line.length + 1
  if (sink.out > sink.max) {
    throw new ExpansionTooLarge(`${CONVERT_YAML_OUTPUT_TOO_LARGE}（超過 ${sink.max} 字元），無法轉換格式。`)
  }
  sink.lines.push(line)
}

/**
 * 輸出 `prefix`（`key:`／`-`／顯式鍵的 `:`，已含縮排）與其值：容器另起子區塊（縮排 indent），
 * 多行字串在安全時用 literal block，其餘接在同一行。
 */
function emitValue(sink: YamlSink, prefix: string, v: unknown, indent: number): void {
  if (Array.isArray(v) && v.length > 0) {
    emitLine(sink, prefix)
    seqLines(sink, v, indent)
    return
  }
  if (v instanceof Map && v.size > 0) {
    emitLine(sink, prefix)
    mapLines(sink, v, indent)
    return
  }
  if (Array.isArray(v)) return emitLine(sink, prefix + ' []')
  if (v instanceof Map) return emitLine(sink, prefix + ' {}')
  if (typeof v === 'string') {
    const block = literalBlock(v)
    if (block) {
      emitLine(sink, prefix + ' ' + block.header)
      for (const l of block.lines) emitLine(sink, l === '' ? '' : pad(indent) + l)
      return
    }
  }
  emitLine(sink, prefix + ' ' + scalarYaml(v, sink))
}

function mapLines(sink: YamlSink, m: Map<unknown, unknown>, indent: number): void {
  for (const [k, v] of m) {
    const key = scalarString(keyString(k))
    if (key.length <= MAX_IMPLICIT_KEY) {
      emitValue(sink, pad(indent) + key + ':', v, indent + 2)
    } else {
      emitLine(sink, pad(indent) + '? ' + key)
      emitValue(sink, pad(indent) + ':', v, indent + 2)
    }
  }
}

function seqLines(sink: YamlSink, a: unknown[], indent: number): void {
  for (const item of a) {
    if (!isEmptyContainer(item) && (Array.isArray(item) || item instanceof Map)) {
      // 精簡寫法：`- key: v`／`- - x`，子區塊首行的縮排換成 `- `（長度不變，計費不受影響）
      const first = sink.lines.length
      if (Array.isArray(item)) seqLines(sink, item, indent + 2)
      else mapLines(sink, item as Map<unknown, unknown>, indent + 2)
      sink.lines[first] = pad(indent) + '- ' + sink.lines[first]!.slice(indent + 2)
      continue
    }
    emitValue(sink, pad(indent) + '-', item, indent + 2)
  }
}

function emitYamlDocument(root: unknown, sink: YamlSink): string {
  if (!(root instanceof Map)) throw new Error('頂層不是物件')
  if (root.size === 0) {
    emitLine(sink, '{}')
  } else {
    mapLines(sink, root, 0)
  }
  return sink.lines.join('\n') + '\n'
}
