/**
 * T1.7（(internal design doc) R6、〈草稿（R6）〉；TASKS.md
 * T1.7）：openapi-editor 三把 localStorage key 的**唯一寫入者**與讀取端
 * 驗證。純邏輯、零 DOM、零全域存取：Storage 與 `storage` 事件源一律由呼叫
 * 端注入（main.ts／T2.6 傳 `localStorage` 與 `window`），node 可測。
 *
 * ── 三把 key（字面釘值集中於 `src/storage-keys-pin.test.ts`）──
 * - `DRAFT_KEY`：JSON 信封 `{ v: 1, name, text }`。`name` 寫入
 *   `draftName(base, yml)`，讀回再過 `sanitizeBasename`。
 * - `AUTOSAVE_KEY`：sentinel `'0'`＝關閉；缺失、讀取擲錯、其他任何值一律
 *   開啟（fail-open，比照 statusline `catalog-collapse.ts` 的謂詞寫法）。
 *   開啟時 `removeItem`（不寫 `'1'`：移除不會碰配額，也是「無偏好」的正確
 *   表達）。
 * - `RENDER_PENDING_KEY`：開機哨兵 `'1'`＝上次渲染沒完成。獨立小 key，
 *   避免每輪 render 重寫最大 1M 的信封。
 *
 * ── 注入與失敗 ──
 * `createDraftStore(storage)` 的 `storage` 可為 `null`：取得 `localStorage`
 * 本身就可能擲錯（存取被拒），呼叫端以 try/catch 取得失敗時傳 `null`。
 * 每次存取都包 try/catch，任何方法都不拋出。模組本身無狀態（不快取任何值），
 * 所以兩個分頁、兩個實例只透過 storage 本身互相影響（last-writer-wins）。
 *
 * ── 寫入規則 ──
 * - `writeDraft`：①重讀 autosave，`'0'` → 不寫、回 `'autosave-off'`（UI
 *   據此更新開關）；② `text.length` 超過 1,000,000 UTF-16 unit → 刪舊草稿、
 *   回 `'too-large'`；③ `setItem` 擲錯（`QuotaExceededError`、
 *   `SecurityError` 等）→ 刪舊草稿、回 `'failed'`。②③刪舊草稿是為了避免
 *   下次開頁還原到較舊版本。debounce（1 s）與 `pagehide` flush 屬 T2.6。
 * - `setAutosave(false)`：先寫 `'0'` 再刪草稿（順序讓其他分頁在草稿被刪之前
 *   就讀得到關閉）；若第一次寫 `'0'` 因配額失敗，刪草稿釋出空間後重試一次。
 *   回傳 `'0'` 是否真的寫入（false＝偏好沒存下來：下次開頁 fail-open 回到開啟，
 *   開機的 F4 清理也不會觸發；drafts.ts 據此在狀態列告知）。
 * - `deleteDraft`（「清空」、空內容、開機 F4 清理）：刪草稿。
 * - `markRenderPending`：只在「草稿存在（key 存在即可，不解析信封）且
 *   autosave 開啟」時寫 `'1'`。`clearRenderPending` 無條件 `removeItem`。
 *   呼叫時機有二：reducer 的 `sentinel-set` 效果（送出 render 前），以及
 *   drafts.ts 在草稿寫入成功且仍有未確認 render 時補寫（首訪時 render 早於
 *   第一份草稿；修復批 F5）。
 *
 * ── 哨兵隨草稿刪除（T3.0，review N9；取代 M2 的「刻意不刪」）──
 * 草稿 key 的**每一次**移除（`deleteDraft`、`setAutosave(false)`、`writeDraft`
 * 的 too-large／failed）都在草稿移除成功後連帶 `removeItem` 哨兵：哨兵描述的是
 * 「這份草稿」的上次渲染，草稿不在了，殘留的 `'1'` 會被之後的新草稿沿用，讓
 * 下次開頁無故進入手動預覽模式。草稿移除失敗（草稿還在）則哨兵照留。
 * M2 不刪的理由是「卡住的 render 尚未回報 → 刪草稿連帶刪哨兵 → 之後同內容寫入
 * 成功 → 重開自動渲染卡死內容」；這條路徑由 drafts.ts 的補寫規則擋下（修復批
 * F5）：草稿寫入成功時，只要仍有未確認的 render（或仍在手動預覽模式），立即
 * `markRenderPending()`。
 *
 * ── 讀取規則 ──
 * `parseDraftEnvelope`：非字串、非 JSON、非純物件（陣列／null）、鍵集合不
 * 恰為 `v`／`name`／`text`（含 `__proto__`、`constructor` 等多餘自有鍵）、
 * `v !== 1`（嚴格數字 1）、`name`／`text` 非字串、`text` 超過上限 → `null`
 * （視為無草稿）。回傳全新物件，不外洩解析出的物件。讀取無副作用：壞信封
 * 不刪除，由下次寫入覆蓋。
 * `isRenderPending`：讀取擲錯或 storage 不可用 → `true`（錯判只導向保守的
 * 「不自動渲染」）。
 *
 * ── `storage` 事件 ──
 * `classifyStorageEvent(e, area)`：`storageArea !== area`（含 sessionStorage
 * 事件、`null`）→ 忽略；autosave key → `{kind:'autosave', on}`（同一個
 * fail-open 謂詞）；draft key → `draft-changed`（新值為字串，不論合法與否）
 * 或 `draft-removed`；`key === null`（其他分頁 `localStorage.clear()`）→
 * `cleared`（＝無草稿、autosave 回到預設開啟）；render-pending 與其他 key →
 * 忽略。`subscribe` 以注入的事件源掛／卸 `storage` 監聽。
 */
