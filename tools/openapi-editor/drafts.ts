/**
 * openapi-editor 草稿接線（sprint 19 T2.6；PLAN r4 R6〈草稿（R6）〉；storage.ts 檔頭契約）。
 * 由 app.ts 的 `boot` 在 `BootDeps.drafts`（`createDraftStore(...)`）存在時使用。
 *
 * ── 開頁還原（`restoreDraft`，在建立編輯器之前）──
 * `store.readDraft()`（信封白名單＋上限＋名稱淨化）→ `gate.readDraft(text, name)`（換行／BOM
 * 正規化、長度上限、名稱再淨化；同時推進閘口世代）。成功 → 初始內容＋basename，哨兵為 `'1'`
 * 時進手動預覽模式。草稿 key 存在卻無法還原（壞信封、超限、閘口拒絕）→ 回 `null`（呼叫端退回
 * 範例）並附狀態列說明（不播報）。讀取無副作用：壞信封留著，由下次寫入覆蓋。
 * 例外：autosave 已關閉（key 為 `'0'`）時一律不還原，草稿 key 存在就刪除（R6；修復批 F4）。
 * 沒有還原任何草稿（無、壞信封、閘口拒絕、autosave 關閉）時一併清掉哨兵：哨兵只描述草稿的上次
 * 渲染，沒有對象的 `'1'` 會被之後的首份草稿沿用（T3.0，review N9）。
 *
 * ── 自動存檔（`wireDrafts`）──
 * - doc 變更（CM6 update 進行中呼叫）只標記 dirty 並重排 1 s debounce。
 * - 到點、`pagehide`、`visibilitychange`→hidden：dirty 才寫；寫入時先 `getLength()`，超過
 *   草稿上限直接走「草稿未儲存」（不 `getText()`），否則才取全文。
 * - 寫入成功且 `hasUnconfirmedRender()` → 補 `markRenderPending()`（首份草稿晚於首次 render；
 *   T3.0 起刪草稿一律連帶刪哨兵，刪後再寫的草稿也靠這條補回）。
 * - **空內容 ⇒ 刪草稿**（不存空信封：清空後下次開頁回到首訪狀態）。
 * - 寫入前由 storage.ts 重讀 autosave key：`'autosave-off'` → 同步勾選框、停止寫入。
 * - `too-large`／`failed`（storage.ts 已刪舊草稿）→ 狀態列常駐「草稿未儲存」，直到之後一次
 *   成功寫入（或刪除）為止。
 * - 勾選框：取消 → `setAutosave(false)`（立即刪草稿）、丟掉待寫；回 false（`'0'` 沒寫進
 *   storage）→ 狀態列常駐「「關閉自動存檔」未儲存…」。勾回 → `setAutosave(true)` 並立即寫入
 *   目前內容。
 * - 其他分頁（`storage` 事件）：autosave 變更同步勾選框（關閉時丟掉待寫，並自行再刪一次草稿：
 *   本分頁的寫入可能晚於對方的刪除才落地；T3.0）；草稿被其他分頁
 *   改寫 → 狀態列「此草稿已在其他分頁變更，下次寫入會覆蓋」（last-writer-wins，下次成功寫入
 *   後撤下）；被刪除或 `clear()` → 撤下該提示。
 * - 「清空」→ 刪草稿、丟掉待寫。
 * - reducer 哨兵效果：`set` → `markRenderPending()`（storage 決定是否真寫：草稿存在且 autosave
 *   開）；`clear` → `clearRenderPending()`。
 */
import type { InitialContent } from './types.js'
import type { EditorHandle } from './editor.js'
import { draftName } from './filename.js'
import type { Gate } from './gate.js'
import { DRAFT_MAX_UNITS, type DraftStore, type StorageChange, type StorageEventSource } from './storage.js'

/** PLAN R6：debounce 1 s 寫入。 */
export const DRAFT_DEBOUNCE_MS = 1000

export const DRAFT_STRINGS = {
  /** PLAN 原文「草稿未儲存」＋原因。 */
  notSavedTooLarge: `草稿未儲存（內容超過草稿上限 ${DRAFT_MAX_UNITS.toLocaleString('en-US')} 字元）`,
  notSavedFailed: '草稿未儲存（瀏覽器儲存空間不足或無法存取）',
  /** PLAN 原文。 */
  otherTab: '此草稿已在其他分頁變更，下次寫入會覆蓋',
  restoreFailed: '上次的草稿無法還原（格式不符或超過上限），已改為載入範例。',
  /** `setAutosave(false)` 回 false：「關閉」沒存進 storage，下次開頁會 fail-open 回到開啟（T3.0）。 */
  autosaveOffNotSaved: '「關閉自動存檔」未儲存（瀏覽器儲存空間不足或無法存取），重新開頁後會恢復為開啟',
} as const

