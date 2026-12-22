/**
 * openapi-editor 解析層（sprint 19 T1.1；PLAN r4〈D5 YAML 解析〉〈下載矩陣〉〈主頁狀態模型〉）。
 *
 * 純函式：文字 → `ParseResult`（內部型別，帶 JS 值；跨 Worker 的 `ParseOutcome` 由
 * pipeline.ts 經 normalize 組出）。**永不擲錯**——任何例外都轉成無位置 Diagnostic。
 *
 * 目標（U10）：本層＋normalize 的輸出必須等於 Swagger UI 5.34.1 `parseToJson(原文)`。
 * Swagger UI 以內建 js-yaml（`load(s, { schema: JSON_SCHEMA })`）解析；本檔把
 * `yaml` 2.x 的純量解析換成**照抄 js-yaml JSON_SCHEMA 規則**的自訂 tag（int／float 的
 * resolve／construct 自 swagger-ui-bundle.js 移植），並以 AST 走訪補齊 js-yaml 的語意：
 * - 顯式標籤只認 JSON_SCHEMA 的 str／int／float／bool／null／map／seq（與 `!`），其餘
 *   一律 syntax-error（oracle 只實測 `!!binary`／`!!timestamp` 報 "unknown tag"；
 *   其餘依 bundle 原始碼推定）。
 * - 鍵以 `String(key)` 字串化（null 鍵為 "null"，`yaml` 預設為空字串），字串化後重複即
 *   syntax-error（js-yaml "duplicated mapping key"）。集合當鍵：js-yaml 會轉成
 *   "a,b"／"[object Object]"，本工具未對齊、保守拒絕。
 * - 巢狀容器數 > 98（`NORMALIZE_MAX_CONTAINER_DEPTH`）在建值／JSON 遞迴之前就擋下。
 * - YAML 的 JS 值由本檔自行迭代建出（不用 yaml 的 toJS：其 alias 解析為 O(N²)）；alias
 *   共用同一個物件（DAG），展開量由 normalize／convert 的展開預算限制。
 *
 * 位置一律為 UTF-16 code unit、相對**原文**（含開頭 BOM；S3）。
 */
import { LineCounter, isAlias, isMap, isScalar, isSeq, parseAllDocuments } from 'yaml'
import type { DocumentOptions, Pair, ParseOptions, ScalarTag, SchemaOptions, Tags, YAMLMap, YAMLSeq } from 'yaml'
import { NORMALIZE_MAX_CONTAINER_DEPTH, POINTER_MAX_UNITS, RAW_LITERAL_MAX_UNITS, SITE_LIST_MAX } from './types.js'
import type { Diagnostic, RejectedKind, SourceFormat, SpecVersion, UnsafeIntegerSite } from './types.js'

// ───────────────────────────── 公開型別 ─────────────────────────────

/**
 * convert 模式下不安全整數（|n| > 2^53−1）的值：保留精確十進位位數供下載轉換輸出（R5）。
 * - `digits`：精確十進位（`-` 號、無 `+`、無前導零；十六／八／二進位已換算），可直接寫入 JSON。
 * - `value`：js-yaml 會得到的（失真）number，供鍵字串化等與預覽一致的用途。
 * - `source`：原文字面。
 */
export class RawInt {
  constructor(
    readonly digits: string,
    readonly value: number,
    readonly source: string,
  ) {}
}

/**
 * convert 模式下 **JSON 來源**的溢位數字字面（`1e400`、`-1E+400`、≥ 309 位整數）：js-yaml
 * 的 int／float resolve 要求 isFinite，所以預覽讀成字串（U10，preview 模式就是該字串）；
 * 下載轉 YAML 時照原文字面**不加引號**輸出（R5 保留原文；使用者裁決）。不計入
 * unsafeIntegerCount——預覽裡它是字串，不是失真的數字。YAML 來源的同樣字面本來就是純量
 * 字串（js-yaml 規則），不會產生本型別。
 */
export class RawNumber {
  constructor(readonly source: string) {}
}

/** 有位置的值位點（非有限數的降級提示用）。 */
export interface ValueSite {
  pointer: string
  from: number
  to: number
  line: number
  col: number
}

/**
 * - `preview`：物件為一般物件（自有資料屬性；`__proto__` 等鍵不污染原型），不安全整數為
 *   （失真的）number——與 Swagger UI 顯示一致（U10）。
 * - `convert`：物件為保序的 `Map`（整數樣的鍵不被 JS 物件重排），不安全整數為 `RawInt`。
 */
export type ParseMode = 'preview' | 'convert'

export type ParseResult =
  | {
      kind: 'parsed'
      source: SourceFormat
      /** 頂層必為物件（preview：plain object；convert：Map）。可能含循環（自參照 anchor），由 normalize 擋。 */
      value: unknown
      version: SpecVersion | null
      /** 文件順序的前 `SITE_LIST_MAX` 筆大整數位點。 */
      unsafeIntegers: UnsafeIntegerSite[]
      /** 大整數總數（≥ `unsafeIntegers.length`）。 */
      unsafeIntegerTotal: number
      /** YAML `.nan`／`.inf` 等非有限數的原文位置，前 `SITE_LIST_MAX` 筆（JSON 來源恆為空）。 */
      nonFinite: ValueSite[]
    }
  | { kind: RejectedKind; source: SourceFormat; diagnostics: Diagnostic[] }

// ───────────────────────────── 常數與小工具 ─────────────────────────────

const TAG_STR = 'tag:yaml.org,2002:str'
const TAG_INT = 'tag:yaml.org,2002:int'
const TAG_FLOAT = 'tag:yaml.org,2002:float'
const TAG_BOOL = 'tag:yaml.org,2002:bool'
const TAG_NULL = 'tag:yaml.org,2002:null'
const TAG_MAP = 'tag:yaml.org,2002:map'
const TAG_SEQ = 'tag:yaml.org,2002:seq'

/**
 * js-yaml JSON_SCHEMA 接受的顯式標籤（`!` 為 non-specific）。`!` 的已知值差（U10 殘餘，golden
 * tag-bare-bang 實測）：本工具（yaml）把 `!` 純量一律當字串——`v: !` 得 `""`、`v: ! 5` 得 `"5"`；
 * js-yaml 對空純量得 `null`。集合上的 `!` 兩邊都是原集合。
 */
const SCALAR_TAGS_OK = new Set([TAG_STR, TAG_INT, TAG_FLOAT, TAG_BOOL, TAG_NULL, '!'])

/** 單一結果最多列幾則診斷（避免病態輸入產生巨量清單）。 */
const MAX_DIAGNOSTICS = 100

const MAX_DEPTH = NORMALIZE_MAX_CONTAINER_DEPTH

/** RFC 6901 JSON Pointer。 */
export function jsonPointer(segments: readonly string[]): string {
  let out = ''
  for (const s of segments) out += '/' + s.replace(/~/g, '~0').replace(/\//g, '~1')
  return out
}

const ELLIPSIS = String.fromCharCode(0x2026)

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff
}

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff
}

