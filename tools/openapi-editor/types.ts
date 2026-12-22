/**
 * openapi-editor 共用契約型別（sprint 19 M1，協調者定稿）。
 *
 * 來源：(internal design doc)（r4）〈架構與資料流〉〈模組切分〉〈主頁狀態模型〉
 * 〈下載矩陣〉。parse.ts／normalize.ts／convert.ts／parse.worker.ts／parse-client.ts／
 * state.ts 共用；只含型別與字面常數，不得 import DOM。
 *
 * 跨 Worker 邊界的型別（`ParseOutcome`、`WorkerRequest`、`WorkerResponse`）必須可被
 * structured clone 且體積小：規格一律以 **JSON 字串** 傳遞（R11），不得帶 JS 物件樹；
 * 清單類欄位（診斷、位點、降級）一律有筆數上限，內嵌的使用者內容（鍵、pointer、原文字面
 * `raw`）一律截斷（修復批 F2／F7：`SITE_LIST_MAX`、`POINTER_MAX_UNITS`；T3.0：
 * `RAW_LITERAL_MAX_UNITS`）。例外：`specJson` 與下載的 `ConvertResult.text` 是內容本體，只受展開／
 * 轉換預算約束。
 * 新增欄位可以；改名或改語意須先回報協調者。
 */

import type { SanitizedBasename } from './filename.js'

/** 來源格式（〈下載矩陣〉格式判定程序四步的結果）。 */
export type SourceFormat = 'yaml' | 'json'

/**
 * 錯誤／警示。位置全部以 **UTF-16 code unit** 計（與 CM6 `doc.toString()` 一致，S3）：
 * `from`／`to` 為 0-based offset；`line`／`col` 為 1-based，供錯誤清單顯示。
 * 沒有位置的例外（parse 內部擲錯等）四者皆省略。
 */
export interface Diagnostic {
  severity: 'error' | 'warning'
  message: string
  from?: number
  to?: number
  line?: number
  col?: number
  /**
   * 彙總列專用：本列代表「另有 N 筆同類項目未列出」（例：normalize 的 `degraded` 超過
   * `SITE_LIST_MAX` 筆時的最後一列）。計總數時以「一般列數＋各彙總列的 `omitted`」計，
   * 不可把彙總列當成一筆（修復批 G2）。
   */
  omitted?: number
}

/**
 * 頂層版本欄位的**原文字面**（r4：YAML 取 `Scalar.source`，JSON 由 token 掃描記下原文；
 * 不可用值的 `String()`——`openapi: 3.0` 解析成數字 3，會丟掉 `.0`）。
 * `raw` 為去掉引號後的字面（`"3.0.0"` → `3.0.0`；`3.0` → `3.0`），超過 `RAW_LITERAL_MAX_UNITS`
 * 時截斷為前段＋「…」（T3.0）。
 */
export interface SpecVersion {
  field: 'openapi' | 'swagger'
  raw: string
}

/**
 * 位點清單上限（R5；sprint 19 修復批 F2）：大整數（`unsafeIntegers`）與非有限數位點每類只保留
 * 文件順序的前 100 筆（含 pointer 與位置），其餘只計數（`unsafeIntegerTotal`）。超過上限後
 * parse 不再計算 pointer——位點清單的體積因此與輸入大小無關（跨 Worker 邊界的型別必須體積小）。
 */
export const SITE_LIST_MAX = 100

/**
 * 位點 pointer 的長度上限（UTF-16 code unit）。超過時只保留尾段並加前綴「…」（見 parse.ts
 * `truncatePointer`），總長恰為此值。
 */
export const POINTER_MAX_UNITS = 200

/**
 * `UnsafeIntegerSite.raw`、`SpecVersion.raw` 的長度上限（UTF-16 code unit；T3.0，review N3）。
 * 超過時截為前 `RAW_LITERAL_MAX_UNITS` 個 unit＋「…」（不切開 surrogate pair，見 parse.ts
 * `truncate`）。320 ≥ 嚴格 JSON 中最長的有限整數字面（`-`＋309 位），所以 JSON 來源的大整數
 * 一律完整；超過的只有 YAML 的前導零（例：`0000…9223372036854775807`）與超長版本字串。
 * 兩者都只供顯示／判斷有無，下載轉換的位數來自 convert 模式的 `RawInt`，不讀這兩個欄位。
 */
