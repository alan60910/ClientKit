/**
 * openapi-editor 主頁的純呈現邏輯（T3.0 自 `app.ts` 拆出）：使用者可見字串、編輯器標記、
 * 診斷格式、預覽覆蓋層摘要、錯誤清單項目。
 *
 * 純模組：不碰 DOM、計時器、storage；只依 `ClientOutcome` 推得要顯示的資料，DOM 寫入在
 * `view.ts`。node 與 jsdom 測試皆可直接呼叫。
 */
import type { DownloadFormat } from './download.js'
import type { SourceFlags } from './gate.js'
import {
  DEAD_ALERT,
  POISON_ALERT,
  STATE_STRINGS,
  previewTooLargeOf,
  type DeadReason,
  type PoisonReason,
  type PreviewView,
} from './state.js'
import { SITE_LIST_MAX, type ClientOutcome, type Diagnostic, type ParseOutcome } from './types.js'

// ── 使用者可見字串（PLAN 有原文者逐字；其餘 zh-Hant） ──────────────────────────

export const APP_STRINGS = {
  /** 錯誤清單：worker-timeout 的重試鈕（PLAN 原文）。 */
  retryLonger: '以較長時限重試',
  /** R4：「下載一律 LF、無 BOM，狀態列告知一次」。 */
  sourceNormalized: (flags: SourceFlags): string => {
    const parts: string[] = []
    if (flags.hadCrlf) parts.push('CRLF 換行（已轉為 LF）')
    if (flags.hadBom) parts.push('BOM（已去除）')
    return `來源檔含 ${parts.join('與 ')}；下載一律 LF、無 BOM。`
  },
  /** R5：預覽送 number（U10），大整數可能失真；下載轉換保留原文位數。 */
  unsafeInteger: (raw: string): string =>
    `整數 ${raw} 超出 ±(2^53-1)，預覽中的值可能失真（下載轉換會保留原文位數）`,
  /** 錯誤清單位點列超過上限時的收尾列（F2）。 */
  moreUnlisted: (n: number): string => `另有 ${n} 處未列出`,
  warningPrefix: '警示：',
  /** 下載停用原因的前綴（兩鈕原因不同時）。 */
  downloadReason: (label: string, reason: string): string => `${label}：${reason}`,
  // ── 預覽（T3.6）──
  /**
   * `#preview-placeholder` 平時的文字（index.html 靜態原文須與此相同，page 測試釘住）：
   * 只在還沒有 iframe 時可見——頁面腳本尚未執行、或預覽文件尚未建立。
   */
  previewLoading: '正在載入預覽…',
  /** dead 時 `#preview-placeholder` 的文字（原因與操作見預覽區上方的說明列）。 */
  previewStopped: '預覽未執行。',
  /** PLAN 原文「若沒有開啟，點此：<網址>」的前段（後接真正的 `<a>`）。 */
  linkFallback: '若沒有開啟，點此：',
  /** 狀態列 `preview` 槽位：iframe 回報最新已送 seq 的 `error`（訊息已截斷至 500 字元）。 */
  previewError: (message: string): string => `預覽錯誤：${message}`,
  /** 狀態列 `preview` 槽位：`rendered.hasErrors`。 */
  previewHasErrors: '預覽中的 Swagger UI 回報了規格錯誤，詳見預覽區。',
  /** 狀態列 `preview` 槽位：`rendered.blocked`。 */
  previewBlocked: (n: number): string => `預覽已擋下 ${n} 個外部參照或資源請求。`,
} as const

/** 狀態列的預覽槽位（iframe 錯誤、Swagger UI 錯誤、被擋的外部請求）。 */
export const PREVIEW_SLOT = 'preview'

/** dead 原因 → 說明列文字（與 reducer 的 alert 同一份表；說明列是一般 DOM，不是 live region）。 */
export function deadNotice(reason: DeadReason): string {
  return DEAD_ALERT[reason]
}

/** poisoned 原因 → 說明列文字（與 reducer 的 alert 同一份表）。 */
export function poisonNotice(reason: PoisonReason): string {
  return POISON_ALERT[reason]
}

/**
 * 預覽說明列（`#preview-notice`）的各行：dead 原因、停止自動渲染、（T3.8）超過預覽上限。
 * 都沒有回空陣列。超過預覽上限一行只在覆蓋層沒有顯示同一句時列出（`overlay === 'explain'`
 * 時覆蓋層已是這句，見 `outcomeSummary`）——有上一次成功畫面（過期）時靠這行說明原因。
 */
