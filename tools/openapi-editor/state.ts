/**
 * openapi-editor 主頁複合狀態機（parse × preview × bridge）。sprint 19 T1.6。
 *
 * 來源：(internal design doc)（r4）〈Bridge 協定（單一狀態機）〉
 * 〈主頁狀態模型〉〈草稿（R6）〉開機哨兵。
 *
 * 純模組：不碰 DOM、計時器、storage。時間由事件上的 `now`（ms）注入；副作用以
 * `StateEffect` 資料回傳，由 app.ts／bridge.ts／storage.ts 依序執行（**效果陣列
 * 的順序有意義**：`sentinel-set` 一律排在對應的 `send-render` 之前）。
 *
 * ── 名詞 ──
 * - `latestParseSeq`：最新「排程解析」的 seq（PLAN：seq 在排程時配發、單調遞增）。
 * - `latest`：最新 seq 的解析結果（結果未到時仍是上一個 seq 的結果）。
 * - `lastRenderable`：最新的可渲染 spec（ok／object-unknown-version）。**待送一格**
 *   即由它推得：`lastRenderable.seq > sentSeq` 就是「尚未送到目前這個 iframe 的
 *   最新一份」——handshaking 期間存著、ready 時送出、rebuild 後重送，都是同一件事。
 *   `empty` 會清掉它（重置 last-success，不再重送 empty 之前的舊規格）。
 * - `sentSeq`：送到**目前這個 iframe 實例**的最新 seq（rebuild／dead 歸零）。
 * - `displayedSeq`：目前 iframe 已確認畫出的最新 seq（`rendered`；rebuild／dead／
 *   `empty` 歸零）。即 last-success。
 *
 * ── 預覽判定式（PLAN〈主頁狀態模型〉，r3） ──
 * `current ⟺ displayedSeq === latestParseSeq 且該 seq 可渲染`；否則有 displayedSeq
 * 時 `stale`，沒有時 `none`；另有 `error`（iframe 回報該最新 seq 的 `error`）與 `dead`。
 * 比較對象是 **latestParseSeq**，不是 sentSeq（PLAN 序列 (3) 即在防此誤）。`error` 的訊息
 * （`previewView().error`）則留到較新的 `rendered`、`empty` 或換 iframe 才清，供狀態列顯示。
 *
 * ── 設計決策（PLAN 未明寫處，取保守解；交付紀錄另列） ──
 * 1. 只採 `seq === latestParseSeq` 的解析結果（latest-wins）；較舊、重複、未排程的
 *    seq 一律丟棄，不播報、不動 last-renderable。
 * 2. watchdog 計時起點：由「沒有未確認 seq」變成「有」的那次送出時刻；之後任何
 *    來自 iframe 的訊息（含中間 seq 的 `rendered`／`error`、`open-link` 等）重置；
 *    rendering 中再送（持續打字）不重置。判死條件為**超過** `WATCHDOG_MS`
 *    （`now - base > WATCHDOG_MS`），所以排程的 deadline 是 `base + WATCHDOG_MS + 1`
 *    （多留 1 ms：`now` 可為小數，計時器延遲會截成整數 ms，到點時仍已「超過」，不會空轉）。
 *    握手逾時同一口徑。`now` 須來自單調時鐘（app.ts），系統時間倒退才不會延後判死。
 * 3. `error{seq:0}`（`NO_RENDER_SEQ`，不屬任何 render，例如握手期 vendor 載入失敗）：
 *    在 handshaking／idle／rendering 一律視為 **bridge 失效 → dead（vendor-error）**：
 *    teardown＋alert，不 poison（不是內容造成）、不自動 rebuild（換新 iframe 修不好
 *    vendor）、**不**當作任何 render 的回覆（不清哨兵、不結束 rendering）。
 * 4. 自動 rebuild 的額度：load#2／watchdog 致死時，若「曾送出過的最大 seq」大於
 *    上次自動 rebuild 時記下的值才自動 rebuild，否則 dead 等使用者按「重新載入
 *    預覽」。因此同一 poisoned seq 最多自動一次，從未送出任何 seq 時的 load#2
 *    也只自動一次（避免迴圈）；額度只在送出更新的 seq 後恢復。
 * 5. poison 對象是**目前 iframe 的最新已送 seq**（中間 seq 卡住時無從得知是哪個，
 *    取最新者：rebuild 後要重送的正是它）。目前 iframe 未送任何 seq 時不 poison。
 * 6. 「仍要渲染」只在停止自動渲染時有效：bridge 可用即送，dead 時先 rebuild（經
 *    待送格於 ready 送出）。被強制送出的 seq 若再度致死，額度已用完 → dead；手動
 *    重新載入後仍不自動重送它。強制送出後收到該 seq 的 `rendered` 即解除 poison。
 *    「仍要渲染」同時退出手動預覽模式（兩者是同一種使用者明確要求）。
 * 7. 手動「重新載入預覽」不重送 poisoned seq（仍顯示停止狀態，需再按「仍要渲染」）；
 *    「仍要渲染」後尚未確認就按重新載入，先前的放行也作廢。
 * 8. dead 期間的新可渲染結果只進待送格，不自動 rebuild；需使用者重新載入。
 * 9. 「預覽已更新」：從錯誤（syntax-error／not-object／multi-document／
 *    normalize-rejected／worker-timeout／worker-failed／request-rejected，以及 T3.8 的「超過預覽
 *    上限」）恢復後，等到預覽**確認為
 *    current**（對應的 `rendered` 到達）才播——parse 當下預覽尚未更新，手動模式／
 *    poisoned／dead 時更不會更新。`object-unknown-version` 與 `empty` 不算錯誤狀態。
 * 10. `too-long`：播一次後，直到內容變更（下一次 `parse-scheduled`）前不重播。
 * 11. iframe 最新 seq 的 `error` 只顯示在狀態列（`previewView().error`），不播報
 *     （PLAN 播報表未列）。手動預覽模式的「按下預覽以渲染」提示由 view.ts 依
 *     `previewView().manualMode` 常駐顯示，不經播報。
 * 12. 握手逾時不自動 rebuild（PLAN 狀態圖：逾時 → dead → 手動 rebuild）。
 * 13. 首個 iframe 由 app.ts 開機時經工廠建立（initialState 為 `creating`）；
 *     load 次數由 bridge.ts 計：第一次 → `iframe-loaded`，之後 → `iframe-navigated`。
 * 14. （T3.6）`preview-unavailable`（預覽文件無法組出）只在 `creating` 有效 → dead
 *     （`unavailable`）：teardown＋alert（`previewUnavailable`，不叫使用者按重新載入）、不
 *     poison、不自動 rebuild。手動 `rebuild-requested` 仍照常走工廠（結果相同，再進 dead）；
 *     view 在此原因下不顯示重新載入鈕。與 `iframe-error{seq:0}`（vendor-error）分開：後者
 *     可能來自不可信的 iframe，不能以訊息文字區分。
 * 15. （T3.8，U18）可渲染但 specJson 超過 `PREVIEW_MAX_UNITS`（outcome 帶 `previewTooLarge`、
 *     沒有 `specJson`）：分類仍是 ok／object-unknown-version（下載矩陣、錯誤清單照舊），預覽面
 *     比照 syntax-error——不進 lastRenderable、不送 render，bridge 維持原相位（idle 就留 idle；
 *     rendering 中的舊 seq 照常由其 `rendered`／watchdog 收尾），不 poison；有上一次成功畫面時
 *     保留＋過期徽章，沒有時 `explain` 覆蓋層。播報 polite 一次（去重鍵不含大小），之後恢復為
 *     可預覽的 ok 時於 current 播「預覽已更新」。
 */

