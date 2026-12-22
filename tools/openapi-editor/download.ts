/**
 * openapi-editor 下載（sprint 19 T2.4；PLAN r4〈下載矩陣〉、R4、R5、〈檔名〉第 8 步）。
 *
 * 分三層，main.ts 只接最外層：
 * 1. 純邏輯（node 可測）：
 *    - `buttonStates(outcome, text)`：兩個按鈕（下載 YAML／下載 JSON）的啟用狀態，完全照矩陣。
 *    - `buildDownload(...)`：依「點擊當下」的新結果產生 `{ filename, mimeType, text, notices }`
 *      或 `{ ok: false, reason }`。
 * 2. DOM 殼層：`triggerDownload(doc, file)`——Blob＋`<a download>`＋`createObjectURL`，點一次、
 *    移除、延後 `revokeObjectURL`。每次呼叫恰好一個檔案。
 * 3. 點擊流程：`createDownloadController(deps).download(format)`。
 *
 * ── 矩陣（PLAN〈下載矩陣〉；「同格式」＝下載格式等於來源格式） ──
 * - `ok`／`object-unknown-version`：同格式＝原文（LF、無 BOM）；另一格式＝轉換（Worker 的
 *   convert.ts）。
 * - `syntax-error`／`not-object`／`normalize-rejected`：同格式＝原文（可存半成品）；轉換停用。
 * - `multi-document`：YAML 原文；JSON 停用。（JSON 來源不會出現此分類；型別允許時採通用原因。）
 * - `empty`：兩鈕停用。
 * - `worker-timeout`／`worker-failed`／`request-rejected`（T3.0）：沒有來源可用，以「去掉前導空白
 *   （含 BOM）後首字元是否為 `{`／`[`」推定；同格式原文，轉換停用並提示重試（`request-rejected`
 *   提示「內容超過上限」，不提示重試）。空白內容兩鈕停用（比照 `empty`）。
 * - `null`（尚無任何結果，例如剛開頁）：同樣以首字元推定；空白內容兩鈕停用，否則同格式原文、
 *   另一格式暫定 `convert`（可按）——點擊時一律重新解析，由新結果定案。
 *
 * ── 文字與告知 ──
 * - 原文格：用**點擊當下**的文字，在主頁端做 R4 正規化（`toDownloadText`：CRLF／CR → LF、去開頭
 *   BOM、不補結尾換行；與 Worker 端 `convert.ts` 的 `toLfNoBom` 逐字一致，測試鎖住）。不 import
 *   `convert.ts`——那會把 `parse.ts` 與 yaml 解析器拉進主頁 bundle。原文格不附任何告知（原文位數
 *   原樣保留，R5 只對轉換格告知）。
 * - 轉換格：用 Worker 回的 `convert.text`（再過一次 `toDownloadText` 防禦）。`unsafeIntegerCount > 0`
 *   → R5 告知「部分 JSON 讀者會失真」；`degraded` 非空 → 列出（最多 20 項，其餘以「另有 N 處」收尾）。
 *   `convert.ok === false` 時 `reason` 視為不透明的顯示文字，原樣交給 UI。
 * - MIME 只有 `application/yaml`／`application/json`（不得是 `text/html`）。
 * - 檔名：`downloadFilename(base, 下載格式, yml)`——副檔名只由下載格式決定，`.yml` 只在下載 YAML
 *   且來源為 `.yml` 時保留。
 *
 * 模組頂層不碰 DOM。
 */
import { downloadFilename, type SanitizedBasename } from './filename.js'
import type { ParseClient, RequestOptions } from './parse-client.js'
import {
  WORKER_RETRY_TIMEOUT_MS,
  type ClientOutcome,
  type ConvertResult,
  type ConvertTarget,
  type Diagnostic,
  type ParseOutcome,
  type SourceFormat,
} from './types.js'

/** 下載格式（＝轉換目標格式）。 */
export type DownloadFormat = ConvertTarget

export type DownloadMimeType = 'application/yaml' | 'application/json'

