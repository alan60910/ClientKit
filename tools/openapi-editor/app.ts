/**
 * openapi-editor 主頁接線（sprint 19 T2.5；PLAN r4〈架構與資料流〉〈主頁狀態模型〉
 * 〈輸入閘口〉〈下載矩陣〉〈版面〉）。`main.ts` 只做主題初始化後呼叫 `boot(真實 deps)`；
 * 測試直接呼叫 `boot`（注入假 Worker、計時器、bridge）。
 *
 * ── 模組（T3.0 拆分）──
 * 本檔只留接線：reducer 迴圈、解析排程、編輯器／閘口／草稿／下載／bridge 的串接與 DOM 事件。
 * - `present.ts`：純呈現邏輯（字串、標記、診斷格式、覆蓋層摘要、錯誤清單項目），無 DOM。
 * - `announcer.ts`：播報（`#live-status`／`#alert`）與狀態列槽位。
 * - `view.ts`：下載按鈕、錯誤清單、預覽區、語言層槽位的 DOM 呈現；`#preview-frame-host`
 *   擁有權與 bridge 專屬掛載點 `#preview-frame-mount`（見該檔檔頭與 `BridgeContext`）。
 *
 * ── 資料流 ──
 * editor `onDocChange` → debounce `PARSE_DEBOUNCE_MS` → 到點時**同時**取 `getText()` 與
 * `getDocRef()`、配發 seq、dispatch `parse-scheduled{seq}`、`client.requestPreview(seq, text)`
 * → `onPreviewResult(seq, outcome)` → dispatch `parse-result` → （microtask）
 * `editor.setLanguage(source)`＋`editor.setDiagnostics(markers, docRefOf(seq))`（推送式，
 * 不給 createEditor `lint`，不做第二次解析）。開機時直接排程第一次解析（沒有 doc 變更）。
 *
 * ── 單一路徑 ──
 * - 狀態：所有事件經 `dispatch`（run-to-completion 佇列：效果處理中再 dispatch 只排隊），
 *   reducer（state.ts）擁有播報去重；`announce` 效果與閘口／下載訊息共用同一個 polite 寫入器。
 * - `too-long`：editor 事件與閘口 `reason:'too-long'` 都只 dispatch `{type:'too-long'}`。
 * - 語言層：editor `language-off`／`language-on` 事件；建立時文件已過大（不發事件）由
 *   `boot` 補 dispatch 一次 `language-off`。可見狀態列的 `language` 槽位由 `render()` 依
 *   `state.languageOff` 推得（兩條路徑都經 dispatch → render）。
 * - 錯誤清單、下載按鈕、語言模式一律由 `state.latest` 推得（不另存平行變數）。
 *
 * ── 重入（editor.ts 檔頭）──
 * `onEvent`／`onDocChange` 在 CM6 view update **進行中**同步呼叫：這兩個回呼只 dispatch
 * reducer 事件、寫 DOM（播報／狀態列）與排計時器，**永不**同步呼叫 `replaceAll`／
 * `setLanguage`／`setDiagnostics`／`view.dispatch`。對編輯器的寫入只發生在：DOM 事件處理器
 * （按鈕、錯誤項點擊）、閘口 await 之後、以及 parse 結果後的 microtask。
 *
 * ── 預覽（T3.6）──
 * `PreviewBridge` 為雙向接縫：接收 reducer 的 bridge 效果（send-render／rebuild-iframe／
 * teardown-iframe／arm-／disarm-watchdog／arm-／disarm-handshake），並經 `BridgeContext.dispatch`
 * 回送 iframe 事件。state.ts 決策 13：第一個 iframe 由 `boot` 呼叫 `bridge.start()` 建立。
 * `main.ts` 傳入真 bridge（`createPreviewBridge().factory`）；省略時為 no-op
 * （`noopPreviewBridge`，測試用：state 停在 `creating`，「預覽已更新」不會播報）。
 * - 使用者動作：「仍要渲染」→ `force-render`、「重新載入預覽」→ `rebuild-requested`（view 依
 *   `previewView()` 顯示／隱藏按鈕與說明列）。
 * - `#alert` 的預覽警示（`clearPreviewAlert`）：bridge 恢復可用即清 dead 類；沒有停止自動渲染時
 *   連「已停止自動渲染」一起清。
 * - 外部連結：bridge 的 `onOpenLink` 接到 `App.openLink`、bridge 的 `isPreviewFocused` 接到
 *   `BootDeps.isPreviewFocused`（皆在 main.ts）；本檔以 `link-opener.ts` 決定是否 `window.open`
 *   （使用者啟動＋焦點在預覽 iframe＋節流），只有通過手勢門檻（`opened`／`throttled`）才更新
 *   後備列（review r3 🟡-1、N-5）。同步執行，不經 reducer 佇列或 microtask（使用者啟動有時效）。
 * - 站台主題：`wireSiteTheme`（main.ts 於 `initThemeToggle`／`initThemeSync` 之後呼叫，讓本檔的
 *   listener 排在它們之後、讀到已套用的 `data-theme`）把切換鈕點擊、`storage` 主題 key、
 *   `prefers-color-scheme` 變更轉成 `setTheme(siteThemeOf(document))`。
 *
 * ── 草稿（T2.6，drafts.ts）──
 * `BootDeps.drafts`（`createDraftStore`）存在時：建立編輯器前以閘口還原草稿（哨兵 `'1'` →
 * 手動預覽模式），之後由 `wireDrafts` 處理自動存檔、勾選框、其他分頁事件、清空刪草稿與
 * reducer 哨兵效果。M2 的 no-op bridge 永遠停在 `creating`，reducer 的 `pump` 只在 bridge 可用
 * （idle／rendering）時送出 `sentinel-set`＋`send-render`，所以 M2 從不寫哨兵；手動預覽模式
 * 只會由既有的 `'1'` 觸發，按「預覽」即退出（M3 收到 rendered／error 才清哨兵）。
 * 首訪時 render（解析 debounce 300 ms）先於第一份草稿（1000 ms）送出，當下沒有草稿所以
 * `sentinel-set` 不會真的寫；因此 `wireDrafts` 另注入 `hasUnconfirmedRender`（＝
 * `state.sentinelPending || state.manualMode`），草稿寫入成功時若仍有未確認的 render、或仍在
 * 手動預覽模式，就補寫哨兵（修復批 F5；T3.0 起刪草稿連帶刪哨兵，靠這條補回）。
 *
 * 本檔不 import parse／normalize／convert／pipeline（`yaml` 只進 Worker chunk）。
 */