import { NO_RENDER_SEQ } from './bridge-protocol.js'
import {
  HANDSHAKE_TIMEOUT_MS,
  WATCHDOG_MS,
  type ClientOutcome,
  type Diagnostic,
  type ParseOutcome,
  type PreviewTooLarge,
  type RenderableKind,
} from './types.js'

// ── 使用者可見字串（zh-Hant；PLAN 有原文者逐字） ───────────────────────────

/** 非負整數加千分位（`16000001` → `16,000,001`）；不依賴執行環境的 locale。 */
export function groupDigits(n: number): string {
  return String(Math.max(0, Math.trunc(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export const STATE_STRINGS = {
  /** ok 從錯誤恢復（PLAN 原文）。 */
  previewUpdated: '預覽已更新',
  /** syntax-error：錯誤數＋第一個錯誤的行號（沒有行號則省略）。 */
  syntaxError: (count: number, line: number | undefined): string =>
    line === undefined ? `語法錯誤 ${count} 個` : `語法錯誤 ${count} 個，第一個在第 ${line} 行`,
  notObject: '頂層不是物件（字串、陣列或純量），無法預覽',
  multiDocument: '只支援單一文件，無法預覽',
  normalizeRejected: '內容含循環參照、過深巢狀或無法表示的值，無法預覽',
  unknownVersion: '缺少 openapi／swagger 版本欄位，預覽由 Swagger UI 顯示其錯誤',
  workerTimeout: '解析逾時，可改以較長時限重試',
  workerFailed: '解析器無法執行，請重新載入頁面',
  /** T3.0：Worker 拒收超過 INPUT_MAX_UNITS 的內容（與 `tooLong` 同口徑；變更已套用，只是不解析）。 */
  requestRejected: '內容超過上限，無法解析',
  /**
   * T3.8（U18）：specJson 超過預覽上限（`PREVIEW_MAX_UNITS`）。播報、預覽說明列、覆蓋層同一字串；
   * 數字為完整位數加千分位（以「萬」四捨五入時 16,000,001 會顯示成與上限相同）。
   */
  previewTooLarge: (units: number, maxUnits: number): string =>
    `規格太大，無法預覽（展開後 ${groupDigits(units)} 字元，上限 ${groupDigits(maxUnits)}）；編輯、錯誤清單與下載不受影響`,
  /** PLAN 原文。 */
  tooLong: '內容超過上限，變更未套用',
  /** PLAN 原文（R13：關閉時播一次，恢復不播）。 */
  languageOff: '文件較大，已關閉語法高亮',
  /** PLAN「此內容使預覽離開文件／停止回應，已停止自動渲染」拆成兩句。 */
  poisonedNavigated: '此內容使預覽離開文件，已停止自動渲染',
  poisonedWatchdog: '此內容使預覽停止回應，已停止自動渲染',
  deadManual: '預覽已停止運作，請按「重新載入預覽」',
  handshakeTimeout: '預覽載入逾時，請按「重新載入預覽」',
  vendorError: '預覽元件載入失敗，請按「重新載入預覽」',
  /**
   * T3.6：預覽文件無法組出（vendor 位址不合格，取決於頁面網址；`preview-unavailable`）。
   * 重新載入預覽無效，所以不叫使用者按它（該原因下 view 也不顯示重新載入鈕）。
   */
  previewUnavailable: '此網址無法啟用預覽（預覽元件的位址不受支援），重新載入也無法修復；編輯與下載仍可使用',
  // 以下為常駐 UI 文字（不經播報），集中於此供 view.ts 使用。
  staleBadge: '預覽已過期',
  emptyOverlay: '尚無內容',
  forceRender: '仍要渲染',
  reloadPreview: '重新載入預覽',
  manualHint: '按下預覽以渲染',
} as const

// ── 型別 ─────────────────────────────────────────────────────────────────

export type BridgePhase = 'creating' | 'handshaking' | 'idle' | 'rendering' | 'dead'
/** `unavailable`（T3.6）：預覽文件無法組出（`preview-unavailable`），換 iframe 也修不好。 */
export type DeadReason = 'navigated' | 'watchdog' | 'handshake-timeout' | 'vendor-error' | 'unavailable'
export type PoisonReason = 'navigated' | 'watchdog'
export type PreviewStatus = 'current' | 'stale' | 'none' | 'error' | 'dead'
export type AnnounceMode = 'polite' | 'alert'
/** alert 的來源：`#alert` 依此決定何時清除（announcer.ts），不以文字反推。 */
export type AlertSource = 'parse' | 'preview-dead' | 'preview-poison'

/**
 * dead 原因 → 警示文字。reducer 的 alert 與預覽說明列（present.ts）共用這一份；新增原因而未
 * 補文字時型別檢查失敗。
 */
export const DEAD_ALERT: Readonly<Record<DeadReason, string>> = {
  navigated: STATE_STRINGS.deadManual,
  watchdog: STATE_STRINGS.deadManual,
  'handshake-timeout': STATE_STRINGS.handshakeTimeout,
  'vendor-error': STATE_STRINGS.vendorError,
  unavailable: STATE_STRINGS.previewUnavailable,
}

/** 停止自動渲染（poisoned）原因 → 警示文字；共用方式同 `DEAD_ALERT`。 */
export const POISON_ALERT: Readonly<Record<PoisonReason, string>> = {
  navigated: STATE_STRINGS.poisonedNavigated,
  watchdog: STATE_STRINGS.poisonedWatchdog,
}

export interface RenderableSpec {
  readonly seq: number
  readonly specJson: string
}

export interface RenderInfo {
  readonly seq: number
  readonly operationCount: number
  readonly hasErrors: boolean
  readonly blocked: number
}

export interface IframeError {
  readonly seq: number
  readonly message: string
}

export interface EditorState {
  readonly latestParseSeq: number
  readonly latest: { readonly seq: number; readonly outcome: ClientOutcome } | null
  readonly lastRenderable: RenderableSpec | null
  /** 最近一次 `empty` 的 seq；不大於它的 `rendered` 不得成為 displayedSeq（last-success 已重置）。 */
  readonly emptyFloor: number
  readonly bridge: BridgePhase
  readonly deadReason: DeadReason | null
  readonly sentSeq: number
  /** 曾送出過的最大 seq（跨 iframe 實例），供自動 rebuild 額度判斷。 */
  readonly maxSentSeq: number
  readonly displayedSeq: number
  readonly renderInfo: RenderInfo | null
  readonly iframeError: IframeError | null
  readonly handshakeStartedAt: number | null
  /** watchdog 起點；非 null ⟺ bridge 為 rendering。 */
  readonly watchdogBase: number | null
  readonly poisonedSeq: number | null
  readonly poisonReason: PoisonReason | null
  /** 使用者按「仍要渲染」放行的 poisoned seq。 */
  readonly forcedSeq: number | null
  /** 上次自動 rebuild 時的 maxSentSeq（-1＝從未自動 rebuild）。 */
  readonly autoRebuildKey: number
  readonly manualMode: boolean
  /**
   * 哨兵效果的鏡像：已發 `sentinel-set`、之後尚未發 `sentinel-clear`（＝有已送出但未經
   * `rendered`／`error` 確認的 render；卡住致死後換 iframe 期間仍為 true，與 storage 中
   * 「草稿存在時」哨兵的值等價）。草稿接線在首份草稿寫入成功時據此補寫哨兵（修復批 F5）。
   */
  readonly sentinelPending: boolean
  // 播報記憶
  readonly announceKey: string | null
  readonly announceOnCurrent: boolean
  readonly tooLongAnnounced: boolean
  readonly languageOff: boolean
}

export type StateEvent =
  /** 主頁排程解析（parse-client 配發 seq）。 */
  | { readonly type: 'parse-scheduled'; readonly seq: number }
  | { readonly type: 'parse-result'; readonly seq: number; readonly outcome: ClientOutcome; readonly now: number }
  /** iframe 第一次 `load`（bridge 已送出 init）。 */
  | { readonly type: 'iframe-loaded'; readonly now: number }
  /** nonce 相符的 `ready`。 */
  | { readonly type: 'bridge-ready'; readonly now: number }
  /** 握手計時器到點。 */
  | { readonly type: 'handshake-check'; readonly now: number }
  | {
      readonly type: 'rendered'
      readonly seq: number
      readonly operationCount: number
      readonly hasErrors: boolean
      readonly blocked: number
      readonly now: number
    }
  | { readonly type: 'iframe-error'; readonly seq: number; readonly message: string; readonly now: number }
  /** 其他經驗證的 iframe 訊息（`open-link`、`csp-violation`）：只重置 watchdog。 */
  | { readonly type: 'iframe-message'; readonly now: number }
  /** iframe 第二次以上的 `load`（被導航）。 */
  | { readonly type: 'iframe-navigated' }
  /**
   * T3.6：bridge 無法組出預覽文件（`previewDocForPage` 回 `ok:false`，由頁面網址決定），不建
   * iframe。只由 bridge 工廠在 `creating` 送出（iframe 經 port 無從送出此事件）。
   */
  | { readonly type: 'preview-unavailable' }
  /** watchdog 計時器到點。 */
  | { readonly type: 'watchdog-check'; readonly now: number }
  /** 使用者按「重新載入預覽」。 */
  | { readonly type: 'rebuild-requested' }
  /** 使用者按「仍要渲染」。 */
  | { readonly type: 'force-render'; readonly now: number }
  /** 使用者按「預覽」（退出手動預覽模式）。 */
  | { readonly type: 'manual-preview'; readonly now: number }
  | { readonly type: 'too-long' }
  | { readonly type: 'language-off' }
  | { readonly type: 'language-on' }

export type StateEffect =
  /** 寫開機哨兵 `'1'`（是否真的寫——草稿存在且 autosave 開——由 storage.ts 決定）。 */
  | { readonly type: 'sentinel-set' }
  | { readonly type: 'send-render'; readonly seq: number; readonly specJson: string }
  | { readonly type: 'sentinel-clear' }
  /** （重新）排程 watchdog-check；取代先前的排程。 */
  | { readonly type: 'arm-watchdog'; readonly deadline: number }
  | { readonly type: 'disarm-watchdog' }
  | { readonly type: 'arm-handshake'; readonly deadline: number }
  | { readonly type: 'disarm-handshake' }
  /** 關 port、拆除 iframe，不建新的。 */
  | { readonly type: 'teardown-iframe' }
  /** 拆除現有 iframe（若有）並經工廠建立新的。 */
  | { readonly type: 'rebuild-iframe' }
  | { readonly type: 'announce'; readonly text: string; readonly mode: 'polite' }
  | { readonly type: 'announce'; readonly text: string; readonly mode: 'alert'; readonly source: AlertSource }

export interface ReduceResult {
  readonly state: EditorState
  readonly effects: readonly StateEffect[]
}

export interface InitialStateOptions {
  /** 開頁還原草稿時哨兵為 `'1'` → 手動預覽模式。 */
  readonly manualPreview?: boolean
}

export function initialState(opts?: InitialStateOptions): EditorState {
  return {
    latestParseSeq: 0,
    latest: null,
    lastRenderable: null,
    emptyFloor: 0,
    bridge: 'creating',
    deadReason: null,
    sentSeq: 0,
    maxSentSeq: 0,
    displayedSeq: 0,
    renderInfo: null,
    iframeError: null,
    handshakeStartedAt: null,
    watchdogBase: null,
    poisonedSeq: null,
    poisonReason: null,
    forcedSeq: null,
    autoRebuildKey: -1,
    manualMode: opts?.manualPreview === true,
    sentinelPending: false,
    announceKey: null,
    announceOnCurrent: false,
    tooLongAnnounced: false,
    languageOff: false,
  }
}

// ── 分類 ─────────────────────────────────────────────────────────────────

const RENDERABLE: ReadonlySet<string> = new Set<RenderableKind>(['ok', 'object-unknown-version'])
/** 「從錯誤恢復」的錯誤集合（`empty`、`object-unknown-version` 不算）。 */
const ERROR_KINDS: ReadonlySet<string> = new Set([
  'syntax-error',
  'not-object',
  'multi-document',
  'normalize-rejected',
  'worker-timeout',
  'worker-failed',
  'request-rejected',
])

function isRenderable(o: ClientOutcome): o is Extract<ParseOutcome, { kind: RenderableKind }> {
  return RENDERABLE.has(o.kind)
}

/** 可渲染且帶 `specJson`（未超過預覽上限）＝可送進預覽。 */
function isPreviewable(o: ClientOutcome): o is Extract<ParseOutcome, { specJson: string }> {
  return isRenderable(o) && 'specJson' in o
}

/** T3.8（U18）：可渲染但 specJson 超過預覽上限（Worker 已拿掉 specJson）。 */
export function previewTooLargeOf(o: ClientOutcome | null): PreviewTooLarge | null {
  return o !== null && isRenderable(o) && 'previewTooLarge' in o ? o.previewTooLarge : null
}

/** 「從錯誤恢復」的判定：錯誤分類，或（T3.8）超過預覽上限（使用者被告知過預覽不可用）。 */
function isRecoverable(o: ClientOutcome | null): boolean {
  return o !== null && (ERROR_KINDS.has(o.kind) || previewTooLargeOf(o) !== null)
}

function syntaxSummary(diagnostics: readonly Diagnostic[]): { count: number; line: number | undefined } {
  const errors = diagnostics.filter((d) => d.severity === 'error')
  const counted = errors.length > 0 ? errors : diagnostics
  return { count: counted.length, line: counted[0]?.line }
}

/** 播報去重鍵：syntax-error 帶錯誤數與第一個錯誤行號，其餘只看分類。 */
function announceKeyOf(o: ClientOutcome): string {
  if (o.kind === 'syntax-error') {
    const { count, line } = syntaxSummary(o.diagnostics)
    return `syntax-error:${count}:${line ?? ''}`
  }
  // T3.8：不含大小——超過上限期間大小改變不重播。
  if (previewTooLargeOf(o) !== null) return 'preview-too-large'
  return o.kind
}

function announcementFor(o: ClientOutcome): StateEffect | null {
  const tooLarge = previewTooLargeOf(o)
  if (tooLarge !== null) return polite(STATE_STRINGS.previewTooLarge(tooLarge.units, tooLarge.maxUnits))
  switch (o.kind) {
    case 'syntax-error': {
      const { count, line } = syntaxSummary(o.diagnostics)
      return polite(STATE_STRINGS.syntaxError(count, line))
    }
    case 'not-object':
      return polite(STATE_STRINGS.notObject)
    case 'multi-document':
      return polite(STATE_STRINGS.multiDocument)
    case 'normalize-rejected':
      return polite(STATE_STRINGS.normalizeRejected)
    case 'object-unknown-version':
      return polite(STATE_STRINGS.unknownVersion)
    case 'worker-timeout':
      return polite(STATE_STRINGS.workerTimeout)
    case 'worker-failed':
      return alert(STATE_STRINGS.workerFailed, 'parse')
    case 'request-rejected':
      return polite(STATE_STRINGS.requestRejected)
    case 'ok':
    case 'empty':
      return null
  }
}

function polite(text: string): StateEffect {
  return { type: 'announce', text, mode: 'polite' }
}

function alert(text: string, source: AlertSource): StateEffect {
  return { type: 'announce', text, mode: 'alert', source }
}

// ── selectors ────────────────────────────────────────────────────────────

/**
 * PLAN〈主頁狀態模型〉預覽判定式。`error` 與 `current` 一樣只對 `latestParseSeq` 成立：之後有
 * 更新的內容（例如語法錯誤）就回到 stale／none，不讓舊的 iframe 錯誤蓋掉過期徽章與說明。
 */
export function previewStatus(s: EditorState): PreviewStatus {
  if (s.bridge === 'dead') return 'dead'
  if (s.iframeError !== null && s.iframeError.seq === s.latestParseSeq) return 'error'
  if (
    s.displayedSeq > 0 &&
    s.displayedSeq === s.latestParseSeq &&
    s.latest !== null &&
    s.latest.seq === s.latestParseSeq &&
    isPreviewable(s.latest.outcome)
  ) {
    return 'current'
  }
  return s.displayedSeq > 0 ? 'stale' : 'none'
}

/** 停止自動渲染（poisoned seq 是最新的可渲染 spec，且使用者尚未按「仍要渲染」）。 */
export function isAutoRenderStopped(s: EditorState): boolean {
  return (
    s.poisonedSeq !== null &&
    s.lastRenderable !== null &&
    s.lastRenderable.seq === s.poisonedSeq &&
    s.forcedSeq !== s.poisonedSeq
  )
}

export interface PreviewView {
  readonly status: PreviewStatus
  /**
   * 主頁覆蓋層：`empty`＝「尚無內容」；`explain`＝沒有上一次成功畫面、最新結果不可
   * 渲染時顯示說明（摘要由 present.ts 的 `outcomeSummary` 依 `latest` 組出）；`null`＝不覆蓋。
   */
  readonly overlay: 'empty' | 'explain' | null
  /**
   * 已排程但結果未到。字面判定式在此期間即為 stale（PLAN）；view.ts 據此延後
   * 顯示過期徽章以免每次排程都閃一下（呈現策略屬 view.ts）。
   */
  readonly parsePending: boolean
  readonly manualMode: boolean
  readonly autoRenderStopped: boolean
  readonly poisonReason: PoisonReason | null
  readonly error: IframeError | null
  readonly deadReason: DeadReason | null
  readonly renderInfo: RenderInfo | null
  /**
   * T3.8（U18）：最後已套用的結果可渲染但 specJson 超過預覽上限（實際長度與上限）；否則 null。
   * 呈現同 syntax-error 的過期規則（有上一次成功畫面 → 保留＋過期徽章；沒有 → `explain`
   * 覆蓋層），另在預覽說明列常駐原因（見 present.ts `previewNoticeLines`）。
   */
  readonly tooLarge: PreviewTooLarge | null
}

export function previewView(s: EditorState): PreviewView {
  const status = previewStatus(s)
  // 以最後**已套用**的結果判定覆蓋層，不因新排程（結果未到）而撤掉：empty 之後 iframe
  // 仍留著 empty 之前的畫面，排程期間撤掉覆蓋層會讓舊畫面露出。
  const latestOutcome = s.latest?.outcome ?? null
  let overlay: PreviewView['overlay'] = null
  if (latestOutcome !== null && latestOutcome.kind === 'empty') overlay = 'empty'
  else if (status === 'none' && latestOutcome !== null && !isPreviewable(latestOutcome)) overlay = 'explain'
  return {
    status,
    overlay,
    parsePending: s.latestParseSeq > 0 && (s.latest === null || s.latest.seq < s.latestParseSeq),
    manualMode: s.manualMode,
    autoRenderStopped: isAutoRenderStopped(s),
    poisonReason: s.poisonedSeq !== null ? s.poisonReason : null,
    error: s.iframeError,
    deadReason: s.bridge === 'dead' ? s.deadReason : null,
    renderInfo: s.renderInfo,
    tooLarge: previewTooLargeOf(latestOutcome),
  }
}

// ── reducer ──────────────────────────────────────────────────────────────

const deadlineOf = (base: number, ms: number): number => base + ms + 1

function isLive(b: BridgePhase): b is 'idle' | 'rendering' {
  return b === 'idle' || b === 'rendering'
}

/** 把待送格（lastRenderable 尚未送到目前 iframe 者）送出——若條件允許。 */
function pump(s: EditorState, now: number, fx: StateEffect[]): EditorState {
  const t = s.lastRenderable
  if (t === null || s.manualMode || !isLive(s.bridge)) return s
  if (t.seq <= s.sentSeq) return s
  if (t.seq === s.poisonedSeq && s.forcedSeq !== t.seq) return s
  fx.push({ type: 'sentinel-set' }, { type: 'send-render', seq: t.seq, specJson: t.specJson })
  const base: Partial<EditorState> = {
    sentSeq: t.seq,
    maxSentSeq: Math.max(s.maxSentSeq, t.seq),
    sentinelPending: true,
  }
  if (s.bridge === 'idle') {
    fx.push({ type: 'arm-watchdog', deadline: deadlineOf(now, WATCHDOG_MS) })
    return { ...s, ...base, bridge: 'rendering', watchdogBase: now }
  }
  return { ...s, ...base }
}

/** 來自 iframe 的任何訊息：rendering 中重置 watchdog。 */
function touch(s: EditorState, now: number, fx: StateEffect[]): EditorState {
  if (s.bridge !== 'rendering') return s
  fx.push({ type: 'arm-watchdog', deadline: deadlineOf(now, WATCHDOG_MS) })
  return { ...s, watchdogBase: now }
}

function disarmTimers(s: EditorState, fx: StateEffect[]): void {
  if (s.watchdogBase !== null) fx.push({ type: 'disarm-watchdog' })
  if (s.handshakeStartedAt !== null) fx.push({ type: 'disarm-handshake' })
}

/** 換 iframe 實例時歸零的欄位。 */
const FRESH_INSTANCE = {
  deadReason: null,
  sentSeq: 0,
  displayedSeq: 0,
  renderInfo: null,
  iframeError: null,
  handshakeStartedAt: null,
  watchdogBase: null,
} as const

function rebuild(s: EditorState, fx: StateEffect[]): EditorState {
  disarmTimers(s, fx)
  fx.push({ type: 'rebuild-iframe' })
  return { ...s, ...FRESH_INSTANCE, bridge: 'creating' }
}

function goDead(s: EditorState, reason: DeadReason, fx: StateEffect[]): EditorState {
  disarmTimers(s, fx)
  let next: EditorState = { ...s, ...FRESH_INSTANCE, bridge: 'dead', deadReason: reason }

  if (reason === 'navigated' || reason === 'watchdog') {
    const culprit = s.sentSeq > 0 ? s.sentSeq : null
    if (culprit !== null) next = { ...next, poisonedSeq: culprit, poisonReason: reason, forcedSeq: null }
    if (s.maxSentSeq > s.autoRebuildKey) {
      fx.push({ type: 'rebuild-iframe' })
      next = { ...next, bridge: 'creating', deadReason: null, autoRebuildKey: s.maxSentSeq }
      // 只在真的進入「停止自動渲染」時播（例如 rendering 中已轉 empty，就沒有可停的東西）。
      if (culprit !== null && isAutoRenderStopped(next)) {
        fx.push(alert(POISON_ALERT[reason], 'preview-poison'))
      }
      return next
    }
  }

  fx.push({ type: 'teardown-iframe' }, alert(DEAD_ALERT[reason], 'preview-dead'))
  return next
}

/** 預覽確認為 current 且處於「從錯誤恢復」時播「預覽已更新」一次。 */
function maybeAnnounceRecovery(s: EditorState, fx: StateEffect[]): EditorState {
  if (!s.announceOnCurrent || previewStatus(s) !== 'current') return s
  fx.push(polite(STATE_STRINGS.previewUpdated))
  return { ...s, announceOnCurrent: false }
}

function onParseResult(s: EditorState, seq: number, outcome: ClientOutcome, now: number, fx: StateEffect[]): EditorState {
  if (seq !== s.latestParseSeq) return s // 較舊或未排程：latest-wins
  if (s.latest !== null && s.latest.seq >= seq) return s // 重複

  const prev = s.latest?.outcome ?? null
  let next: EditorState = { ...s, latest: { seq, outcome } }

  // 播報
  const key = announceKeyOf(outcome)
  if (key !== s.announceKey) {
    const a = announcementFor(outcome)
    if (a !== null) fx.push(a)
  }
  let announceOnCurrent = s.announceOnCurrent
  if (outcome.kind === 'ok' && isPreviewable(outcome)) {
    if (isRecoverable(prev)) announceOnCurrent = true
  } else {
    announceOnCurrent = false
  }
  next = { ...next, announceKey: key, announceOnCurrent }

  if (isPreviewable(outcome)) {
    next = { ...next, lastRenderable: { seq, specJson: outcome.specJson } }
    return pump(next, now, fx)
  }
  // T3.8（U18）：超過預覽上限者走下方「其餘不可渲染」的路徑——同 syntax-error：不動
  // lastRenderable／displayedSeq、不 pump（不送 render、不設哨兵、不武裝 watchdog、不 poison）。
  if (outcome.kind === 'empty') {
    // 重置 last-success：不送訊息給 iframe、不再重送 empty 之前的規格。
    return { ...next, lastRenderable: null, displayedSeq: 0, renderInfo: null, iframeError: null, emptyFloor: seq }
  }
  return next
}

function onRendered(s: EditorState, e: Extract<StateEvent, { type: 'rendered' }>, fx: StateEffect[]): EditorState {
  if (!isLive(s.bridge)) return s
  const confirms = s.bridge === 'rendering' && e.seq === s.sentSeq
  let next: EditorState = confirms ? s : touch(s, e.now, fx)
  if (e.seq > s.sentSeq) return next // 未送過的 seq：不採信

  if (e.seq > next.emptyFloor && e.seq >= next.displayedSeq) {
    next = {
      ...next,
      displayedSeq: e.seq,
      renderInfo: { seq: e.seq, operationCount: e.operationCount, hasErrors: e.hasErrors, blocked: e.blocked },
    }
  }
  if (next.iframeError !== null && e.seq > next.iframeError.seq) next = { ...next, iframeError: null }
  if (confirms) {
    fx.push({ type: 'disarm-watchdog' }, { type: 'sentinel-clear' })
    next = { ...next, bridge: 'idle', watchdogBase: null, sentinelPending: false }
    if (e.seq === next.poisonedSeq && next.forcedSeq === e.seq) {
      next = { ...next, poisonedSeq: null, poisonReason: null, forcedSeq: null }
    }
  }
  return maybeAnnounceRecovery(next, fx)
}

function onIframeError(s: EditorState, e: Extract<StateEvent, { type: 'iframe-error' }>, fx: StateEffect[]): EditorState {
  if (e.seq === NO_RENDER_SEQ) {
    return s.bridge === 'handshaking' || isLive(s.bridge) ? goDead(s, 'vendor-error', fx) : s
  }
  if (!isLive(s.bridge)) return s
  if (s.bridge === 'rendering' && e.seq === s.sentSeq) {
    fx.push({ type: 'disarm-watchdog' }, { type: 'sentinel-clear' })
    return {
      ...s,
      bridge: 'idle',
      watchdogBase: null,
      sentinelPending: false,
      // `empty` 之後才到的舊 seq 錯誤不顯示（同 onRendered 的 emptyFloor）：那份內容已被清空。
      iframeError: e.seq > s.emptyFloor ? { seq: e.seq, message: e.message } : s.iframeError,
    }
  }
  // 中間 seq（已被較新的 render 取代）或未送過的 seq：只當作「iframe 仍活著」。
  return touch(s, e.now, fx)
}

/** 純 reducer：不改寫輸入；no-op 時回傳同一個 state 物件。 */
export function reduce(s: EditorState, e: StateEvent): ReduceResult {
  const fx: StateEffect[] = []
  const state = step(s, e, fx)
  return { state, effects: fx }
}

function step(s: EditorState, e: StateEvent, fx: StateEffect[]): EditorState {
  switch (e.type) {
    case 'parse-scheduled':
      if (e.seq <= s.latestParseSeq) return s
      return { ...s, latestParseSeq: e.seq, tooLongAnnounced: false }

    case 'parse-result':
      return onParseResult(s, e.seq, e.outcome, e.now, fx)

    case 'iframe-loaded':
      if (s.bridge !== 'creating') return s
      fx.push({ type: 'arm-handshake', deadline: deadlineOf(e.now, HANDSHAKE_TIMEOUT_MS) })
      return { ...s, bridge: 'handshaking', handshakeStartedAt: e.now }

    case 'bridge-ready':
      if (s.bridge !== 'handshaking') return s
      fx.push({ type: 'disarm-handshake' })
      return pump({ ...s, bridge: 'idle', handshakeStartedAt: null }, e.now, fx)

    case 'handshake-check': {
      if (s.bridge !== 'handshaking' || s.handshakeStartedAt === null) return s
      if (e.now - s.handshakeStartedAt > HANDSHAKE_TIMEOUT_MS) return goDead(s, 'handshake-timeout', fx)
      fx.push({ type: 'arm-handshake', deadline: deadlineOf(s.handshakeStartedAt, HANDSHAKE_TIMEOUT_MS) })
      return s
    }

    case 'rendered':
      return onRendered(s, e, fx)

    case 'iframe-error':
      return onIframeError(s, e, fx)

    case 'iframe-message':
      if (!isLive(s.bridge)) return s
      return touch(s, e.now, fx)

    case 'iframe-navigated':
      if (s.bridge !== 'handshaking' && !isLive(s.bridge)) return s
      return goDead(s, 'navigated', fx)

    case 'preview-unavailable':
      // 決策 14：不 poison（與內容無關）、不自動 rebuild（結果只取決於頁面網址）。
      if (s.bridge !== 'creating') return s
      return goDead(s, 'unavailable', fx)

    case 'watchdog-check': {
      if (s.bridge !== 'rendering' || s.watchdogBase === null) return s
      if (e.now - s.watchdogBase > WATCHDOG_MS) return goDead(s, 'watchdog', fx)
      fx.push({ type: 'arm-watchdog', deadline: deadlineOf(s.watchdogBase, WATCHDOG_MS) })
      return s
    }

    case 'rebuild-requested':
      // 手動重新載入不放行 poisoned seq：先前「仍要渲染」的放行一併作廢（決策 7）。
      return rebuild({ ...s, forcedSeq: null }, fx)

    case 'force-render': {
      if (!isAutoRenderStopped(s)) return s
      const next: EditorState = { ...s, forcedSeq: s.poisonedSeq, manualMode: false }
      if (next.bridge === 'dead') return rebuild(next, fx)
      return pump(next, e.now, fx)
    }

    case 'manual-preview':
      if (!s.manualMode) return s
      return pump({ ...s, manualMode: false }, e.now, fx)

    case 'too-long':
      if (s.tooLongAnnounced) return s
      fx.push(polite(STATE_STRINGS.tooLong))
      return { ...s, tooLongAnnounced: true }

    case 'language-off':
      if (s.languageOff) return s
      fx.push(polite(STATE_STRINGS.languageOff))
      return { ...s, languageOff: true }

    case 'language-on':
      if (!s.languageOff) return s
      return { ...s, languageOff: false }
  }
}