export const MIME_TYPES: Readonly<Record<DownloadFormat, DownloadMimeType>> = Object.freeze({
  yaml: 'application/yaml',
  json: 'application/json',
})

export type ButtonMode = 'original' | 'convert' | 'disabled'

export interface ButtonState {
  enabled: boolean
  mode: ButtonMode
  /** 停用時的說明（顯示給使用者）。 */
  reason?: string
}

export type ButtonStates = Record<DownloadFormat, ButtonState>

// ───────────────────────────── 使用者可見字串 ─────────────────────────────

export const EMPTY_REASON = '沒有內容可下載。'
export const RETRY_HINT_TIMEOUT = '解析逾時，暫時無法轉換格式；請重試後再下載。'
export const RETRY_HINT_FAILED = '解析程序發生錯誤，暫時無法轉換格式；請重試後再下載。'
export const RETRY_HINT_TERMINATED = '解析程序已停止，無法轉換格式；請重新整理頁面後再試。'
export const MISSING_CONVERT_REASON = '沒有取得轉換結果，請再按一次下載重試。'
/** T3.0：Worker 拒收超過上限的內容（`request-rejected`）——重試也不會過，所以不提示重試。 */
export const REJECTED_REASON = '內容超過上限，無法轉換格式；可下載原格式。'
export const BIG_INTEGER_NOTICE_PHRASE = '部分 JSON 讀者會失真'

const SYNTAX_ERROR_REASON = '內容有語法錯誤，無法轉換格式；請先修正，或下載原格式。'
const NOT_OBJECT_REASON = '頂層不是物件，不是有效的 OpenAPI 文件，無法轉換格式。'
const NORMALIZE_REJECTED_REASON = '內容無法表示為 JSON（循環參照或巢狀過深），無法轉換格式。'
const MULTI_DOCUMENT_REASON = 'JSON 無法表示多個 YAML 文件，無法轉換為 JSON。'
const GENERIC_CONVERT_REASON = '目前內容無法轉換格式。'

/** 列出降級時最多列幾項（其餘以「另有 N 處」收尾）。 */
export const MAX_DEGRADED_NOTICES = 20

export function bigIntegerNotice(count: number): string {
  return `轉換結果有 ${count} 個超出 ±(2^53-1) 的整數，已保留原文位數；${BIG_INTEGER_NOTICE_PHRASE}。`
}

function degradedNotices(degraded: readonly Diagnostic[]): string[] {
  // normalize 最多送 SITE_LIST_MAX 筆＋一則彙總列（帶 `omitted`）；彙總列不算一筆、也不列出，
  // 總數＝一般列數＋各彙總列的 omitted（修復批 G2）。
  const rows = degraded.filter((d) => d.omitted === undefined)
  const total = degraded.reduce((n, d) => n + (d.omitted ?? 1), 0)
  if (total === 0) return []
  const out = [`轉換時有 ${total} 處值無法原樣表示，已降級：`]
  const shown = rows.slice(0, MAX_DEGRADED_NOTICES)
  for (const d of shown) {
    if (d.line !== undefined && d.col !== undefined) out.push(`第 ${d.line} 行第 ${d.col} 欄：${d.message}`)
    else if (d.line !== undefined) out.push(`第 ${d.line} 行：${d.message}`)
    else out.push(d.message)
  }
  if (total > shown.length) out.push(`另有 ${total - shown.length} 處未列出。`)
  return out
}

// ───────────────────────────── 純邏輯 ─────────────────────────────

/**
 * 首字元推定來源格式（PLAN 格式判定第 1 步）：去掉前導空白（`trimStart` 含 U+FEFF）後首字元是
 * `{`／`[` → JSON，否則 YAML。只用於沒有 parse 結果可用時。
 */
export function inferSource(text: string): SourceFormat {
  const c = text.trimStart().charAt(0)
  return c === '{' || c === '[' ? 'json' : 'yaml'
}