import { draftName, sanitizeBasename } from './filename.js'

export const DRAFT_KEY = 'clientkit-openapi-editor-draft'
export const AUTOSAVE_KEY = 'clientkit-openapi-editor-autosave'
export const RENDER_PENDING_KEY = 'clientkit-openapi-editor-render-pending'

/** autosave key 的「關閉」sentinel；其他任何狀態皆為開啟。 */
export const AUTOSAVE_OFF_SENTINEL = '0'
/** render-pending key 的「上次渲染未完成」sentinel。 */
export const RENDER_PENDING_SENTINEL = '1'
/** 草稿信封版本（讀取端要求嚴格相等）。 */
export const DRAFT_ENVELOPE_VERSION = 1
/** 草稿 `text` 上限（UTF-16 code unit），寫入端與讀取端共用。 */
export const DRAFT_MAX_UNITS = 1_000_000

/** 注入的 Storage 介面（`window.localStorage` 結構相容）。 */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** `StorageEvent` 用到的欄位（真實 `StorageEvent` 結構相容）。 */
export interface StorageEventLike {
  readonly key: string | null
  readonly newValue: string | null
  readonly oldValue?: string | null
  readonly storageArea: unknown
}

/** 注入的 `storage` 事件源（`window` 結構相容）。 */
export interface StorageEventSource {
  addEventListener(type: 'storage', listener: (e: StorageEventLike) => void): void
  removeEventListener(type: 'storage', listener: (e: StorageEventLike) => void): void
}

/** 讀回並驗證過的草稿。 */
export interface Draft {
  base: string
  yml: boolean
  text: string
}

export type WriteDraftResult = 'saved' | 'autosave-off' | 'too-large' | 'failed'

export type StorageChange =
  | { kind: 'autosave'; on: boolean }
  | { kind: 'draft-changed' }
  | { kind: 'draft-removed' }
  | { kind: 'cleared' }

export interface DraftStore {
  /** autosave 偏好（fail-open）。 */
  isAutosaveOn(): boolean
  /** 開／關 autosave；關閉時立即刪草稿（連帶哨兵）。回傳偏好是否真的寫入 storage。 */
  setAutosave(on: boolean): boolean
  /** 讀回草稿；無、壞信封、讀取失敗 → `null`。 */
  readDraft(): Draft | null
  /** 寫入草稿（見檔頭「寫入規則」）。 */
  writeDraft(draft: Draft): WriteDraftResult
  /** 刪草稿，成功時連帶刪哨兵；回傳草稿 `removeItem` 是否成功。 */
  deleteDraft(): boolean
  /** 草稿 key 是否存在（不驗證內容）；讀取失敗 → `false`。 */
  hasDraft(): boolean
  /** 草稿存在且 autosave 開啟時寫哨兵；回傳是否寫入。 */
  markRenderPending(): boolean
  /** 無條件移除哨兵。 */
  clearRenderPending(): void
  /** 哨兵是否為 `'1'`；讀取失敗 → `true`（保守）。 */
  isRenderPending(): boolean
  /** 訂閱其他分頁的變更；回傳退訂函式。 */
  subscribe(source: StorageEventSource, onChange: (change: StorageChange) => void): () => void
}

const ENVELOPE_KEYS = ['v', 'name', 'text'] as const

/** autosave 值的單一謂詞：只有 `'0'` 是關閉。 */
function autosaveOnFromValue(value: string | null): boolean {
  return value !== AUTOSAVE_OFF_SENTINEL
}