/**
 * 位點／診斷訊息用的 pointer 截斷（修復批 F2／F7）：長度 ≤ `max` 原樣回傳；否則回傳
 * 「…」＋尾段 `max − 1` 個 code unit（總長 `max`）。切點落在 surrogate pair 中間時多丟
 * 1 個 unit（總長 `max − 1`），不產生孤立代理。截斷結果只供顯示，不保證可解析回原位置；
 * 未截斷的 pointer 一律以 `/` 開頭（或為空字串＝根），所以以「…」開頭即可判定已截斷。
 */
export function truncatePointer(pointer: string, max: number = POINTER_MAX_UNITS): string {
  if (pointer.length <= max) return pointer
  let start = pointer.length - (max - 1)
  if (isLowSurrogate(pointer.charCodeAt(start))) start++
  return ELLIPSIS + pointer.slice(start)
}

/**
 * 由「葉往根」的路徑片段直接組出 `truncatePointer(jsonPointer(根往葉的片段), max)`，
 * 但**不建完整字串**：只從尾端逐 code unit 收集到 `max + 1` 個即停。成本 O(max＋走過的
 * 片段數)，與鍵長無關——位點在 4M 字元的長鍵下也只花常數時間（修復批 F2）。
 */
export function pointerTail(segmentsLeafFirst: Iterable<string>, max: number = POINTER_MAX_UNITS): string {
  const rev: number[] = [] // 尾端往前的 code unit
  outer: for (const seg of segmentsLeafFirst) {
    for (let i = seg.length - 1; i >= 0; i--) {
      const c = seg.charCodeAt(i)
      if (c === 0x7e /* ~ */) rev.push(0x30, 0x7e)
      else if (c === 0x2f /* / */) rev.push(0x31, 0x7e)
      else rev.push(c)
      if (rev.length > max) break outer
    }
    rev.push(0x2f)
    if (rev.length > max) break
  }
  if (rev.length <= max) return String.fromCharCode(...rev.reverse())
  const tail = rev.slice(0, max - 1).reverse()
  const start = isLowSurrogate(tail[0]!) ? 1 : 0
  return ELLIPSIS + String.fromCharCode(...tail.slice(start))
}

/** 由葉往根走訪 `{ parent, seg }` 鏈（parse 的 PathLink、normalize 的 Frame 同形）。 */
export function* linkSegments(link: { parent: unknown; seg: string } | null, last?: string): Generator<string> {
  if (last !== undefined) yield last
  for (let p = link; p; p = p.parent as { parent: unknown; seg: string } | null) yield p.seg
}

/**
 * 遞迴過深的例外：V8／JavaScriptCore 擲 `RangeError`（Maximum call stack size exceeded），
 * Firefox（SpiderMonkey）擲 `InternalError`（too much recursion；非標準，以 name 判定）。
 */
export function isStackOverflow(e: unknown): boolean {
  return e instanceof RangeError || (e instanceof Error && e.name === 'InternalError')
}

/**
 * js-yaml 的鍵字串化：`String(key)`（null → "null"）。RawInt 以 js-yaml 會得到的 number
 * 字串化，使 convert 與 preview 的鍵一致。
 */