import type { Text } from '@codemirror/state'
import { THEME_STORAGE_KEY } from '../../src/theme.js'
import { createAnnouncer } from './announcer.js'
import { siteThemeOf } from './bridge.js'
import { URL_MAX, validateExternalUrl, type ThemeMode } from './bridge-protocol.js'
import {
  createLinkOpener,
  defaultIsUserActive,
  defaultOpenWindow,
  passedGestureGate,
  type OpenLinkResult,
} from './link-opener.js'
import {
  createDownloadController,
  inferSource,
  triggerDownload,
  type DownloadController,
  type DownloadFile,
} from './download.js'
import { createEditor, type EditorEvent, type EditorHandle, type LanguageThresholds } from './editor.js'
import { DEFAULT_BASENAME } from './filename.js'
import { createGate, ignoredFilesMessage, type Gate, type GateFile, type GateResult } from './gate.js'
import { DRAFT_SLOT, restoreDraft, wireDrafts, type DraftWiring } from './drafts.js'
import { createParseClient, type ParseClient, type WorkerLike } from './parse-client.js'
import { APP_STRINGS, isParseOutcome, markersOf } from './present.js'
import { SAMPLE_SPEC } from './sample.js'
import type { DraftStore } from './storage.js'
import {
  STATE_STRINGS,
  initialState,
  isAutoRenderStopped,
  previewView,
  reduce,
  type AnnounceMode,
  type EditorState,
  type StateEffect,
  type StateEvent,
} from './state.js'
import { PARSE_DEBOUNCE_MS, type ClientOutcome, type InitialContent } from './types.js'
import { createView, must } from './view.js'