/** 草稿信封白名單驗證（見檔頭「讀取規則」）。 */
export function parseDraftEnvelope(raw: unknown): Draft | null {
  if (typeof raw !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const keys = Object.keys(parsed)
  if (keys.length !== ENVELOPE_KEYS.length) return null
  if (!ENVELOPE_KEYS.every((k) => Object.hasOwn(parsed as object, k))) return null
  const { v, name, text } = parsed as Record<(typeof ENVELOPE_KEYS)[number], unknown>
  if (v !== DRAFT_ENVELOPE_VERSION) return null
  if (typeof name !== 'string' || typeof text !== 'string') return null
  if (text.length > DRAFT_MAX_UNITS) return null
  const { base, yml } = sanitizeBasename(name)
  return { base, yml, text }
}

/** `storage` 事件分類（見檔頭「`storage` 事件」）。 */
export function classifyStorageEvent(e: StorageEventLike, area: StorageLike | null): StorageChange | null {
  if (area === null || e.storageArea !== area) return null
  if (e.key === null) return { kind: 'cleared' }
  if (e.key === AUTOSAVE_KEY) return { kind: 'autosave', on: autosaveOnFromValue(e.newValue) }
  if (e.key === DRAFT_KEY) return e.newValue === null ? { kind: 'draft-removed' } : { kind: 'draft-changed' }
  return null
}

export function createDraftStore(storage: StorageLike | null): DraftStore {
  const get = (key: string): { ok: true; value: string | null } | { ok: false } => {
    if (storage === null) return { ok: false }
    try {
      return { ok: true, value: storage.getItem(key) }
    } catch {
      return { ok: false }
    }
  }
  const set = (key: string, value: string): boolean => {
    if (storage === null) return false
    try {
      storage.setItem(key, value)
      return true
    } catch {
      return false
    }
  }
  const remove = (key: string): boolean => {
    if (storage === null) return false
    try {
      storage.removeItem(key)
      return true
    } catch {
      return false
    }
  }

  const isAutosaveOn = (): boolean => {
    const r = get(AUTOSAVE_KEY)
    return r.ok ? autosaveOnFromValue(r.value) : true
  }

  const hasDraft = (): boolean => {
    const r = get(DRAFT_KEY)
    return r.ok && r.value !== null
  }

  /** 刪草稿；草稿 key 確定不在了（移除成功，含本來就沒有）才連帶刪哨兵（見檔頭）。 */
  const removeDraft = (): boolean => {
    const ok = remove(DRAFT_KEY)
    if (ok) remove(RENDER_PENDING_KEY)
    return ok
  }

  return {
    isAutosaveOn,

    setAutosave(on) {
      if (on) return remove(AUTOSAVE_KEY)
      const first = set(AUTOSAVE_KEY, AUTOSAVE_OFF_SENTINEL)
      removeDraft()
      return first || set(AUTOSAVE_KEY, AUTOSAVE_OFF_SENTINEL)
    },

    readDraft() {
      const r = get(DRAFT_KEY)
      return r.ok ? parseDraftEnvelope(r.value) : null
    },

    writeDraft({ base, yml, text }) {
      if (storage === null) return 'failed'
      if (!isAutosaveOn()) return 'autosave-off'
      if (text.length > DRAFT_MAX_UNITS) {
        removeDraft()
        return 'too-large'
      }
      const payload = JSON.stringify({ v: DRAFT_ENVELOPE_VERSION, name: draftName(base, yml), text })
      if (set(DRAFT_KEY, payload)) return 'saved'
      removeDraft()
      return 'failed'
    },

    deleteDraft: removeDraft,

    hasDraft,

    markRenderPending() {
      if (!hasDraft() || !isAutosaveOn()) return false
      return set(RENDER_PENDING_KEY, RENDER_PENDING_SENTINEL)
    },

    clearRenderPending() {
      remove(RENDER_PENDING_KEY)
    },

    isRenderPending() {
      const r = get(RENDER_PENDING_KEY)
      return r.ok ? r.value === RENDER_PENDING_SENTINEL : true
    },

    subscribe(source, onChange) {
      const listener = (e: StorageEventLike): void => {
        const change = classifyStorageEvent(e, storage)
        if (change !== null) onChange(change)
      }
      try {
        source.addEventListener('storage', listener)
      } catch {
        // 事件源不可用：退化為只靠寫入前重讀（見檔頭）。
      }
      return () => {
        try {
          source.removeEventListener('storage', listener)
        } catch {
          // 同上。
        }
      }
    },
  }
}