export function keyString(key: unknown): string {
  if (key instanceof RawInt) return String(key.value)
  return String(key)
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

/** 顯示用截斷：前 `max` 個 code unit＋「…」；切點落在 surrogate pair 中間時少取 1 個 unit，不產生孤立代理。 */
function truncate(s: string, max = 60): string {
  if (s.length <= max) return s
  const end = isHighSurrogate(s.charCodeAt(max - 1)) ? max - 1 : max
  return s.slice(0, end) + ELLIPSIS
}

/** 依 offset 求 1-based 行／欄（`\n` 換行；欄以 UTF-16 unit 計）。O(n)，只給少量診斷用。 */
function lineColAt(text: string, offset: number): { line: number; col: number } {
  let line = 1
  let lineStart = 0
  const end = Math.min(offset, text.length)
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  return { line, col: offset - lineStart + 1 }
}

// ─────────────── js-yaml JSON_SCHEMA 純量規則（自 swagger-ui-bundle.js 5.34.1 移植） ───────────────

function isDecCode(c: number): boolean {
  return c >= 48 && c <= 57
}
function isOctCode(c: number): boolean {
  return c >= 48 && c <= 55
}
function isHexCode(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
}

/** js-yaml `constructYamlInteger`（parseYamlInteger）：注意 `-0` → 0、十進位用 parseInt。 */
export function constructJsYamlInt(s: string): number {
  let o = s
  let sign = 1
  let ch = o[0]
  if (ch === '-' || ch === '+') {
    if (ch === '-') sign = -1
    o = o.slice(1)
    ch = o[0]
  }
  if (o === '0') return 0
  if (ch === '0') {
    if (o[1] === 'b') return sign * parseInt(o.slice(2), 2)
    if (o[1] === 'x') return sign * parseInt(o.slice(2), 16)
    if (o[1] === 'o') return sign * parseInt(o.slice(2), 8)
  }
  return sign * parseInt(o, 10)
}

/**
 * js-yaml `resolveYamlInteger`：可選正負號；`0b`／`0x`／`0o`（僅小寫前綴、不收底線）；
 * 其餘十進位（`0755` 為十進位 755）；**值必須有限**（溢位者不是整數，最後成為字串）。
 */
export function resolveJsYamlInt(s: string): boolean {
  const n = s.length
  if (!n) return false
  let i = 0
  let has = false
  let ch = s[i]
  if (ch === '-' || ch === '+') ch = s[++i]
  if (ch === '0') {
    if (i + 1 === n) return true
    ch = s[++i]
    if (ch === 'b') {
      for (i++; i < n; i++) {
        const c = s[i]
        if (c !== '0' && c !== '1') return false
        has = true
      }
      return has && Number.isFinite(constructJsYamlInt(s))
    }
    if (ch === 'x') {
      for (i++; i < n; i++) {
        if (!isHexCode(s.charCodeAt(i))) return false
        has = true
      }
      return has && Number.isFinite(constructJsYamlInt(s))
    }
    if (ch === 'o') {
      for (i++; i < n; i++) {
        if (!isOctCode(s.charCodeAt(i))) return false
        has = true
      }
      return has && Number.isFinite(constructJsYamlInt(s))
    }
  }
  for (; i < n; i++) {
    if (!isDecCode(s.charCodeAt(i))) return false
    has = true
  }
  return has && Number.isFinite(constructJsYamlInt(s))
}

const JSYAML_FLOAT_RE =
  /^(?:[-+]?(?:[0-9]+)(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?|\.[0-9]+(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/
const JSYAML_FLOAT_SPECIAL_RE = /^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/

/** js-yaml `resolveYamlFloat`：`+.5`／`-.5` 不算（只有無號 `.5`）；溢位（`1e400`）不算。 */
export function resolveJsYamlFloat(s: string): boolean {
  return JSYAML_FLOAT_RE.test(s) && (Number.isFinite(parseFloat(s)) || JSYAML_FLOAT_SPECIAL_RE.test(s))
}

/** js-yaml `constructYamlFloat`。 */
export function constructJsYamlFloat(s: string): number {
  let o = s.toLowerCase()
  const sign = o[0] === '-' ? -1 : 1
  if (o[0] === '-' || o[0] === '+') o = o.slice(1)
  if (o === '.inf') return sign === 1 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  if (o === '.nan') return NaN
  return sign * parseFloat(o)
}

function resolveJsYamlBool(s: string): boolean {
  return s === 'true' || s === 'True' || s === 'TRUE' || s === 'false' || s === 'False' || s === 'FALSE'
}
function resolveJsYamlNull(s: string): boolean {
  return s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL'
}

/** 整數字面值（已通過 resolveJsYamlInt）→ 精確十進位字串。 */
function exactIntegerDigits(s: string): string {
  let o = s
  let neg = false
  if (o[0] === '-' || o[0] === '+') {
    neg = o[0] === '-'
    o = o.slice(1)
  }
  // BigInt() 直接接受 0b／0x／0o 前綴與十進位前導零（"0755" → 755n），與 js-yaml 判讀一致。
  let big = BigInt(o)
  if (neg) big = -big
  return big.toString()
}

/** 已解析的整數字面值 → preview 的 number 或 convert 的 RawInt。 */
function intValue(s: string, raw: boolean): number | RawInt {
  const n = constructJsYamlInt(s)
  if (raw && !Number.isSafeInteger(n)) return new RawInt(exactIntegerDigits(s), n, s)
  return n
}

/**
 * 讓 yaml 的 `tag.test.test(str)` 改呼叫述詞（js-yaml 的 int／float 判定無法寫成單一 regex：
 * 需要 isFinite）。yaml 只以 `.test()` 使用此欄位。
 */
class PredicateRegExp extends RegExp {
  constructor(private readonly pred: (s: string) => boolean) {
    super('(?:)')
  }
  override test(s: string): boolean {
    return this.pred(s)
  }
}

function makeTags(raw: boolean): ScalarTag[] {
  const implicitInt: ScalarTag = {
    identify: (v) => typeof v === 'number' && Number.isInteger(v),
    default: true,
    tag: TAG_INT,
    test: new PredicateRegExp(resolveJsYamlInt),
    resolve: (s) => intValue(s, raw),
  }
  const implicitFloat: ScalarTag = {
    identify: (v) => typeof v === 'number',
    default: true,
    tag: TAG_FLOAT,
    test: new PredicateRegExp(resolveJsYamlFloat),
    resolve: (s) => constructJsYamlFloat(s),
  }
  // 顯式標籤專用（default:false、無 test）：yaml 的 findScalarTagByName 會**直接**採用同名的
  // 非 default tag，所以 `!!float 1` 走這裡（js-yaml 得 1；yaml core 得 "1"）。不符時呼叫
  // onError → 進 doc.errors（js-yaml："cannot resolve a node with !<…> explicit tag"）。
  const explicit = (tag: string, label: string, ok: (s: string) => boolean, build: (s: string) => unknown): ScalarTag => ({
    identify: () => false,
    default: false,
    tag,
    resolve: (s, onError) => {
      if (ok(s)) return build(s)
      onError(`無法以 ${label} 解析「${truncate(s)}」`)
      return s
    },
  })
  return [
    implicitInt,
    implicitFloat,
    explicit(TAG_INT, '!!int', resolveJsYamlInt, (s) => intValue(s, raw)),
    explicit(TAG_FLOAT, '!!float', resolveJsYamlFloat, constructJsYamlFloat),
    explicit(TAG_BOOL, '!!bool', resolveJsYamlBool, (s) => s[0] === 't' || s[0] === 'T'),
    explicit(TAG_NULL, '!!null', resolveJsYamlNull, () => null),
  ]
}

const KEEP_CORE_TAGS = new Set([TAG_MAP, TAG_SEQ, TAG_STR, TAG_NULL, TAG_BOOL])

function customTagsFor(raw: boolean): (tags: Tags) => Tags {
  const mine = makeTags(raw)
  // 保留 core 的 map／seq／str／null／bool（與 js-yaml 相同），換掉 int／float 系列。
  return (tags) => [...tags.filter((t) => typeof t === 'object' && KEEP_CORE_TAGS.has(t.tag)), ...mine]
}

const CUSTOM_TAGS_PREVIEW = customTagsFor(false)
const CUSTOM_TAGS_CONVERT = customTagsFor(true)

function yamlOptions(raw: boolean, lineCounter: LineCounter): ParseOptions & DocumentOptions & SchemaOptions {
  return {
    // PLAN r4 D5：merge:false、prettyErrors、lineCounter、不開 intAsBigInt。
    // 不呼叫 yaml 的 toJS（其 Alias.resolve 每個 alias 線性掃描全部 anchor／alias 節點，
    // 總成本 O(N²)：1 萬個 alias 0.8 s、10 萬個 131 s），改由 buildYaml 自行迭代建值，
    // maxAliasCount 因此不再適用；alias 炸彈改由 normalize／convert 的展開預算擋下。
    merge: false,
    prettyErrors: true,
    lineCounter,
    // yaml 的重複鍵檢查是每個鍵線性掃描同層所有鍵（O(鍵數²)：2 萬鍵 3 s；關閉後 0.3 s）。
    // 關閉後改由 buildYaml 以 Set 判重（依 js-yaml 的 String(key) 字串化，是 yaml 判定的
    // 超集合：`1` 與 `"1"` 也算重複）。可見後果：重複鍵的訊息是本工具的「重複的鍵「…」」而非
    // yaml 的 "Map keys must be unique"（測試釘住）。格式判定：首字元 `{`／`[`、嚴格 JSON 失敗、
    // 又含（字串化後）重複鍵（例：`{"a": 1, "a": 2,}`、`{1: a, "1": b,}`）時，parse() 把 buildYaml
    // 的重複鍵命中視同 yaml 解析失敗，照 PLAN 走第 4 步（JSON 來源、JSON 診斷；修復批 F6，使用者裁決）。
    uniqueKeys: false,
    // 明寫 core：`%YAML 1.1` 指示詞會讓 yaml 改用 yaml-1.1 schema（`yes` → true），
    // js-yaml 則不論指示詞一律 JSON_SCHEMA；明寫的 schema 選項會覆蓋指示詞的選擇。
    schema: 'core',
    // 不讓 binary／timestamp／set／omap／pairs 等已知標籤建出 Uint8Array／Date／Set；
    // 這些標籤由 AST 走訪一律判 syntax-error。
    resolveKnownTags: false,
    customTags: raw ? CUSTOM_TAGS_CONVERT : CUSTOM_TAGS_PREVIEW,
    logLevel: 'error',
  }
}

// ───────────────────────────── 格式判定 ─────────────────────────────

const BOM = 0xfeff

/** 開頭 BOM 後、略過 JSON 空白的第一個字元位置（-1 表示全空）。 */
function firstSignificant(text: string): number {
  let i = text.charCodeAt(0) === BOM ? 1 : 0
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return i
  }
  return -1
}

/** 依首字元推定來源格式（PLAN〈下載矩陣〉第 1 步；也供 empty／例外時帶 source）。 */
export function guessSourceFormat(text: string): SourceFormat {
  const i = firstSignificant(text)
  if (i < 0) return 'yaml'
  const c = text[i]
  return c === '{' || c === '[' ? 'json' : 'yaml'
}

// ───────────────────────────── 進入點 ─────────────────────────────

/** 文字 → 解析結果。永不擲錯。 */
export function parse(text: string, mode: ParseMode = 'preview'): ParseResult {
  const guess = guessSourceFormat(text)
  try {
    if (guess === 'yaml') return parseYaml(text, mode).result
    // 第 2 步：嚴格 JSON
    const json = parseStrictJson(text, mode)
    if (json.kind !== 'json-invalid') return json.result
    // 第 3 步：交給 yaml；yaml 解析成功 → YAML 來源。「失敗」= yaml 函式庫層報錯，或 buildYaml
    // 的重複鍵命中（yaml 以 uniqueKeys:false 解析，判重移到 buildYaml；修復批 F6，使用者裁決恢復
    // PLAN 第 4 步）。buildYaml 依 js-yaml 的 String(key) 判重，是 yaml 預設判重的超集合：
    // `{1: a, "1": b,}` 在 yaml 預設下不算重複，這裡也走第 4 步（測試釘住）。
    const y = parseYaml(text, mode)
    if (!y.libraryFailed && !y.duplicateKey) return y.result
    // 第 4 步：JSON 來源、JSON 診斷
    return { kind: 'syntax-error', source: 'json', diagnostics: [json.diagnostic] }
  } catch (e) {
    return {
      kind: 'syntax-error',
      source: guess,
      diagnostics: [{ severity: 'error', message: `解析器內部錯誤：${errorMessage(e)}` }],
    }
  }
}

// ───────────────────────────── YAML ─────────────────────────────

interface YamlAttempt {
  result: ParseResult
  /** yaml 函式庫本身報錯（語法層；不含本檔 AST 走訪的語意檢查），供格式判定第 3 步使用。 */
  libraryFailed: boolean
  /** 結果為 syntax-error 且含 buildYaml 的重複鍵診斷（格式判定第 3 步視同 yaml 失敗）。 */
  duplicateKey: boolean
}

function tooDeepDiagnostic(pointer: string, pos: { from: number; to: number; line: number; col: number } | null): Diagnostic {
  return {
    severity: 'error',
    message: `巢狀層數超過 ${MAX_DEPTH} 層（${pointer || '/'}），Swagger UI 無法顯示。`,
    ...(pos ?? {}),
  }
}

/** yaml 函式庫訊息的長度上限：訊息可能夾帶使用者內容（標籤、alias 名稱等）。 */
const LIBRARY_MESSAGE_MAX = 200

function cleanYamlMessage(message: string): string {
  const first = message.split('\n')[0] ?? message
  return truncate(first.replace(/\s+at line \d+, column \d+:?\s*$/, ''), LIBRARY_MESSAGE_MAX)
}

/**
 * `%TAG` 指示詞行的長度上限（code unit，含 `%TAG`）。yaml 對每個用到該 handle 的節點都保留
 * 一份「前綴＋後綴」的展開字串（未知標籤另產生一則 warning），長前綴 × 大量節點會在 Worker 內
 * 把記憶體放大到 GB 級（實測 200K 前綴 × 2.2 萬節點、輸入 398K → heap 823 MB；約 1M 輸入在
 * 1 GB heap 下 OOM），遠早於 Worker 逾時。前綴 ≤ 256 時佔用與 10 字元前綴相同。超過即在解析前
 * 拒絕（修復批 G1；官方 Swagger UI 可接受 → U10 殘餘「較嚴」）。
 */
export const TAG_DIRECTIVE_MAX = 256

/**
 * 行首（第 0 欄）`%TAG` 指示詞超過上限的第一行；沒有則 null。O(n)，只看 `%` 開頭的行。
 * 每一行開頭都容許一個 BOM：yaml 的 lexer 在文件外的**每一行**都會剝掉行首 BOM，只跳過
 * 整份文字的第一個，後面行的 `%TAG` 就能躲過檢查。
 */
function longTagDirective(text: string): { from: number; to: number } | null {
  let start = 0
  while (start < text.length) {
    if (text.charCodeAt(start) === BOM) start++
    let end = text.indexOf('\n', start)
    if (end < 0) end = text.length
    if (text.charCodeAt(start) === 0x25 /* % */ && text.startsWith('%TAG', start)) {
      const lineEnd = end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end
      if (lineEnd - start > TAG_DIRECTIVE_MAX) return { from: start, to: start + 4 }
    }
    start = end + 1
  }
  return null
}

function parseYaml(text: string, mode: ParseMode): YamlAttempt {
  const raw = mode === 'convert'
  const lineCounter = new LineCounter()
  const longTag = longTagDirective(text)
  if (longTag) {
    const { line, col } = lineColAt(text, longTag.from)
    return {
      result: {
        kind: 'syntax-error',
        source: 'yaml',
        diagnostics: [
          { severity: 'error', message: `%TAG 指示詞過長（超過 ${TAG_DIRECTIVE_MAX} 字元），不支援。`, from: longTag.from, to: longTag.to, line, col },
        ],
      },
      libraryFailed: true,
      duplicateKey: false,
    }
  }
  let docs: ReturnType<typeof parseAllDocuments>
  try {
    docs = parseAllDocuments(text, yamlOptions(raw, lineCounter))
  } catch (e) {
    // yaml composer 為遞迴：極深巢狀（約數百層）會堆疊溢位。Swagger UI 的 js-yaml 在 100 層
    // 即拒絕，所以一律歸為超深。
    if (isStackOverflow(e)) {
      return {
        result: { kind: 'normalize-rejected', source: 'yaml', diagnostics: [tooDeepDiagnostic('', null)] },
        libraryFailed: true,
        duplicateKey: false,
      }
    }
    throw e
  }
  if (!Array.isArray(docs) || docs.length === 0) {
    return { result: { kind: 'empty', source: 'yaml', diagnostics: [] }, libraryFailed: false, duplicateKey: false }
  }
  const pos = (from: number, to: number): { from: number; to: number; line: number; col: number } => {
    const lc = lineCounter.linePos(from)
    return { from, to, line: lc.line, col: lc.col }
  }
  if (docs.length > 1) {
    const second = docs[1]!
    const start = second.range?.[0] ?? 0
    const libraryFailed = docs.some((d) => d.errors.length > 0)
    return {
      result: {
        kind: 'multi-document',
        source: 'yaml',
        diagnostics: [
          { severity: 'error', message: '只支援單一 YAML 文件（偵測到以 --- 分隔的多個文件）。', ...pos(start, Math.min(start + 3, text.length)) },
        ],
      },
      libraryFailed,
      duplicateKey: false,
    }
  }
  const doc = docs[0]!
  // yaml 的 composeNode 以不分型別的 catch 接住組裝集合時的堆疊溢位，改記成 doc.errors 的
  // RESOURCE_EXHAUSTION（實測 block 約 2,000 層、flow 序列約 1,000 層起），不會擲到上面的 catch。
  // 本工具不呼叫 toJS（alias 上限也不經 yaml），RESOURCE_EXHAUSTION 只會來自這裡：一律歸為超深，
  // 與擲錯路徑一致（修復批 G2；Firefox 的 too much recursion 走同一條）。
  const exhausted = doc.errors.find((e) => e.code === 'RESOURCE_EXHAUSTION')
  if (exhausted) {
    const [from, to] = exhausted.pos
    return {
      result: { kind: 'normalize-rejected', source: 'yaml', diagnostics: [tooDeepDiagnostic('', pos(from, Math.max(to, from)))] },
      libraryFailed: true,
      duplicateKey: false,
    }
  }
  if (doc.errors.length > 0) {
    const diagnostics: Diagnostic[] = doc.errors.slice(0, MAX_DIAGNOSTICS).map((e) => {
      const [from, to] = e.pos
      return { severity: 'error', message: cleanYamlMessage(e.message), ...pos(from, Math.max(to, from)) }
    })
    return { result: { kind: 'syntax-error', source: 'yaml', diagnostics }, libraryFailed: true, duplicateKey: false }
  }
  const contents = doc.contents
  if (contents === null || (isScalar(contents) && contents.value === null && contents.source === '' && !contents.tag && !contents.anchor)) {
    return { result: { kind: 'empty', source: 'yaml', diagnostics: [] }, libraryFailed: false, duplicateKey: false }
  }
  const flags = { duplicateKey: false }
  const result = buildYaml(contents, raw, pos, flags)
  return { result, libraryFailed: false, duplicateKey: result.kind === 'syntax-error' && flags.duplicateKey }
}

interface PathLink {
  parent: PathLink | null
  seg: string
}

/** 位點／診斷用的 pointer（已截斷，見 `pointerTail`）。 */
function pointerOf(link: PathLink | null): string {
  return pointerTail(linkSegments(link))
}

/** 建值中的容器：preview 為一般物件／陣列，convert 為保序 Map／陣列。 */
type Container = unknown[] | Map<unknown, unknown> | Record<string, unknown>

/**
 * - `node`：把 `node` 的值放進 `into`（null 為根）的 `key`（陣列則附加在尾端）。
 * - `pair`：處理映射的一個鍵值對，值放進 `into`。
 */
type Work =
  | { t: 'node'; node: unknown; path: PathLink | null; depth: number; into: Container | null; key: unknown }
  | {
      t: 'pair'
      pair: Pair<unknown, unknown>
      path: PathLink | null
      depth: number
      keys: Set<string>
      top: boolean
      into: Map<unknown, unknown> | Record<string, unknown>
    }
  /** 帶 anchor 的集合處理完所有子節點後，把 anchor 重新指回自己（js-yaml 語意，見 buildYaml）。 */
  | { t: 'reanchor'; name: string; def: AnchorDef }

/** anchor 名稱目前指向的定義：AST 節點（鍵／版本判讀用）與已建好的值（alias 共用）。 */
interface AnchorDef {
  node: unknown
  value: unknown
}

type PosFn = (from: number, to: number) => { from: number; to: number; line: number; col: number }

function rangeOf(node: unknown): [number, number] | null {
  const r = (node as { range?: [number, number, number] | null } | null)?.range
  return r ? [r[0], r[1]] : null
}

/**
 * AST → JS 值（迭代、文件順序 pre-order；**不用 yaml 的 toJS**，見 yamlOptions 註解）。
 * 同一趟走訪也做：顯式標籤、鍵字串化與重複、集合鍵、深度、不安全整數與非有限數位點、版本。
 *
 * - 純量值直接取組合後的 `Scalar.value`（customTags 已依 js-yaml 規則 resolve；與 toJS 對
 *   純量的結果相同——toJS 只對 bigint 另行轉換，本工具不開 intAsBigInt）。
 * - preview：映射建成一般物件，每個鍵以 `defineProperty` 寫成自有資料屬性（`__proto__`／
 *   `constructor` 不污染原型、不觸發 setter）。convert：保序 `Map`，鍵為鍵節點的 JS 值
 *   （null 鍵為 "null"；與 toJS mapAsMap 相同，另把 null 改成 js-yaml 的字串化結果）。
 * - alias：O(1) 取「文件順序中、在它之前最近一次定義」的同名 anchor（YAML 語意；js-yaml
 *   的 anchorMap 也是覆寫式）。值為同一個物件（DAG 共用，不複製）；集合在**進入時**就登記
 *   anchor，所以自參照形成真正的循環（交給 normalize 擋）。未定義或前向參照的 alias →
 *   syntax-error（帶位置）。
 * - 集合的 anchor 在其內部被重新定義（`c: &x [&x 1, *x]`、`d: *x`）：集合**結束時**再把
 *   anchor 指回該集合，所以 `d` 是 `[1, 1]` 而非 `1`。這是 js-yaml 的行為（composeNode 在
 *   集合讀完後以還原的 state.anchor 再登記一次），與 YAML 規格的「序列化順序最近一次」不同；
 *   本工具以 Swagger UI 為準（U10；golden alias-redef-inside-flow／-block／-seq 實測）。
 * - alias 不在這裡展開，展開量（alias 炸彈）由 normalize／convert 的展開預算限制。
 * - 遇到重複鍵時設 `flags.duplicateKey`（格式判定第 3 步視同 yaml 失敗，見 parse()）。
 */
function buildYaml(contents: unknown, raw: boolean, pos: PosFn, flags: { duplicateKey: boolean }): ParseResult {
  const errors: Diagnostic[] = []
  // 位點清單只留前 SITE_LIST_MAX 筆；超過後只計數、不再計算 pointer（修復批 F2）
  const unsafeIntegers: UnsafeIntegerSite[] = []
  let unsafeIntegerTotal = 0
  const nonFinite: ValueSite[] = []
  const anchors = new Map<string, AnchorDef>()
  let version: SpecVersion | null = null
  let swaggerVersion: SpecVersion | null = null
  let root: unknown = null

  const err = (message: string, node: unknown): void => {
    if (errors.length >= MAX_DIAGNOSTICS) return
    const r = rangeOf(node)
    errors.push(r ? { severity: 'error', message, ...pos(r[0], r[1]) } : { severity: 'error', message })
  }
  const register = (node: unknown, value: unknown): void => {
    const a = (node as { anchor?: string } | null)?.anchor
    if (a) anchors.set(a, { node, value })
  }
  const lookup = (alias: { source: string }): AnchorDef | undefined => {
    const def = anchors.get(alias.source)
    if (def === undefined) err(`找不到別名 *${truncate(alias.source)} 對應的錨點（錨點必須定義在別名之前）。`, alias)
    return def
  }
  const put = (into: Container | null, key: unknown, value: unknown): void => {
    if (into === null) root = value
    else if (Array.isArray(into)) into.push(value)
    else if (into instanceof Map) into.set(key, value)
    else Object.defineProperty(into, key as string, { value, writable: true, enumerable: true, configurable: true })
  }
  const checkTag = (node: unknown): void => {
    const tag = (node as { tag?: string } | null)?.tag
    if (tag === undefined) return
    const ok = isMap(node) ? tag === TAG_MAP : isSeq(node) ? tag === TAG_SEQ : SCALAR_TAGS_OK.has(tag)
    if (!ok) err(`不支援的標籤 ${truncate(tag)}（官方 Swagger UI 也無法解析）。`, node)
  }

  const stack: Work[] = [{ t: 'node', node: contents, path: null, depth: 0, into: null, key: undefined }]
  while (stack.length > 0) {
    const w = stack.pop()!
    if (w.t === 'reanchor') {
      anchors.set(w.name, w.def)
      continue
    }
    if (w.t === 'pair') {
      const { pair } = w
      const keyNode: unknown = pair.key
      checkTag(keyNode)
      let keyDef: unknown = keyNode
      if (isAlias(keyNode)) {
        const def = lookup(keyNode)
        if (def === undefined) continue
        keyDef = def.node
      }
      let keyValue: unknown = null
      if (keyDef === null || keyDef === undefined) keyValue = null
      else if (isScalar(keyDef)) keyValue = keyDef.value
      else {
        err('不支援以集合（陣列或物件）作為鍵。', keyNode)
        continue
      }
      if (!isAlias(keyNode)) register(keyNode, keyValue)
      const strKey = keyString(keyValue)
      if (w.keys.has(strKey)) {
        flags.duplicateKey = true // 即使診斷清單已滿也要記（格式判定第 3 步用）
        err(`重複的鍵「${truncate(strKey)}」。`, keyNode)
        continue
      }
      w.keys.add(strKey)
      if (w.top && (strKey === 'openapi' || strKey === 'swagger')) {
        let vn: unknown = pair.value
        if (isAlias(vn)) vn = anchors.get(vn.source)?.node
        const rawVersion = truncate(
          isScalar(vn) ? String(vn.source ?? (vn.value === null ? '' : String(vn.value))) : '',
          RAW_LITERAL_MAX_UNITS,
        )
        if (strKey === 'openapi') version = { field: 'openapi', raw: rawVersion }
        else if (!swaggerVersion) swaggerVersion = { field: 'swagger', raw: rawVersion }
      }
      // convert 的 Map 鍵保留鍵的 JS 值（數字、RawInt…），null 鍵改成 js-yaml 的 "null"；
      // preview 的物件鍵即字串化結果。
      const key = w.into instanceof Map ? (keyValue === null ? 'null' : keyValue) : strKey
      stack.push({ t: 'node', node: pair.value, path: { parent: w.path, seg: strKey }, depth: w.depth, into: w.into, key })
      continue
    }

    const node = w.node
    if (node === null || node === undefined) {
      put(w.into, w.key, null)
      continue
    }
    if (isAlias(node)) {
      const def = lookup(node)
      if (def !== undefined) put(w.into, w.key, def.value)
      continue
    }
    checkTag(node)
    if (isMap(node) || isSeq(node)) {
      const depth = w.depth + 1
      if (depth > MAX_DEPTH) {
        const r = rangeOf(node)
        return {
          kind: 'normalize-rejected',
          source: 'yaml',
          diagnostics: [tooDeepDiagnostic(pointerOf(w.path), r ? pos(r[0], r[0] + 1) : null)],
        }
      }
      // 有 anchor 的集合：先排一個 reanchor（堆疊後進先出 → 在所有子節點之後執行）
      const anchor = (node as { anchor?: string }).anchor
      if (isMap(node)) {
        const obj: Map<unknown, unknown> | Record<string, unknown> = raw ? new Map<unknown, unknown>() : {}
        put(w.into, w.key, obj)
        register(node, obj)
        if (anchor) stack.push({ t: 'reanchor', name: anchor, def: { node, value: obj } })
        const items = (node as YAMLMap<unknown, unknown>).items
        const keys = new Set<string>()
        const top = w.path === null
        for (let i = items.length - 1; i >= 0; i--) stack.push({ t: 'pair', pair: items[i]!, path: w.path, depth, keys, top, into: obj })
      } else {
        const arr: unknown[] = []
        put(w.into, w.key, arr)
        register(node, arr)
        if (anchor) stack.push({ t: 'reanchor', name: anchor, def: { node, value: arr } })
        const items = (node as YAMLSeq<unknown>).items
        for (let i = items.length - 1; i >= 0; i--) {
          stack.push({ t: 'node', node: items[i], path: { parent: w.path, seg: String(i) }, depth, into: arr, key: undefined })
        }
      }
      continue
    }
    if (isScalar(node)) {
      const value = node.value
      put(w.into, w.key, value)
      register(node, value)
      const r = rangeOf(node)
      if (!r) continue
      if (value instanceof RawInt || (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value))) {
        const src = typeof node.source === 'string' ? node.source : String(value)
        const tag = node.tag
        if ((tag === undefined || tag === TAG_INT) && resolveJsYamlInt(src)) {
          unsafeIntegerTotal++
          if (unsafeIntegers.length < SITE_LIST_MAX) {
            unsafeIntegers.push({ pointer: pointerOf(w.path), raw: truncate(src, RAW_LITERAL_MAX_UNITS), ...pos(r[0], r[1]) })
          }
        }
      } else if (typeof value === 'number' && !Number.isFinite(value)) {
        if (nonFinite.length < SITE_LIST_MAX) nonFinite.push({ pointer: pointerOf(w.path), ...pos(r[0], r[1]) })
      }
      continue
    }
    // yaml 在 JSON_SCHEMA 等價設定下不會產生其他節點（Pair 只出現在 map.items）；防禦。
    err('不支援的 YAML 節點。', node)
  }

  if (errors.length > 0) {
    errors.sort((a, b) => (a.from ?? 0) - (b.from ?? 0))
    return { kind: 'syntax-error', source: 'yaml', diagnostics: errors }
  }
  if (!isMap(contents)) {
    const what = isSeq(contents) ? '陣列' : '純量'
    const r = rangeOf(contents)
    return {
      kind: 'not-object',
      source: 'yaml',
      diagnostics: [
        { severity: 'error', message: `頂層必須是物件（mapping），目前是${what}。`, ...(r ? pos(r[0], r[1]) : {}) },
      ],
    }
  }
  return {
    kind: 'parsed',
    source: 'yaml',
    value: root,
    version: version ?? swaggerVersion,
    unsafeIntegers,
    unsafeIntegerTotal,
    nonFinite,
  }
}

// ───────────────────────────── JSON ─────────────────────────────

type JsonAttempt = { kind: 'json-invalid'; diagnostic: Diagnostic } | { kind: 'json-done'; result: ParseResult }

function isJsonWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13
}

/**
 * 嚴格 JSON（RFC 8259）文法檢查，回傳第一個錯誤的 offset 與訊息；合法則回 null。
 * 迭代實作、不依賴 JSON.parse 錯誤訊息的格式（V8 的訊息有時不帶位置）。
 */
export function locateJsonError(text: string, start: number): { offset: number; message: string } | null {
  const n = text.length
  const stack: boolean[] = [] // true = object
  type State = 'value' | 'value-or-close' | 'key' | 'key-or-close' | 'colon' | 'after'
  let state: State = 'value'
  let i = start
  const unexpected = (at: number): { offset: number; message: string } => ({
    offset: at,
    message: `JSON 語法錯誤：此處不應出現「${text[at] === '\n' ? '換行' : truncate(String.fromCodePoint(text.codePointAt(at) ?? 0), 4)}」。`,
  })
  const eof = { offset: n, message: 'JSON 語法錯誤：內容未結束。' }
  for (;;) {
    while (i < n && isJsonWs(text.charCodeAt(i))) i++
    if (i >= n) return state === 'after' && stack.length === 0 ? null : eof
    const ch = text[i]!
    switch (state) {
      case 'value':
      case 'value-or-close': {
        if (state === 'value-or-close' && ch === ']') {
          stack.pop()
          i++
          state = 'after'
          break
        }
        if (ch === '{') {
          stack.push(true)
          i++
          state = 'key-or-close'
        } else if (ch === '[') {
          stack.push(false)
          i++
          state = 'value-or-close'
        } else if (ch === '"') {
          const r = scanJsonString(text, i)
          if (typeof r !== 'number') return r
          i = r
          state = 'after'
        } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
          const r = scanJsonNumber(text, i)
          if (typeof r !== 'number') return r
          i = r
          state = 'after'
        } else {
          const lit = text.startsWith('true', i) ? 4 : text.startsWith('false', i) ? 5 : text.startsWith('null', i) ? 4 : 0
          if (!lit) return unexpected(i)
          i += lit
          state = 'after'
        }
        break
      }
      case 'key':
      case 'key-or-close': {
        if (state === 'key-or-close' && ch === '}') {
          stack.pop()
          i++
          state = 'after'
          break
        }
        if (ch !== '"') return unexpected(i)
        const r = scanJsonString(text, i)
        if (typeof r !== 'number') return r
        i = r
        state = 'colon'
        break
      }
      case 'colon':
        if (ch !== ':') return unexpected(i)
        i++
        state = 'value'
        break
      case 'after': {
        if (stack.length === 0) return unexpected(i)
        const obj = stack[stack.length - 1]
        if (ch === ',') {
          i++
          state = obj ? 'key' : 'value'
        } else if ((obj && ch === '}') || (!obj && ch === ']')) {
          stack.pop()
          i++
        } else return unexpected(i)
        break
      }
    }
  }
}