export const RAW_LITERAL_MAX_UNITS = 320

/**
 * 原文中 |n| > 2^53−1 的整數字面值（R5）；預覽送 number（U10）。下載轉換保留原文位數靠的是
 * convert 模式重新解析得到的 `RawInt`，**不是**本型別的 `raw`（`raw` 只供錯誤清單顯示）。
 */
export interface UnsafeIntegerSite {
  /**
   * JSON Pointer（RFC 6901），例：`/components/schemas/Id/maximum`。超過 `POINTER_MAX_UNITS`
   * 時截斷為「…」＋尾段（僅供顯示，不保證可解析回原位置）。
   */
  pointer: string
  /**
   * 原文位數（含正負號），例：`9223372036854775807`。超過 `RAW_LITERAL_MAX_UNITS` 時截斷為
   * 前段＋「…」（僅供顯示）。
   */
  raw: string
  from: number
  to: number
  line: number
  col: number
}

/** 可渲染（會送 Swagger UI）的分類。 */
export type RenderableKind = 'ok' | 'object-unknown-version'

/** 不可渲染的 parse 分類。 */
export type RejectedKind = 'syntax-error' | 'empty' | 'not-object' | 'multi-document' | 'normalize-rejected'

export type ParseKind = RenderableKind | RejectedKind

/**
 * Worker 的解析結果（parse → normalize 之後；跨 Worker 邊界）。
 * - `source`：格式判定結果。`empty` 也帶 `source`（依首字元推定），供下載矩陣使用。
 * - `specJson`：normalize 輸出的 `JSON.stringify` 字串（R11），只在可渲染分類出現。
 * - `degraded`：normalize 的明確降級清單（例：非有限數轉 null），severity 一律 warning。
 * - `unsafeIntegers`：R5 大整數位置（可渲染分類才有意義），文件順序的前 `SITE_LIST_MAX`
 *   筆（長度 ≤ `SITE_LIST_MAX`）。
 * - `unsafeIntegerTotal`：全文大整數**總數**（≥ `unsafeIntegers.length`）；UI 的計數與
 *   「另有 N 處」提示以此為準。
 * - `degraded` 也有上限（normalize 的 MAX_DEGRADED＋一則「另有 N 處」彙總）。
 * - （T3.8，U18）可渲染分類有兩種形狀：帶 `specJson`（可送預覽），或 `specJson` 長度超過
 *   `PREVIEW_MAX_UNITS` 時由 Worker 拿掉 `specJson`、改帶 `previewTooLarge`（不送預覽，其餘
 *   欄位與下載矩陣照舊——分類仍是 ok／object-unknown-version）。以 `'specJson' in outcome`
 *   區分。
 */
export type ParseOutcome =
  | {
      kind: RenderableKind
      source: SourceFormat
      version: SpecVersion | null
      specJson: string
      unsafeIntegers: UnsafeIntegerSite[]
      unsafeIntegerTotal: number
      degraded: Diagnostic[]
    }
  | {
      kind: RenderableKind
      source: SourceFormat
      version: SpecVersion | null
      previewTooLarge: PreviewTooLarge
      unsafeIntegers: UnsafeIntegerSite[]
      unsafeIntegerTotal: number
      degraded: Diagnostic[]
    }
  | {
      kind: RejectedKind
      source: SourceFormat
      diagnostics: Diagnostic[]
    }

/** 下載轉換的目標格式。 */
export type ConvertTarget = 'yaml' | 'json'

/**
 * 下載轉換結果（Worker 內 convert.ts）。輸出一律 LF、無 BOM（R4）。
 * `unsafeIntegerCount`：輸出中大整數的**總數**（不受 `SITE_LIST_MAX` 限制）；> 0 時 UI 告知
 * 「部分 JSON 讀者會失真」（R5）。
 */
export type ConvertResult =
  | { ok: true; target: ConvertTarget; text: string; unsafeIntegerCount: number; degraded: Diagnostic[] }
  | { ok: false; target: ConvertTarget; reason: string }

/**
 * 主頁 → Worker。`id` 由 parse-client 配發（跨 Worker 實例單調遞增）；預覽的 `seq` 由
 * 呼叫端（main.ts）在排程解析時配發（PLAN〈Bridge 協定〉seq），不進 Worker 訊息。
 */