/** 狀態列槽位名稱。 */
export const DRAFT_SLOT = 'draft'
export const DRAFT_OTHER_TAB_SLOT = 'draft-other-tab'

export interface RestoreResult {
  /** 還原成功的初始內容；`null` → 呼叫端用預設（範例）。 */
  initial: InitialContent | null
  /** 狀態列說明（無法還原時）。 */
  note: string | null
}

export function restoreDraft(store: DraftStore, gate: Gate): RestoreResult {
  // R6「關閉自動存檔時立即刪除既有草稿」：autosave 已關卻仍有草稿（跨分頁競態：B 關閉時
  // A 剛寫回）→ 不還原、刪除（壞信封亦同），走範例；不附狀態列說明（修復批 F4）。
  // 無條件呼叫：草稿不在時也要清掉殘留的哨兵（deleteDraft 連帶刪哨兵；T3.0）。
  if (!store.isAutosaveOn()) {
    store.deleteDraft()
    return { initial: null, note: null }
  }
  const draft = store.readDraft()
  if (draft === null) {
    const note = store.hasDraft() ? DRAFT_STRINGS.restoreFailed : null
    // 沒有還原任何草稿：哨兵沒有對象，清掉，免得之後的首份草稿沿用殘留的 '1'（T3.0，review N9）。
    store.clearRenderPending()
    return { initial: null, note }
  }
  const r = gate.readDraft(draft.text, draftName(draft.base, draft.yml))
  if (r.status !== 'ok') {
    store.clearRenderPending()
    return { initial: null, note: DRAFT_STRINGS.restoreFailed }
  }
  return {
    initial: {
      text: r.text,
      basename: { base: r.base, yml: r.yml },
      manualPreview: store.isRenderPending(),
    },
    note: null,
  }
}