function scanJsonString(text: string, at: number): number | { offset: number; message: string } {
  const n = text.length
  let k = at + 1
  while (k < n) {
    const c = text.charCodeAt(k)
    if (c === 34) return k + 1
    if (c < 0x20) return { offset: k, message: 'JSON 語法錯誤：字串內不可含控制字元（換行請寫成 \\n）。' }
    if (c === 92) {
      const e = text[k + 1]
      if (e === 'u') {
        if (!/^[0-9a-fA-F]{4}$/.test(text.slice(k + 2, k + 6))) return { offset: k, message: 'JSON 語法錯誤：\\u 跳脫須接 4 位十六進位數字。' }
        k += 6
      } else if (e !== undefined && '"\\/bfnrt'.includes(e)) k += 2
      else return { offset: k, message: 'JSON 語法錯誤：無效的跳脫字元。' }
      continue
    }
    k++
  }
  return { offset: n, message: 'JSON 語法錯誤：字串未結束。' }
}

function scanJsonNumber(text: string, at: number): number | { offset: number; message: string } {
  const m = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?/y
  m.lastIndex = at
  const r = m.exec(text)
  const end = r && r[0] !== '-' ? at + r[0].length : at
  if (end === at) return { offset: at, message: 'JSON 語法錯誤：無效的數字。' }
  const next = text[end]
  if (next !== undefined && /[0-9.eE+-]/.test(next)) return { offset: end, message: 'JSON 語法錯誤：無效的數字。' }
  return end
}