export interface WorkerRequest {
  id: number
  kind: 'preview' | 'download'
  text: string
  /** 只在 `kind: 'download'` 且需要轉換時給。 */
  target?: ConvertTarget
}

/**
 * Worker → 主頁。`convert` 只在請求帶 `target` 時出現（`analyzeAndConvert` 一律附上：
 * 下載矩陣停用格為 `{ ok: false, reason }`，供 UI 說明原因）。
 */
export interface WorkerResponse {
  id: number
  outcome: ParseOutcome
  convert?: ConvertResult
}

/**
 * Worker → 主頁：Worker 端無法給出 `WorkerResponse` 時的替代回應（T1.9）。
 * - `clone`：結果 `postMessage` 失敗（DataCloneError 等）→ client 映成 `worker-failed{clone}`。
 * - `error`：處理請求時擲錯 → `worker-failed{error-event}`。
 * - `bad-request`：請求形狀不合，或 `text` 超過 `INPUT_MAX_UNITS`（有可用 `id` 才回）。client 以
 *   該請求自己的 `text.length` 區分（T3.0）：超過上限 → `request-rejected`（Worker 正常、不
 *   terminate）；其餘（形狀不合＝協定錯誤）→ `worker-failed{error-event}`。
 */
export interface WorkerFailureResponse {
  id: number
  failure: 'clone' | 'error' | 'bad-request'
}

/**
 * Worker → 主頁：模組載入完成（T1.9）。client 據此把 `error` 事件分成
 * `load`（ready 之前：模組載入／求值失敗）與 `error-event`（ready 之後）。
 */
export interface WorkerReady {
  ready: true
}

/** Worker → 主頁的全部訊息形狀。 */
export type WorkerMessage = WorkerResponse | WorkerFailureResponse | WorkerReady

/**
 * 非 parse 結果（PLAN〈主頁狀態模型〉非 parse 結果表，r3）：由 parse-client 產生。
 * `too-long`／`language-off`／`language-on` 是 editor／gate 事件，不經 parse-client。
 * `worker-failed{terminated}`：parse-client 已 `dispose`，尚未結算的下載以此結算（T1.9）。
 * `request-rejected`（T3.0）：Worker 以 `bad-request` 拒收長度超過 `INPUT_MAX_UNITS` 的文字
 * （主頁封頂之外的第二道防線）。不是 Worker 故障：不 terminate、不重建；呈現「內容超過上限，
 * 無法解析」（polite 一次，預覽走過期規則；下載同 worker-* 以首字元推定、轉換停用）。
 */
export type WorkerFailure =
  | { kind: 'worker-timeout'; timeoutMs: number }
  | { kind: 'worker-failed'; reason: 'load' | 'error-event' | 'clone' | 'terminated' }
  | { kind: 'request-rejected' }

/** parse-client 交給 state／download 的結果。 */
export type ClientOutcome = ParseOutcome | WorkerFailure

/** 時限（r4 定案，PLAN〈Bridge 協定〉時限表）。 */
export const WORKER_TIMEOUT_MS = 10_000
export const WORKER_RETRY_TIMEOUT_MS = 20_000
export const HANDSHAKE_TIMEOUT_MS = 10_000
export const WATCHDOG_MS = 15_000
export const PARSE_DEBOUNCE_MS = 300

/** 輸入上限（U13）與語言層門檻（U12／R13 遲滯）。 */
export const INPUT_MAX_UNITS = 4_000_000
export const LANGUAGE_OFF_ABOVE = 200_000
export const LANGUAGE_ON_AT_OR_BELOW = 180_000

/**
 * normalize 深度上限（R14；2026-12-14 瀏覽器實測定案）：巢狀**容器數**（根物件算 1）
 * ≤ 98 可渲染，≥ 99 即 `normalize-rejected`。依據：Swagger UI 5.34.1 首渲 `updateSpec`
 * 以 js-yaml 解析本工具送出的 JSON 文字，物件與陣列皆在 99 層報
 * "nesting exceeded maxDepth (100)"（`__fixtures__/golden/swagger-oracle.json` 的 depth 表）。
 */
export const NORMALIZE_MAX_CONTAINER_DEPTH = 98