export {
  APP_STRINGS,
  LANGUAGE_SLOT,
  errorListItems,
  formatDiagnostic,
  markersOf,
  outcomeSummary,
} from './present.js'
/** 定義已移至 types.ts；保留再匯出以維持既有匯入路徑。 */
export type { InitialContent } from './types.js'

// ── 型別 ─────────────────────────────────────────────────────────────────

/**
 * reducer 交給 bridge 的效果。`boot` 的 `runEffect` 以 `switch`＋`never` 窮舉 `StateEffect`：
 * 這裡新增或漏列一種、或 state.ts 新增效果而未分派，型別檢查都會失敗。
 */
export type BridgeEffect = Extract<
  StateEffect,
  {
    type:
      | 'send-render'
      | 'rebuild-iframe'
      | 'teardown-iframe'
      | 'arm-watchdog'
      | 'disarm-watchdog'
      | 'arm-handshake'
      | 'disarm-handshake'
  }
>

/**
 * bridge 工廠拿到的接縫。
 *
 * **DOM 擁有權（PLAN〈M3 交接〉2）**：bridge 只擁有 `mount`（`#preview-frame-mount`，
 * `view.ts` 建立、位於 `#preview-frame-host` 內的專屬空節點）的**子節點**——iframe 只能掛在
 * `mount` 底下，拆除時也只移除自己建立的節點。bridge **不得**：
 * - 對 `#preview-frame-host` 呼叫 `replaceChildren`／`innerHTML`／`textContent`，或增刪 host 的
 *   其他子節點（`#preview-overlay` 歸 `view.ts`，`#preview-placeholder` 為 index.html 靜態佔位）；
 * - 移動 `mount` 或 host（任何斷點都不得移動；移動含 iframe 的節點會使 iframe 重新載入）。
 */
export interface BridgeContext {
  /** 回送 iframe 事件（`iframe-loaded`、`bridge-ready`、`rendered`、`watchdog-check`…）。 */
  dispatch(event: StateEvent): void
  getState(): EditorState
  /** 單調時鐘（見 `BootDeps.now`）。 */
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** `#preview-frame-mount`：bridge 專屬的 iframe 掛載點（見上方擁有權）。 */
  mount: HTMLElement
  document: Document
}

export interface PreviewBridge {
  /** 建立第一個 iframe（state.ts 決策 13：initialState 為 `creating`）。 */
  start(): void
  handle(effect: BridgeEffect): void
  dispose(): void
}

export type PreviewBridgeFactory = (ctx: BridgeContext) => PreviewBridge

/** 沒有 iframe（測試用預設）。預覽區保留佔位；`main.ts` 傳入真 bridge。 */
export const noopPreviewBridge: PreviewBridgeFactory = () => ({
  start() {},
  handle() {},
  dispose() {},
})

export interface SiteThemeDeps {
  window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'matchMedia'>
  document: Document
  /** 站台主題切換鈕（`.theme-toggle`）；沒有就只接 storage／matchMedia。 */
  toggle: HTMLElement | null
  /** 通常為 `createPreviewBridge().setTheme`（同值不重送）。 */
  setTheme(mode: ThemeMode): void
}