export function previewNoticeLines(
  v: Pick<PreviewView, 'deadReason' | 'autoRenderStopped' | 'poisonReason' | 'tooLarge' | 'overlay'>,
): string[] {
  const lines: string[] = []
  if (v.deadReason !== null) lines.push(deadNotice(v.deadReason))
  if (v.autoRenderStopped && v.poisonReason !== null) lines.push(poisonNotice(v.poisonReason))
  if (v.tooLarge !== null && v.overlay !== 'explain') {
    lines.push(STATE_STRINGS.previewTooLarge(v.tooLarge.units, v.tooLarge.maxUnits))
  }
  return lines
}

/** 狀態列 `preview` 槽位的各行。 */
export function previewStatusLines(v: Pick<PreviewView, 'error' | 'renderInfo'>): string[] {
  const lines: string[] = []
  if (v.error !== null) lines.push(APP_STRINGS.previewError(v.error.message))
  if (v.renderInfo !== null) {
    if (v.renderInfo.hasErrors) lines.push(APP_STRINGS.previewHasErrors)
    if (v.renderInfo.blocked > 0) lines.push(APP_STRINGS.previewBlocked(v.renderInfo.blocked))
  }
  return lines
}

/** 「重新載入預覽」鈕：dead 且重新載入可能有用（`unavailable` 只取決於網址，不顯示）。 */
export function showReloadButton(v: Pick<PreviewView, 'status' | 'deadReason'>): boolean {
  return v.status === 'dead' && v.deadReason !== null && v.deadReason !== 'unavailable'
}

/** 下載鈕的名稱（停用原因前綴用；與 index.html 按鈕文字一致）。 */
export const FORMAT_LABEL: Readonly<Record<DownloadFormat, string>> = { yaml: '下載 YAML', json: '下載 JSON' }

/**
 * 狀態列的語言層槽位（PLAN G1「狀態列告知一次」、R13(c)）：`state.languageOff` 期間常駐
 * `STATE_STRINGS.languageOff`，恢復即清除。polite 播報仍只在關閉時一次（reducer）。
 */
export const LANGUAGE_SLOT = 'language'

// ── 解析結果 → 呈現 ───────────────────────────────────────────────────────

export function isParseOutcome(o: ClientOutcome): o is ParseOutcome {
  return o.kind !== 'worker-timeout' && o.kind !== 'worker-failed' && o.kind !== 'request-rejected'
}

/** 推送給編輯器的標記：只有帶診斷的 parse 分類；其餘（含 worker 失敗）清空。 */
export function markersOf(o: ClientOutcome): readonly Diagnostic[] {
  switch (o.kind) {
    case 'syntax-error':
    case 'not-object':
    case 'multi-document':
    case 'normalize-rejected':
      return o.diagnostics
    default:
      return []
  }
}

/** 「第 L 行第 C 欄：message」（缺的部分省略）。 */
export function formatDiagnostic(d: Pick<Diagnostic, 'line' | 'col' | 'message'>): string {
  if (d.line !== undefined && d.col !== undefined) return `第 ${d.line} 行第 ${d.col} 欄：${d.message}`
  if (d.line !== undefined) return `第 ${d.line} 行：${d.message}`
  return d.message
}

function errorSummary(diagnostics: readonly Diagnostic[]): { count: number; line: number | undefined } {
  const errors = diagnostics.filter((d) => d.severity === 'error')
  const counted = errors.length > 0 ? errors : diagnostics
  return { count: counted.length, line: counted[0]?.line }
}

/** 預覽覆蓋層 `explain` 的摘要（與 reducer 播報同一組字串）。 */
export function outcomeSummary(o: ClientOutcome): string {
  const tooLarge = previewTooLargeOf(o)
  if (tooLarge !== null) return STATE_STRINGS.previewTooLarge(tooLarge.units, tooLarge.maxUnits)
  switch (o.kind) {
    case 'syntax-error': {
      const { count, line } = errorSummary(o.diagnostics)
      return STATE_STRINGS.syntaxError(count, line)
    }
    case 'not-object':
      return STATE_STRINGS.notObject
    case 'multi-document':
      return STATE_STRINGS.multiDocument
    case 'normalize-rejected':
      return STATE_STRINGS.normalizeRejected
    case 'object-unknown-version':
      return STATE_STRINGS.unknownVersion
    case 'worker-timeout':
      return STATE_STRINGS.workerTimeout
    case 'worker-failed':
      return STATE_STRINGS.workerFailed
    case 'request-rejected':
      return STATE_STRINGS.requestRejected
    case 'empty':
      return STATE_STRINGS.emptyOverlay
    case 'ok':
      return ''
  }
}