/**
 * anchor／alias 展開預算（sprint 19 follow-up；取代 yaml 的 maxAliasCount）。parse 建出的值
 * 以 alias 共用子樹（DAG），只有在「展開」時（normalize 走訪＋JSON.stringify、YAML→JSON
 * 下載輸出）才會放大；超過任一上限即中止，不先產出超大字串：預覽 `normalize-rejected`、
 * 下載 `{ ok: false }`，訊息皆為「展開 anchor／alias 後內容過大」。
 *
 * 2026-12-15 node 24（vitest）實測，輸入皆 ≈ INPUT_MAX_UNITS（3.7–3.9 M）：
 * - 寫實規格（無 alias）：YAML 12 萬值／緊湊 2.9 M；JSON 9 萬值／2.1 M。
 * - 寫實＋共用 errors／params anchor（每個 operation 約 1 KB）：140 萬值、緊湊 25.7 M、
 *   縮排 JSON 68.3 M，analyze 2.3 s。
 * - 極端重用（每個 170 字元的 operation 都引用 3 KB 共用區塊，展開 ×20）：417 萬值、
 *   緊湊 73.1 M，analyze 4.0 s 通過；縮排 JSON 202 M → 下載被拒。
 * - 無 alias 時每單位輸入最多產生 0.5 個值（`[0,0,…]`），4 M 輸入 ≤ 200 萬值。
 * - billion laughs 10×12：在 1000 萬值處中止 0.60 s、heap Δ 40 MB；800 萬值約 0.5 s。
 *   1 MB 字串 × 100 個 alias：在 1 億字元處中止 0.35 s、heap Δ 2 MB。
 */
export const EXPANSION_MAX_NODES = 8_000_000
/**
 * 預覽 JSON（緊湊，送 Swagger UI 的 specJson）展開後的長度上限，UTF-16 code unit。超過即
 * `normalize-rejected`（下載轉換也停用）。可送進預覽的長度另受 `PREVIEW_MAX_UNITS` 限制。
 */
export const EXPANSION_MAX_OUTPUT_UNITS = 100_000_000

/**
 * 預覽專用上限（T3.8，U18，使用者 2026-12-17 裁決）：緊湊 specJson 的長度（UTF-16 code unit）
 * ≤ 此值才送預覽；超過時 Worker 回應的 outcome 不帶 `specJson`、改帶 `previewTooLarge`
 * （字串不跨到主頁），主頁不送 render、預覽區顯示「規格太大，無法預覽」，診斷、錯誤清單與
 * 下載（含轉換）照常。依據：M3 交接 5 實測（真 Edge 159，4× 節流）首渲 20M 為 9.2–10.5 s、
 * 73M 每次觸發 15 s watchdog；16M＝4 × `INPUT_MAX_UNITS`，4× 最壞首渲估 8.5–9 s，對 watchdog
 * 約 1.7 倍餘裕。`EXPANSION_MAX_OUTPUT_UNITS` 維持 1 億（下載轉換與診斷仍需要）。
 */
export const PREVIEW_MAX_UNITS = 16_000_000

/** （T3.8）specJson 超過預覽上限：實際長度與當時採用的上限（皆為 UTF-16 code unit）。 */
export interface PreviewTooLarge {
  units: number
  maxUnits: number
}
/**
 * 格式轉換下載的輸出長度上限，UTF-16 code unit，**兩個方向都適用**（超過即 `{ ok: false }`，
 * 同格式的原文下載不受影響）：
 * - YAML→JSON（2 空格縮排）：縮排使其為緊湊版的 1.8–2.8 倍，alias 另會展開。
 * - JSON→YAML（區塊樣式）：沒有 alias，但每層縮排 2 格、每行都重複前導空白，深巢狀時輸出
 *   約為輸入的 98 倍（96 層巢狀：輸入 100K → 輸出 9.8M）。
 * 兩者皆由輸出器邊輸出邊計費，不先組出超大字串。1 億字元的下載檔已遠超實用。
 */
export const CONVERT_MAX_OUTPUT_UNITS = 100_000_000

/**
 * 主頁開機內容（`app.ts` `BootDeps.initial`；草稿還原 `drafts.ts` `restoreDraft` 的結果）。
 */
export interface InitialContent {
  /** 已過長度上限檢查（`doc` 不經 transaction、不受封頂）。 */
  text: string
  /** 同 editor.ts `Basename`（`{ base, yml }`）。 */
  basename: SanitizedBasename
  /** 開機哨兵為 `'1'` → 手動預覽模式。 */
  manualPreview?: boolean
}