/** R4：CRLF／CR → LF，去開頭 BOM，不補結尾換行（與 convert.ts `toLfNoBom` 一致）。 */
export function toDownloadText(text: string): string {
  const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return t.replace(/\r\n?/g, '\n')
}

function isParseOutcome(o: ClientOutcome): o is ParseOutcome {
  return o.kind !== 'worker-timeout' && o.kind !== 'worker-failed' && o.kind !== 'request-rejected'
}

const ORIGINAL: ButtonState = { enabled: true, mode: 'original' }
const CONVERT: ButtonState = { enabled: true, mode: 'convert' }
const disabled = (reason: string): ButtonState => ({ enabled: false, mode: 'disabled', reason })

function convertDisabledReason(outcome: ParseOutcome, format: DownloadFormat): string {
  switch (outcome.kind) {
    case 'syntax-error':
      return SYNTAX_ERROR_REASON
    case 'not-object':
      return NOT_OBJECT_REASON
    case 'normalize-rejected':
      return NORMALIZE_REJECTED_REASON
    case 'multi-document':
      return format === 'json' ? MULTI_DOCUMENT_REASON : GENERIC_CONVERT_REASON
    default:
      return GENERIC_CONVERT_REASON
  }
}

function failureHint(outcome: Exclude<ClientOutcome, ParseOutcome>): string {
  if (outcome.kind === 'worker-timeout') return RETRY_HINT_TIMEOUT
  if (outcome.kind === 'request-rejected') return REJECTED_REASON
  return outcome.reason === 'terminated' ? RETRY_HINT_TERMINATED : RETRY_HINT_FAILED
}

/** 單一按鈕的矩陣狀態。 */
export function buttonState(outcome: ClientOutcome | null, text: string, format: DownloadFormat): ButtonState {
  if (outcome === null || !isParseOutcome(outcome)) {
    // 沒有 parse 結果可用：空白內容一律停用（對齊矩陣 `empty` 列），否則以首字元推定。
    if (text.trim() === '') return disabled(EMPTY_REASON)
  }
  if (outcome === null) {
    return format === inferSource(text) ? { ...ORIGINAL } : { ...CONVERT }
  }
  if (!isParseOutcome(outcome)) {
    return format === inferSource(text) ? { ...ORIGINAL } : disabled(failureHint(outcome))
  }
  if (outcome.kind === 'empty') return disabled(EMPTY_REASON)
  if (format === outcome.source) return { ...ORIGINAL }
  if (outcome.kind === 'ok' || outcome.kind === 'object-unknown-version') return { ...CONVERT }
  return disabled(convertDisabledReason(outcome, format))
}

/** 兩個按鈕的矩陣狀態（main.ts 依此設定 `disabled` 與說明）。 */
export function buttonStates(outcome: ClientOutcome | null, text: string): ButtonStates {
  return { yaml: buttonState(outcome, text, 'yaml'), json: buttonState(outcome, text, 'json') }
}

export interface DownloadFile {
  filename: string
  mimeType: DownloadMimeType
  text: string
}

export interface BuildDownloadInput {
  format: DownloadFormat
  /** 點擊當下重新解析的結果（不是 debounce 快取）。 */
  outcome: ClientOutcome
  /** 同一請求帶 `target === format` 時 Worker 回的轉換結果；轉換格必備。 */
  convert?: ConvertResult | undefined
  /** 點擊當下的文字（原文格的內容來源）。 */
  text: string
  base: string
  yml: boolean
}

export type BuildDownloadResult = ({ ok: true; notices: string[] } & DownloadFile) | { ok: false; reason: string }