interface JsonContainer {
  obj: boolean
  keys: Set<string> | null
  expectKey: boolean
  index: number
  key: string
  build: Map<string, unknown> | unknown[] | null
}

interface JsonPatch {
  path: string[]
  value: unknown
}

function parseStrictJson(text: string, mode: ParseMode): JsonAttempt {
  const base = text.charCodeAt(0) === BOM ? 1 : 0
  const body = base ? text.slice(1) : text
  let parsedValue: unknown
  try {
    parsedValue = JSON.parse(body)
  } catch (e) {
    const loc = locateJsonError(text, base)
    let diagnostic: Diagnostic
    if (loc === null) diagnostic = { severity: 'error', message: `JSON 語法錯誤：${errorMessage(e)}` }
    else {
      const from = Math.min(loc.offset, text.length)
      const to = Math.min(from + 1, text.length)
      diagnostic = { severity: 'error', message: loc.message, from, to, ...lineColAt(text, from) }
    }
    return { kind: 'json-invalid', diagnostic }
  }
  return { kind: 'json-done', result: scanJson(text, base, parsedValue, mode === 'convert') }
}

/**
 * JSON token 掃描（迭代；文法已由 JSON.parse 驗過才呼叫）：重複鍵、深度、不安全整數、
 * js-yaml 會讀成字串的溢位數字、頂層版本原文；convert 模式同時建出保序的 Map 樹。
 */