export interface DraftWiringDeps {
  store: DraftStore
  /** `getLength()` 先判斷草稿上限，超過就不取全文（修復批 F7）。 */
  editor: Pick<EditorHandle, 'getText' | 'getLength' | 'getBasename'>
  /**
   * 目前內容是否「尚未證明可渲染」：有已送出、尚未確認的 render，或仍在手動預覽模式（app 傳
   * `() => state.sentinelPending || state.manualMode`）。草稿寫入成功時為 true → 補
   * `store.markRenderPending()`（修復批 F5；T3.0 加手動預覽模式：刪草稿連帶刪哨兵後，手動模式中
   * 重寫的草稿仍須帶 `'1'`）。省略 → 不補寫。
   */
  hasUnconfirmedRender?: () => boolean
  checkbox: HTMLInputElement
  setStatusSlot(slot: string, lines: readonly string[]): void
  /** `pagehide`、`storage` 事件源。 */
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>
  /** `visibilitychange` 與 `visibilityState`。 */
  document: Document
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface DraftWiring {
  /** CM6 update 進行中呼叫：只排程。 */
  onDocChange(): void
  /** 「清空」之後。 */
  onClear(): void
  onSentinel(kind: 'set' | 'clear'): void
  /** 立即寫入待寫內容（測試與生命週期事件用）。 */
  flush(): void
  dispose(): void
}

export function wireDrafts(deps: DraftWiringDeps): DraftWiring {
  const { store, editor, checkbox } = deps
  let timer: unknown = null
  let dirty = false
  let disposed = false

  checkbox.checked = store.isAutosaveOn()

  function cancelPending(): void {
    if (timer !== null) deps.clearTimeout(timer)
    timer = null
    dirty = false
  }

  function writeNow(): void {
    timer = null
    dirty = false
    if (disposed) return
    const length = editor.getLength()
    if (length > DRAFT_MAX_UNITS) {
      // 與 storage.ts writeDraft 同序：先重讀 autosave（關閉 → 同步勾選框、不動草稿 key），
      // 再刪舊草稿並常駐「草稿未儲存」——但不為了一個必然被拒的寫入先 toString 全文。
      if (!store.isAutosaveOn()) {
        checkbox.checked = false
        return
      }
      store.deleteDraft()
      deps.setStatusSlot(DRAFT_SLOT, [DRAFT_STRINGS.notSavedTooLarge])
      return
    }
    const text = length === 0 ? '' : editor.getText()
    if (text === '') {
      // 空內容不存信封：刪除即可（關閉 autosave 時草稿本來就不在，刪除無害）。
      if (store.isAutosaveOn()) {
        store.deleteDraft()
        deps.setStatusSlot(DRAFT_SLOT, [])
        deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [])
      } else {
        checkbox.checked = false
      }
      return
    }
    const { base, yml } = editor.getBasename()
    const result = store.writeDraft({ base, yml, text })
    switch (result) {
      case 'saved':
        // F5：render 先於（首份）草稿送出時，sentinel-set 當下沒有草稿而沒寫；草稿此刻存在，
        // 若那次 render 仍未確認就補寫（storage 照舊檢查「草稿存在且 autosave 開」）。
        if (deps.hasUnconfirmedRender?.() === true) store.markRenderPending()
        deps.setStatusSlot(DRAFT_SLOT, [])
        deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [])
        return
      case 'autosave-off':
        checkbox.checked = false
        return
      case 'too-large':
        deps.setStatusSlot(DRAFT_SLOT, [DRAFT_STRINGS.notSavedTooLarge])
        return
      case 'failed':
        deps.setStatusSlot(DRAFT_SLOT, [DRAFT_STRINGS.notSavedFailed])
        return
    }
  }

  function flush(): void {
    if (!dirty) return
    if (timer !== null) deps.clearTimeout(timer)
    writeNow()
  }

  const onPageHide = (): void => flush()
  const onVisibility = (): void => {
    if (deps.document.visibilityState === 'hidden') flush()
  }
  const onCheckbox = (): void => {
    if (checkbox.checked) {
      store.setAutosave(true)
      dirty = true
      flush()
    } else {
      cancelPending()
      // 回傳值＝'0' 是否真的寫入 storage。false：草稿已盡力刪除、本分頁照樣停寫（勾選框未勾，
      // onDocChange 不排程），但偏好沒存下來——下次開頁會 fail-open 回到開啟、F4 清理也不會觸發，
      // 所以在狀態列常駐告知（直到勾回後成功寫入，或其他分頁成功關閉）。
      const persisted = store.setAutosave(false)
      // 關閉後不再有草稿：撤下與草稿狀態相關的提示。
      deps.setStatusSlot(DRAFT_SLOT, persisted ? [] : [DRAFT_STRINGS.autosaveOffNotSaved])
      deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [])
    }
  }
  const onStorage = (change: StorageChange): void => {
    if (disposed) return
    switch (change.kind) {
      case 'autosave':
        checkbox.checked = change.on
        if (!change.on) {
          cancelPending()
          // 不只靠關閉的那個分頁刪：本分頁的寫入可能在對方 removeItem 之後才落地（寫入前重讀
          // autosave 與 setItem 之間的窗口）。這裡再刪一次（連帶哨兵；T3.0，review N8）。
          store.deleteDraft()
          deps.setStatusSlot(DRAFT_SLOT, [])
          deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [])
        }
        return
      case 'draft-changed':
        deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [DRAFT_STRINGS.otherTab])
        return
      case 'draft-removed':
        deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [])
        return
      case 'cleared':
        checkbox.checked = true
        deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [])
        return
    }
  }

  deps.window.addEventListener('pagehide', onPageHide)
  deps.document.addEventListener('visibilitychange', onVisibility)
  checkbox.addEventListener('change', onCheckbox)
  const unsubscribe = store.subscribe(deps.window as unknown as StorageEventSource, onStorage)

  return {
    onDocChange(): void {
      // autosave 關閉時不排程（避免每秒 getText() 大文件）；其他分頁重新開啟時經 storage
      // 事件同步勾選框，之後的變更照常排程。
      if (disposed || !checkbox.checked) return
      dirty = true
      if (timer !== null) deps.clearTimeout(timer)
      timer = deps.setTimeout(writeNow, DRAFT_DEBOUNCE_MS)
    },
    onClear(): void {
      cancelPending()
      store.deleteDraft()
      deps.setStatusSlot(DRAFT_SLOT, [])
      deps.setStatusSlot(DRAFT_OTHER_TAB_SLOT, [])
    },
    onSentinel(kind): void {
      if (kind === 'set') store.markRenderPending()
      else store.clearRenderPending()
    },
    flush,
    dispose(): void {
      if (disposed) return
      if (timer !== null) deps.clearTimeout(timer)
      timer = null
      disposed = true
      deps.window.removeEventListener('pagehide', onPageHide)
      deps.document.removeEventListener('visibilitychange', onVisibility)
      checkbox.removeEventListener('change', onCheckbox)
      unsubscribe()
    },
  }
}