/** 依矩陣產生下載內容（或失敗原因）。永不擲錯。 */
export function buildDownload(input: BuildDownloadInput): BuildDownloadResult {
  const { format, outcome, convert, text, base, yml } = input
  const state = buttonState(outcome, text, format)
  if (state.mode === 'disabled') return { ok: false, reason: state.reason ?? GENERIC_CONVERT_REASON }

  const filename = downloadFilename(base, format, yml)
  const mimeType = MIME_TYPES[format]

  if (state.mode === 'original') {
    return { ok: true, filename, mimeType, text: toDownloadText(text), notices: [] }
  }

  if (convert === undefined || convert.target !== format) return { ok: false, reason: MISSING_CONVERT_REASON }
  if (!convert.ok) return { ok: false, reason: convert.reason }
  const notices: string[] = []
  if (convert.unsafeIntegerCount > 0) notices.push(bigIntegerNotice(convert.unsafeIntegerCount))
  notices.push(...degradedNotices(convert.degraded))
  return { ok: true, filename, mimeType, text: toDownloadText(convert.text), notices }
}

// ───────────────────────────── DOM 殼層 ─────────────────────────────

/**
 * `revokeObjectURL` 的延遲。點擊後瀏覽器是**非同步**開始讀 blob URL 的；同一個 task 內就撤銷，
 * 在部分瀏覽器（Firefox、舊版 Safari）會讓下載失敗或得到空檔。下一個 task（0 ms，room-layout-planner
 * `io-json.ts` 的作法）在現行 Chromium 已足夠，但失敗是靜默的、代價高；多持有 Blob 幾秒的代價只是
 * 記憶體，所以留一段有界的安全邊際。上界：原文格 ≤ 4,000,000 code unit（`INPUT_MAX_UNITS`），
 * 轉換格 ≤ 100,000,000 code unit（`CONVERT_MAX_OUTPUT_UNITS`；Blob 為 UTF-8，ASCII 約 100 MB、
 * 非 ASCII 最多約 300 MB）——轉換下載時這 10 s 內可能多持有上百 MB。
 */
export const REVOKE_DELAY_MS = 10_000

export interface ObjectUrlApi {
  createObjectURL(blob: Blob): string
  revokeObjectURL(url: string): void
}

export interface TriggerDownloadOptions {
  /** 預設 `globalThis.URL`。 */
  url?: ObjectUrlApi
  /** 預設 `globalThis.setTimeout`。 */
  setTimeout?: (fn: () => void, ms: number) => unknown
}

/**
 * 觸發**恰好一個**檔案下載：Blob（type＝MIME）→ object URL → 暫時的隱藏 `<a download>`
 * → `click()` → 移除 → `REVOKE_DELAY_MS` 後 `revokeObjectURL`。`click()` 擲錯時仍移除並排程撤銷，
 * 錯誤往上拋。
 */
export function triggerDownload(doc: Document, file: DownloadFile, options: TriggerDownloadOptions = {}): void {
  const urlApi = options.url ?? URL
  const schedule = options.setTimeout ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const blob = new Blob([file.text], { type: file.mimeType })
  const href = urlApi.createObjectURL(blob)
  const a = doc.createElement('a')
  a.href = href
  a.download = file.filename
  a.rel = 'noopener'
  a.hidden = true
  try {
    ;(doc.body ?? doc.documentElement).append(a)
    a.click()
  } finally {
    a.remove()
    schedule(() => urlApi.revokeObjectURL(href), REVOKE_DELAY_MS)
  }
}

// ───────────────────────────── 點擊流程 ─────────────────────────────

export interface DownloadControllerDeps {
  client: Pick<ParseClient, 'requestDownload'>
  /** 點擊當下的編輯器內容（`view.state.doc.toString()`）。 */
  getText: () => string
  /** 目前的 basename（`sanitizeBasename` 的輸出）。 */
  getBasename: () => SanitizedBasename
  /** `true`：請求待決中，兩個下載按鈕都要停用；`false`：恢復依 `buttonStates` 決定。 */
  onBusyChange: (busy: boolean) => void
  /** 下載成功且有告知（R5 大整數、降級清單）時呼叫一次。 */
  onNotice: (notices: string[]) => void
  /** 這次點擊沒有產生檔案的原因（停用格、轉換失敗、逾時、例外）。 */
  onError: (message: string) => void
  /** 實際觸發下載；main.ts 傳 `(f) => triggerDownload(document, f)`。 */
  trigger: (file: DownloadFile) => void
}