function scanJson(text: string, start: number, parsedValue: unknown, build: boolean): ParseResult {
  const n = text.length
  const stack: JsonContainer[] = []
  const errors: Diagnostic[] = []
  const unsafeIntegers: UnsafeIntegerSite[] = []
  let unsafeIntegerTotal = 0
  const patches: JsonPatch[] = []
  let version: SpecVersion | null = null
  let swaggerVersion: SpecVersion | null = null
  /** 頂層物件剛讀到 openapi／swagger 鍵，等待其值。 */
  let pendingVersion: 'openapi' | 'swagger' | null = null
  let root: unknown = undefined
  let line = 1
  let lineStart = 0
  for (let k = 0; k < start; k++) if (text.charCodeAt(k) === 10) (line++, (lineStart = k + 1))

  const segs = (): string[] => stack.map((c) => (c.obj ? c.key : String(c.index)))
  /** 位點／診斷用的截斷 pointer：由堆疊頂往底取片段，不建完整字串（見 `pointerTail`）。 */
  const tailPointer = (): string =>
    pointerTail(
      (function* () {
        for (let k = stack.length - 1; k >= 0; k--) {
          const c = stack[k]!
          yield c.obj ? c.key : String(c.index)
        }
      })(),
    )
  const at = (from: number, to: number): { from: number; to: number; line: number; col: number } => ({
    from,
    to,
    line,
    col: from - lineStart + 1,
  })
  const attach = (v: unknown): void => {
    const top = stack[stack.length - 1]
    if (!top) {
      root = v
      return
    }
    if (top.build instanceof Map) top.build.set(top.key, v)
    else if (Array.isArray(top.build)) top.build.push(v)
  }
  const recordVersion = (literal: string): void => {
    const raw = truncate(literal, RAW_LITERAL_MAX_UNITS)
    if (pendingVersion === 'openapi') version = { field: 'openapi', raw }
    else if (pendingVersion === 'swagger' && !swaggerVersion) swaggerVersion = { field: 'swagger', raw }
    pendingVersion = null
  }

  let i = start
  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 10) {
      line++
      lineStart = i + 1
      i++
      continue
    }
    if (c === 123 /* { */ || c === 91 /* [ */) {
      if (stack.length + 1 > MAX_DEPTH) {
        return { kind: 'normalize-rejected', source: 'json', diagnostics: [tooDeepDiagnostic(tailPointer(), at(i, i + 1))] }
      }
      if (pendingVersion) recordVersion('')
      const obj = c === 123
      const container: JsonContainer = {
        obj,
        keys: obj ? new Set() : null,
        expectKey: obj,
        index: 0,
        key: '',
        build: build ? (obj ? new Map<string, unknown>() : []) : null,
      }
      if (build) attach(container.build)
      stack.push(container)
      i++
      continue
    }
    if (c === 125 || c === 93) {
      stack.pop()
      i++
      continue
    }
    if (c === 44 /* , */) {
      const top = stack[stack.length - 1]
      if (top) {
        if (top.obj) top.expectKey = true
        else top.index++
      }
      i++
      continue
    }
    if (c === 34 /* " */) {
      const s0 = i
      let escaped = false
      i++
      while (i < n) {
        const d = text.charCodeAt(i)
        if (d === 92) {
          escaped = true
          i += 2
        } else if (d === 34) break
        else i++
      }
      i++ // 收尾引號
      const rawTok = text.slice(s0, i)
      const top = stack[stack.length - 1]
      if (top && top.obj && top.expectKey) {
        const key = escaped ? (JSON.parse(rawTok) as string) : rawTok.slice(1, -1)
        if (top.keys!.has(key)) {
          if (errors.length < MAX_DIAGNOSTICS) errors.push({ severity: 'error', message: `重複的鍵「${truncate(key)}」。`, ...at(s0, i) })
        } else top.keys!.add(key)
        top.key = key
        top.expectKey = false
        if (stack.length === 1 && (key === 'openapi' || key === 'swagger')) pendingVersion = key
        continue
      }
      const needDecoded = build || pendingVersion !== null
      const str = needDecoded ? (escaped ? (JSON.parse(rawTok) as string) : rawTok.slice(1, -1)) : ''
      if (pendingVersion) recordVersion(str)
      if (build) attach(str)
      continue
    }
    if (c === 45 /* - */ || (c >= 48 && c <= 57)) {
      const s0 = i
      let isInt = true
      i++
      while (i < n) {
        const d = text.charCodeAt(i)
        if (d >= 48 && d <= 57) i++
        else if (d === 46 || d === 101 || d === 69 || d === 43 || d === 45) {
          isInt = false
          i++
        } else break
      }
      const tok = text.slice(s0, i)
      if (pendingVersion) recordVersion(tok)
      let v: unknown
      if (isInt) {
        const num = constructJsYamlInt(tok)
        if (!Number.isFinite(num)) {
          // js-yaml：整數溢位 → 不是 int、也不是有限 float → 字串（convert 模式保留原文字面）
          v = build ? new RawNumber(tok) : tok
          if (!build) patches.push({ path: segs(), value: tok })
        } else if (!Number.isSafeInteger(num)) {
          unsafeIntegerTotal++
          if (unsafeIntegers.length < SITE_LIST_MAX) {
            unsafeIntegers.push({ pointer: tailPointer(), raw: truncate(tok, RAW_LITERAL_MAX_UNITS), ...at(s0, i) })
          }
          v = build ? new RawInt(exactIntegerDigits(tok), num, tok) : num
        } else v = num
      } else {
        const num = Number(tok)
        if (!Number.isFinite(num)) {
          v = build ? new RawNumber(tok) : tok
          if (!build) patches.push({ path: segs(), value: tok })
        } else v = num
      }
      if (build) attach(v)
      continue
    }
    if (c === 116 /* t */ || c === 102 /* f */ || c === 110 /* n */) {
      const len = c === 102 ? 5 : 4
      const tok = text.slice(i, i + len)
      if (pendingVersion) recordVersion(tok)
      if (build) attach(c === 116 ? true : c === 102 ? false : null)
      i += len
      continue
    }
    i++ // 空白、冒號
  }

  if (errors.length > 0) return { kind: 'syntax-error', source: 'json', diagnostics: errors }
  const value = build ? root : parsedValue
  const isObject = build ? value instanceof Map : typeof value === 'object' && value !== null && !Array.isArray(value)
  if (!isObject) {
    const what = Array.isArray(value) ? '陣列' : '純量'
    return { kind: 'not-object', source: 'json', diagnostics: [{ severity: 'error', message: `頂層必須是物件，目前是${what}。` }] }
  }
  if (!build) for (const p of patches) applyPatch(value, p)
  return {
    kind: 'parsed',
    source: 'json',
    value,
    version: version ?? swaggerVersion,
    unsafeIntegers,
    unsafeIntegerTotal,
    nonFinite: [],
  }
}

/** 依路徑把 JSON.parse 結果中的值換掉（以 defineProperty 寫入，`__proto__` 鍵也只動自有屬性）。 */
function applyPatch(root: unknown, patch: JsonPatch): void {
  let cur: unknown = root
  const { path } = patch
  for (let k = 0; k < path.length - 1; k++) {
    if (typeof cur !== 'object' || cur === null) return
    cur = Object.getOwnPropertyDescriptor(cur, path[k]!)?.value
  }
  if (typeof cur !== 'object' || cur === null || path.length === 0) return
  const last = path[path.length - 1]!
  if (Array.isArray(cur)) cur[Number(last)] = patch.value
  else Object.defineProperty(cur, last, { value: patch.value, writable: true, enumerable: true, configurable: true })
}