export interface ErrorListItem {
  severity: 'error' | 'warning'
  text: string
  /** 可跳至的 offset（UTF-16 code unit）。 */
  from?: number
  action?: 'retry'
}

/**
 * `degraded` 的列數上限：normalize 自己最多送 `SITE_LIST_MAX` 筆＋一則「另有 N 處…」彙總，
 * 所以 `SITE_LIST_MAX + 1` 以內原樣列出（不切掉彙總），超過才由第二層截斷。
 */
const DEGRADED_ROW_MAX = SITE_LIST_MAX + 1

/** `unsafeIntegerTotal` 不可信時（缺漏、非數字、小於清單長度）以清單長度計。 */
function unsafeTotalOf(o: Extract<ParseOutcome, { kind: 'ok' | 'object-unknown-version' }>): number {
  const t: unknown = o.unsafeIntegerTotal
  const listed = o.unsafeIntegers.length
  return typeof t === 'number' && Number.isFinite(t) ? Math.max(Math.trunc(t), listed) : listed
}

/**
 * 錯誤清單項目（PLAN〈主頁狀態模型〉「錯誤清單」欄）。
 *
 * 位點類清單（大整數、`degraded`）是第二層防線（修復批 F2；第一層在 parse／normalize）：
 * 大整數最多列 `SITE_LIST_MAX` 筆，`unsafeIntegerTotal` 大於已列筆數時加一列
 * 「另有 N 處未列出」（N＝總數−已列）；`degraded` 超過 `SITE_LIST_MAX + 1` 列時截到
 * `SITE_LIST_MAX` 並同樣收尾。即使 outcome 傳來更多，也不逐筆建節點。
 */
export function errorListItems(o: ClientOutcome | null): ErrorListItem[] {
  if (o === null) return []
  const fromDiag = (d: Diagnostic): ErrorListItem => {
    const item: ErrorListItem = { severity: d.severity, text: formatDiagnostic(d) }
    if (typeof d.from === 'number' && Number.isFinite(d.from)) item.from = d.from
    return item
  }
  switch (o.kind) {
    case 'syntax-error':
    case 'not-object':
    case 'multi-document':
    case 'normalize-rejected': {
      if (o.diagnostics.length > 0) return o.diagnostics.map(fromDiag)
      return [{ severity: 'error', text: outcomeSummary(o) }]
    }
    case 'empty':
      return []
    case 'ok':
    case 'object-unknown-version': {
      const items: ErrorListItem[] = []
      if (o.kind === 'object-unknown-version') items.push({ severity: 'warning', text: STATE_STRINGS.unknownVersion })
      const sites = o.unsafeIntegers.slice(0, SITE_LIST_MAX)
      for (const u of sites) {
        items.push({
          severity: 'warning',
          text: formatDiagnostic({ line: u.line, col: u.col, message: APP_STRINGS.unsafeInteger(u.raw) }),
          from: u.from,
        })
      }
      const unlisted = unsafeTotalOf(o) - sites.length
      if (unlisted > 0) items.push({ severity: 'warning', text: APP_STRINGS.moreUnlisted(unlisted) })
      const degraded = o.degraded.length > DEGRADED_ROW_MAX ? o.degraded.slice(0, SITE_LIST_MAX) : o.degraded
      for (const d of degraded) items.push({ ...fromDiag(d), severity: 'warning' })
      if (degraded.length < o.degraded.length) {
        items.push({ severity: 'warning', text: APP_STRINGS.moreUnlisted(o.degraded.length - degraded.length) })
      }
      return items
    }
    case 'worker-timeout':
      return [{ severity: 'error', text: STATE_STRINGS.workerTimeout, action: 'retry' }]
    case 'worker-failed':
      return [{ severity: 'error', text: STATE_STRINGS.workerFailed }]
    case 'request-rejected':
      return [{ severity: 'error', text: STATE_STRINGS.requestRejected }]
  }
}