/** `ignored`：上一次點擊仍待決，本次忽略（不排隊）。 */
export type DownloadAttempt = 'downloaded' | 'failed' | 'ignored'

export interface DownloadController {
  download(format: DownloadFormat): Promise<DownloadAttempt>
  isBusy(): boolean
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * 點擊流程：
 * 1. 待決中再呼叫 → 直接回 `ignored`（S2：同分頁沒有新點擊的第二次程式下載不會落地，所以絕不
 *    讓兩筆同時待決，也不排隊）。待決期間 `onBusyChange(true)`，UI 應停用兩個按鈕。
 * 2. 讀**當下**文字與 basename（只讀一次、都在第一個 await 之前，之後的請求與檔名都用這份
 *    快照），送 download 類請求重新解析。
 *    是否帶 `target`：先以首字元推定來源——推定與下載格式不同才帶 `target`（同格式不帶，
 *    parse-client 可重用同文字的最近結果）。推定只是猜測（`{openapi: 3.0.0}` 是 YAML 來源）：
 *    新結果判定為轉換格卻沒有對應的 convert 時，以同一份快照補送一次帶 `target` 的請求（最多
 *    一次；補送逾時／失敗 → 提示重試，不退回首字元推定）；新結果判定為原文格時，帶了 `target`
 *    也一律用快照原文。
 * 3. 依**新結果**套矩陣，成功則 `trigger` 恰一次，再 `onNotice`（有告知時）；失敗 `onError`。
 * 4. 上一次下載逾時 → 下一次以 `WORKER_RETRY_TIMEOUT_MS` 重試（parse-client 的下載重試約定）；
 *    取得 parse 結果後恢復預設時限。
 */
export function createDownloadController(deps: DownloadControllerDeps): DownloadController {
  let busy = false
  let retryLonger = false

  async function run(format: DownloadFormat): Promise<DownloadAttempt> {
    // 點擊當下的快照：文字與 basename 都在第一個 await 之前讀（待決期間換檔不影響這次下載）。
    const text = deps.getText()
    const { base, yml } = deps.getBasename()
    const options: RequestOptions | undefined = retryLonger ? { timeoutMs: WORKER_RETRY_TIMEOUT_MS } : undefined
    const guessTarget = inferSource(text) === format ? undefined : format
    let result = await deps.client.requestDownload(text, guessTarget, options)
    if (
      isParseOutcome(result.outcome) &&
      buttonState(result.outcome, text, format).mode === 'convert' &&
      result.convert?.target !== format
    ) {
      const second = await deps.client.requestDownload(text, format, options)
      if (!isParseOutcome(second.outcome)) {
        // 第一筆已判定為轉換格（來源已知），不能再退回首字元推定——那會把 YAML flow mapping
        // 當成 JSON 原文下載。轉換沒有完成 → 提示重試。
        retryLonger = second.outcome.kind === 'worker-timeout'
        deps.onError(failureHint(second.outcome))
        return 'failed'
      }
      result = second
    }
    retryLonger = result.outcome.kind === 'worker-timeout'

    const built = buildDownload({ format, outcome: result.outcome, convert: result.convert, text, base, yml })
    if (!built.ok) {
      deps.onError(built.reason)
      return 'failed'
    }
    deps.trigger({ filename: built.filename, mimeType: built.mimeType, text: built.text })
    if (built.notices.length > 0) deps.onNotice(built.notices)
    return 'downloaded'
  }

  return {
    isBusy: () => busy,

    async download(format: DownloadFormat): Promise<DownloadAttempt> {
      if (busy) return 'ignored'
      busy = true
      try {
        deps.onBusyChange(true)
        return await run(format)
      } catch (e) {
        deps.onError(`下載失敗：${errorMessage(e)}`)
        return 'failed'
      } finally {
        busy = false
        deps.onBusyChange(false)
      }
    },
  }
}