/**
 * 站台主題 → 預覽主題（R10，PLAN〈M3 交接〉3；`src/theme.ts` 沒有訂閱 API，T3.5 決策 3 交由頁面）。
 * 三個來源都改成「讀頁面實際呈現的主題（`siteThemeOf`）再 `setTheme`」，不自己推算：
 * - 切換鈕 `click`：`initThemeToggle` 的 listener 先切換並套用 `data-theme`。
 * - `storage` 事件（主題 key 或 `clear()` 的 `key === null`）：`initThemeSync` 的 listener 先套用。
 * - `prefers-color-scheme` 變更：沒有 `data-theme`（跟隨系統）時 `siteThemeOf` 讀 matchMedia；
 *   有 `data-theme` 時讀到的值不變，`setTheme` 同值不重送。
 * 因此**必須在 `initThemeToggle`／`initThemeSync` 之後呼叫**（同一目標上 listener 依註冊順序執行）。
 * `matchMedia` 不可用（舊瀏覽器／測試環境）時靜默略過該來源，與 `initThemeSync` 一致。
 * 回傳解除函式。
 */
export function wireSiteTheme(deps: SiteThemeDeps): () => void {
  const sync = (): void => deps.setTheme(siteThemeOf(deps.document))
  const onStorage = (e: Event): void => {
    const key = (e as StorageEvent).key
    if (key === THEME_STORAGE_KEY || key === null) sync()
  }
  deps.toggle?.addEventListener('click', sync)
  deps.window.addEventListener('storage', onStorage)
  let mql: MediaQueryList | null = null
  try {
    mql = deps.window.matchMedia('(prefers-color-scheme: dark)')
    mql.addEventListener('change', sync)
  } catch {
    mql = null
  }
  return (): void => {
    deps.toggle?.removeEventListener('click', sync)
    deps.window.removeEventListener('storage', onStorage)
    try {
      mql?.removeEventListener('change', sync)
    } catch {
      // 同上：舊瀏覽器沒有 removeEventListener
    }
  }
}

export interface BootDeps {
  document: Document
  /** window 層 `dragover`／`drop`。 */
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>
  createWorker: () => WorkerLike
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  /**
   * 單調時鐘（ms，可為小數；只用於量經過時間：握手逾時、watchdog、開窗節流）。省略 →
   * `performance.now()`，不受系統時間調整影響；不可當作日期時間使用。
   */
  now?: () => number
  queueMicrotask?: (fn: () => void) => void
  bridge?: PreviewBridgeFactory
  /**
   * T2.6 草稿（`createDraftStore(localStorage 或 null)`）。省略 → 不還原、不存檔（測試用）。
   * 給了且沒有 `initial` 時，開頁還原草稿（drafts.ts `restoreDraft`）。
   */
  drafts?: DraftStore
  /** 省略 → 還原的草稿，否則 `SAMPLE_SPEC`（PLAN 未規定首訪內容；協調者暫定）。 */
  initial?: InitialContent
  /** 省略 → `triggerDownload(document, file)`。 */
  triggerDownload?: (file: DownloadFile) => void
  /** 測試用：注入小上限／門檻（editor.ts 支援）。 */
  editor?: { capUnits?: number; languageThresholds?: LanguageThresholds }
  /** 外部連結開窗；省略 → `window.open(url, '_blank', 'noopener,noreferrer')`（呼叫時才讀全域）。 */
  openWindow?: (url: string) => void
  /** 使用者啟動；省略 → `navigator.userActivation.isActive`（API 不存在視為 false）。 */
  isUserActive?: () => boolean
  /**
   * 主頁焦點是否在目前的預覽 iframe（main.ts 傳 `createPreviewBridge().isPreviewFocused`）。
   * 省略 → 一律 false（fail-closed：沒有接上就永不代開，後備列也不更新）。
   */
  isPreviewFocused?: () => boolean
}

export interface App {
  readonly editor: EditorHandle
  readonly gate: Gate
  readonly client: ParseClient
  readonly downloads: DownloadController
  getState(): EditorState
  dispatch(event: StateEvent): void
  /** 狀態列具名槽位（依首次設定順序顯示；空陣列＝清除）。`notice` 為一次性訊息槽。 */
  setStatusSlot(slot: string, lines: readonly string[]): void
  /** 單一播報寫入器（polite → `#live-status`，alert → `#alert`）。 */
  announce(text: string, mode?: AnnounceMode): void
  /** 以閘口結果套用（上傳／拖放共用；還原草稿在開機時另走 `gate.readDraft`）。 */
  loadFiles(files: ArrayLike<GateFile> | null | undefined): Promise<void>
  /**
   * iframe 的 `open-link`（bridge `onOpenLink`）：再驗一次網址（不合格或正規化後超過 `URL_MAX`
   * 回 null、什麼都不做），依 `link-opener.ts` 決定是否開窗；只有通過手勢門檻（`opened`／
   * `throttled`）才更新後備列。必須在 port 訊息的同一個 task 內同步呼叫。
   */
  openLink(url: string): OpenLinkResult | null
  destroy(): void
}

// ── boot ─────────────────────────────────────────────────────────────────

export function boot(deps: BootDeps): App {
  const doc = deps.document
  const setT = deps.setTimeout ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearT =
    deps.clearTimeout ?? ((h: unknown): void => clearTimeout(h as Parameters<typeof clearTimeout>[0]))
  const now = deps.now ?? ((): number => performance.now())
  const defer = deps.queueMicrotask ?? ((fn: () => void): void => queueMicrotask(fn))

  // 閘口在編輯器之前建立：還原草稿也走它（長度上限＋名稱淨化，並推進讀檔世代）。
  const gate = createGate()
  const restored =
    deps.initial === undefined && deps.drafts !== undefined ? restoreDraft(deps.drafts, gate) : null
  const initial: InitialContent = deps.initial ??
    restored?.initial ?? {
      text: SAMPLE_SPEC,
      basename: { base: DEFAULT_BASENAME, yml: false },
    }

  // ── DOM（呈現節點由 view.ts 查找／建立）──
  const fileInput = must<HTMLInputElement>(doc, 'file-input')
  const sampleBtn = must<HTMLButtonElement>(doc, 'load-sample')
  const clearBtn = must<HTMLButtonElement>(doc, 'clear-button')
  const editorHost = must<HTMLElement>(doc, 'editor-host')
  const autosaveBox = must<HTMLInputElement>(doc, 'autosave-toggle')

  // ── 播報／狀態列 ──
  const announcer = createAnnouncer({
    live: must<HTMLElement>(doc, 'live-status'),
    alert: must<HTMLElement>(doc, 'alert'),
    status: must<HTMLElement>(doc, 'status-bar'),
  })
  const { announce, setStatusSlot } = announcer

  // ── 狀態機 ──
  let state = initialState({ manualPreview: initial.manualPreview === true })
  const queue: StateEvent[] = []
  let draining = false
  let destroyed = false
  let bridge: PreviewBridge = { start() {}, handle() {}, dispose() {} }
  let drafts: DraftWiring | null = null

  // ── 解析排程（狀態）──
  let seqCounter = 0
  let debounce: unknown = null
  /** seq → 取文字當下的 doc 參照（推送式診斷比對用）；交付時清掉更舊的。 */
  const docRefs = new Map<number, Text>()
  /** 最近一次排程解析的文字（下載按鈕在 worker 失敗／尚無結果時以首字元推定）。 */
  let lastText = initial.text

  // ── 呈現 ──
  const view = createView({
    document: doc,
    getState: () => state,
    getLastText: () => lastText,
    setStatusSlot,
    onJump: (from) => jumpTo(from),
    onRetry: () => retryLonger(),
  })

  // ── 外部連結（T3.6）──
  const linkOpener = createLinkOpener({
    open: deps.openWindow ?? defaultOpenWindow,
    isUserActive: deps.isUserActive ?? defaultIsUserActive,
    isPreviewFocused: deps.isPreviewFocused ?? ((): boolean => false),
    now,
  })
  function openLink(url: string): OpenLinkResult | null {
    if (destroyed) return null
    const href = validateExternalUrl(url)
    // `URL_MAX` 只限原文長度；正規化（百分比編碼、punycode）可放大數倍（N-5：8,105 → 48,825），
    // 所以開窗與後備列之前對正規化結果再套一次。
    if (href === null || href.length > URL_MAX) return null
    const result = linkOpener.request(href)
    // N-5：沒有通過手勢門檻（無啟動／焦點不在預覽）的請求不改寫後備列。
    if (passedGestureGate(result)) view.showLinkFallback(href)
    return result
  }

  function runEffect(fx: StateEffect): void {
    switch (fx.type) {
      case 'announce':
        if (fx.mode === 'alert') announce(fx.text, fx.mode, fx.source)
        else announce(fx.text, fx.mode)
        return
      case 'sentinel-set':
        drafts?.onSentinel('set')
        return
      case 'sentinel-clear':
        drafts?.onSentinel('clear')
        return
      case 'send-render':
      case 'rebuild-iframe':
      case 'teardown-iframe':
      case 'arm-watchdog':
      case 'disarm-watchdog':
      case 'arm-handshake':
      case 'disarm-handshake':
        bridge.handle(fx)
        return
      default: {
        const unhandled: never = fx
        void unhandled
      }
    }
  }

  function dispatch(event: StateEvent): void {
    if (destroyed) return
    queue.push(event)
    if (draining) return
    draining = true
    try {
      while (queue.length > 0) {
        const r = reduce(state, queue.shift()!)
        state = r.state
        for (const fx of r.effects) runEffect(fx)
      }
    } finally {
      draining = false
      queue.length = 0
    }
    render()
  }

  function render(): void {
    if (destroyed) return
    // 預覽恢復：bridge 可用即清 dead 類警示（重新載入鈕已隱藏，不能再叫使用者按它）；
    // 沒有停止自動渲染時連「已停止自動渲染」一起清（仍停止時說明列與「仍要渲染」鈕仍在）。
    if (state.bridge === 'idle' || state.bridge === 'rendering') {
      announcer.clearPreviewAlert(isAutoRenderStopped(state) ? 'dead' : 'all')
    }
    view.render()
  }

  // ── 解析 ──
  function onPreviewResult(seq: number, outcome: ClientOutcome): void {
    if (destroyed) return
    const docRef = docRefs.get(seq)
    for (const k of docRefs.keys()) if (k < seq) docRefs.delete(k)
    if (outcome.kind !== 'worker-failed') announcer.clearParseAlert()
    dispatch({ type: 'parse-result', seq, outcome, now: now() })
    if (state.latest?.seq !== seq) return
    // 可能在 CM6 update 之外，但一律延後：單一規則，不依賴呼叫端時機。
    defer(() => {
      if (destroyed) return
      if (isParseOutcome(outcome)) editor.setLanguage(outcome.source)
      if (docRef !== undefined) editor.setDiagnostics(markersOf(outcome), docRef)
    })
  }

  const client = createParseClient({
    createWorker: deps.createWorker,
    onPreviewResult,
    setTimeout: setT,
    clearTimeout: clearT,
  })

  function fireParse(): void {
    debounce = null
    if (destroyed) return
    const text = editor.getText()
    const docRef = editor.getDocRef()
    const seq = ++seqCounter
    docRefs.set(seq, docRef)
    lastText = text
    dispatch({ type: 'parse-scheduled', seq })
    client.requestPreview(seq, text)
    if (state.latest === null) view.renderButtons()
  }

  function retryLonger(): void {
    // 已有排程中的解析（重試或新的編輯）時不再疊加等待。
    if (previewView(state).parsePending) return
    const prev = state.latestParseSeq
    const seq = ++seqCounter
    const ref = docRefs.get(prev)
    if (ref !== undefined) docRefs.set(seq, ref)
    dispatch({ type: 'parse-scheduled', seq })
    client.retryPreviewWithLongerTimeout(seq)
  }

  // ── 編輯器 ──
  function onTooLong(): void {
    dispatch({ type: 'too-long' })
    setStatusSlot('notice', [STATE_STRINGS.tooLong])
  }

  function onEditorEvent(e: EditorEvent): void {
    // 在 CM6 update 進行中：只 dispatch（reducer 純、效果只寫 DOM）。
    if (e.type === 'too-long') onTooLong()
    else dispatch({ type: e.type })
  }

  const editor = createEditor({
    parent: editorHost,
    doc: initial.text,
    language: inferSource(initial.text),
    basename: initial.basename,
    ...(deps.editor?.capUnits !== undefined ? { capUnits: deps.editor.capUnits } : {}),
    ...(deps.editor?.languageThresholds !== undefined ? { languageThresholds: deps.editor.languageThresholds } : {}),
    onEvent: onEditorEvent,
    onDocChange: () => {
      // 在 CM6 update 進行中：只排計時器。
      if (destroyed) return
      drafts?.onDocChange()
      if (debounce !== null) clearT(debounce)
      debounce = setT(fireParse, PARSE_DEBOUNCE_MS)
    },
    onFileDrop: (files) => {
      void loadFiles(files)
    },
  })

  function jumpTo(from: number): void {
    const pos = Math.min(Math.max(0, Math.trunc(from)), editor.getLength())
    editor.view.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
    editor.focus()
  }

  // ── 草稿（T2.6）──
  if (deps.drafts !== undefined) {
    drafts = wireDrafts({
      store: deps.drafts,
      editor,
      checkbox: autosaveBox,
      setStatusSlot,
      window: deps.window,
      document: doc,
      setTimeout: setT,
      clearTimeout: clearT,
      // F5：草稿寫入成功時補寫哨兵（首份草稿晚於首次 render 的時序）。T3.0：刪草稿連帶刪哨兵，
      // 手動預覽模式（內容尚未證明可渲染）中重寫的草稿也要補回 '1'。
      hasUnconfirmedRender: () => state.sentinelPending || state.manualMode,
    })
    if (restored?.note) setStatusSlot(DRAFT_SLOT, [restored.note])
  }

  // ── 閘口結果 ──

  function applyGateResult(r: GateResult): void {
    if (r.status === 'stale' || r.status === 'no-file') return
    const lines: string[] = []
    const hint = r.ignoredFiles > 0 ? ignoredFilesMessage(r.ignoredFiles) : null
    if (r.status === 'rejected') {
      if (r.reason === 'too-long') {
        // 與編輯器 too-long 同一條路徑（reducer 去重）；多檔提示只進狀態列。
        dispatch({ type: 'too-long' })
        lines.push(STATE_STRINGS.tooLong)
        if (hint !== null) lines.push(hint)
      } else {
        lines.push(r.message)
        if (hint !== null) lines.push(hint)
        announce(lines.join(''))
      }
      setStatusSlot('notice', lines)
      return
    }
    // ok：單一 transaction 取代內容＋basename（不在 CM6 update 中：閘口已 await）。
    if (!editor.replaceAll(r.text, { basename: r.base, yml: r.yml })) {
      onTooLong()
      return
    }
    if (r.flags.hadBom || r.flags.hadCrlf) lines.push(APP_STRINGS.sourceNormalized(r.flags))
    if (hint !== null) {
      lines.push(hint)
      announce(hint)
    }
    setStatusSlot('notice', lines)
  }

  async function loadFiles(files: ArrayLike<GateFile> | null | undefined): Promise<void> {
    const r = await gate.readFiles(files)
    if (destroyed) return
    applyGateResult(r)
  }

  // ── 下載 ──
  const downloads = createDownloadController({
    client,
    getText: () => editor.getText(),
    getBasename: () => editor.getBasename(),
    onBusyChange: (busy) => view.setDownloadBusy(busy),
    onNotice: (notices) => {
      setStatusSlot('notice', notices)
      if (notices[0] !== undefined) announce(notices[0])
    },
    onError: (message) => {
      setStatusSlot('notice', [message])
      announce(message)
    },
    trigger: deps.triggerDownload ?? ((file) => triggerDownload(doc, file)),
  })

  // ── DOM 事件 ──
  const btn = view.downloadButtons
  const manualBtn = view.manualButton
  const onFileChange = (): void => {
    const files = fileInput.files ? Array.from(fileInput.files) : null
    fileInput.value = ''
    void loadFiles(files)
  }
  const onSample = (): void => {
    gate.invalidate()
    editor.replaceAll(SAMPLE_SPEC, { basename: DEFAULT_BASENAME, yml: false })
    setStatusSlot('notice', [])
  }
  const onClear = (): void => {
    gate.invalidate()
    editor.replaceAll('', { basename: DEFAULT_BASENAME, yml: false })
    setStatusSlot('notice', [])
    drafts?.onClear()
  }
  const onManualPreview = (): void => dispatch({ type: 'manual-preview', now: now() })
  const onForceRender = (): void => dispatch({ type: 'force-render', now: now() })
  const onReloadPreview = (): void => dispatch({ type: 'rebuild-requested' })
  const onDownloadYaml = (): void => void downloads.download('yaml')
  const onDownloadJson = (): void => void downloads.download('json')
  const onWindowDragOver = (e: Event): void => {
    e.preventDefault()
  }
  /**
   * PLAN〈輸入閘口〉：window 層一律 `preventDefault`（拖到編輯區外不導航）。PLAN 未規定編輯區
   * 外的檔案拖放是否載入：本實作導向同一個閘口（整頁皆可拖入）。編輯區內的檔案拖放已由
   * editor 的 drop handler 處理（`defaultPrevented`），冒泡到這裡不再重複處理。
   */
  const onWindowDrop = (e: Event): void => {
    const handled = e.defaultPrevented
    e.preventDefault()
    if (handled) return
    const files = (e as DragEvent).dataTransfer?.files
    if (files && files.length > 0) void loadFiles(Array.from(files))
  }

  fileInput.addEventListener('change', onFileChange)
  sampleBtn.addEventListener('click', onSample)
  clearBtn.addEventListener('click', onClear)
  btn.yaml.addEventListener('click', onDownloadYaml)
  btn.json.addEventListener('click', onDownloadJson)
  manualBtn.addEventListener('click', onManualPreview)
  view.forceButton.addEventListener('click', onForceRender)
  view.reloadButton.addEventListener('click', onReloadPreview)
  deps.window.addEventListener('dragover', onWindowDragOver)
  deps.window.addEventListener('drop', onWindowDrop)

  // ── 預覽 bridge ──
  bridge = (deps.bridge ?? noopPreviewBridge)({
    dispatch,
    getState: () => state,
    now,
    setTimeout: setT,
    clearTimeout: clearT,
    mount: view.frameMount,
    document: doc,
  })

  // ── 開機 ──
  // 大文件建立時不發事件（editor.ts）：補一次 language-off，與事件同一路徑。
  if (!editor.isLanguageOn()) dispatch({ type: 'language-off' })
  render()
  bridge.start()
  fireParse()

  return {
    editor,
    gate,
    client,
    downloads,
    getState: () => state,
    dispatch,
    setStatusSlot,
    announce,
    loadFiles,
    openLink,
    destroy(): void {
      if (destroyed) return
      destroyed = true
      if (debounce !== null) clearT(debounce)
      debounce = null
      fileInput.removeEventListener('change', onFileChange)
      sampleBtn.removeEventListener('click', onSample)
      clearBtn.removeEventListener('click', onClear)
      btn.yaml.removeEventListener('click', onDownloadYaml)
      btn.json.removeEventListener('click', onDownloadJson)
      manualBtn.removeEventListener('click', onManualPreview)
      view.forceButton.removeEventListener('click', onForceRender)
      view.reloadButton.removeEventListener('click', onReloadPreview)
      deps.window.removeEventListener('dragover', onWindowDragOver)
      deps.window.removeEventListener('drop', onWindowDrop)
      drafts?.dispose()
      client.dispose()
      bridge.dispose()
      editor.destroy()
    },
  }
}
