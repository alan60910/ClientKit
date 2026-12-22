/**
 * T2.3（(internal design doc) r4〈輸入閘口（gate.ts）〉、R4、〈主頁狀態
 * 模型〉`too-long` 列、〈檔名〉；TASKS.md T2.3）：**檔案來源**閘口——上傳、拖放
 * 檔案、還原草稿三條路徑共用。貼上／拖放文字／打字是 CM6 的事（editor.ts 的
 * `transactionFilter` 封頂），不經本檔。
 *
 * 零 DOM：模組頂層不碰 `document`／`window`；檔案只要求結構型 `GateFile`
 * （`name`＋`size`＋`arrayBuffer()`），瀏覽器 `File`、node 22+ `File`、jsdom
 * `File` 皆符合。node 與 jsdom 皆可測。
 *
 * ── 檔案路徑（`Gate.readFiles`），依序 ──
 * 1. 空清單／null（取消選檔）→ `no-file`，**不**推進世代（進行中的讀取照常）。
 * 2. 推進讀檔世代號（在任何檢查之前：較新的上傳即使被拒，也讓較舊的讀取失效
 *    ——「只有最新一次讀取可套用」）。
 * 3. 多檔只取第一個，其餘計入 `ignoredFiles`（成功與被拒結果皆帶，供 UI 提示）。
 * 4. `size` > 10 MB（10 × 1024 × 1024，與 spike s3 相同）→ `too-large`，**不讀檔**。
 * 5. `await file.arrayBuffer()`；擲錯 → `read-failed`。
 * 6. await 之後**先**比世代號：已被取代 → `stale`（優先於其後任何失敗，被取代
 *    的讀取不得播報舊錯誤）。
 * 7. `decodeBytes`：FF FE／FE FF 開頭 → `utf16`；`TextDecoder('utf-8',
 *    { fatal: true, ignoreBOM: true })` 失敗 → 位元組含 0x00 時 `utf16`，否則
 *    `not-utf8`；成功但結果含 U+0000 → `utf16`（T1.10 發現：無 BOM 的純 ASCII
 *    UTF-16 能通過 fatal UTF-8 解碼，因 NUL 是合法 UTF-8；YAML 與 JSON 都不允許
 *    原文出現 NUL，故拒絕不會誤傷合法規格）。`ignoreBOM: true` 讓 UTF-8 BOM 以
 *    U+FEFF 留在字串中，由第 8 步統一剝除並記錄——檔案與草稿兩條路徑同一口徑。
 * 8. `normalizeText`：剝除**一個**前導 U+FEFF（`hadBom`）；CRLF 與單獨 CR 一律
 *    轉 LF（`hadCrlf`）。
 * 9. 結果長度（UTF-16 code unit，surrogate pair 計 2）> `INPUT_MAX_UNITS` →
 *    `too-long`（r4：閘口自行回報，不依賴 editor 的 filter 靜默丟棄）。恰等於
 *    上限通過。長度在正規化**之後**計，CRLF→LF 可讓檔案落回上限內。
 * 10. 全部通過 → 單一成功物件 `{ text, base, yml, flags, ignoredFiles }`，`base`／
 *    `yml` 來自 `sanitizeBasename(file.name)`。呼叫端以**一個** replace-all
 *    transaction 同時套用內容與 basename（basename 的 undo 由 editor.ts 的
 *    `StateField`＋`invertedEffects` 處理）。
 *
 * ── 草稿路徑（`Gate.readDraft`／`gateDraftText`）──
 * 字串來源、同步：第 8、9、10 步（`base` 來自儲存的 `name`，非字串退預設）。
 * 不做 NUL 啟發式（那是位元組來源的編碼判斷，不應丟掉使用者的草稿）。同樣推進
 * 世代號，避免進行中的上傳在還原之後覆蓋內容。
 *
 * ── 來源旗標（R4）──
 * `hadCrlf` 在 CRLF **或單獨 CR** 任一出現時為 true：旗標用途是讓狀態列告知
 * 「下載一律 LF」，單獨 CR 的檔案同樣與下載結果不同，須告知。`hadBom` 只看
 * 前導 BOM。
 *
 * ── 無副作用 ──
 * 閘口不改動任何外部狀態（除自身世代計數器）；結果為判別聯集，被拒／stale／
 * no-file 時呼叫端自然不碰內容與檔名。`stale`／`no-file` 不帶訊息、不播報。
 */
import { sanitizeBasename } from './filename.js'
import { STATE_STRINGS } from './state.js'
import { INPUT_MAX_UNITS } from './types.js'

/** 檔案大小上限（讀檔前檢查）：10 MB＝10 × 1024 × 1024 bytes。 */
export const FILE_MAX_BYTES = 10 * 1024 * 1024

/**
 * 使用者可見訊息（繁體中文）。`tooLarge` 的 MB 數由 `FILE_MAX_BYTES` 衍生；`tooLong` 即
 * `STATE_STRINGS.tooLong`（PLAN〈主頁狀態模型〉播報字串，單一來源）。
 */
export const GATE_MESSAGES = {
  tooLarge: `檔案超過 ${FILE_MAX_BYTES / (1024 * 1024)} MB 上限，未載入。`,
  notUtf8: '無法以 UTF-8 讀取此檔案，未載入。請確認檔案以 UTF-8 編碼儲存後再試。',
  utf16: '此檔案看起來是 UTF-16 編碼（或不是文字檔），未載入。請先另存為 UTF-8 後再試。',
  readFailed: '讀取檔案失敗，未載入。',
  tooLong: STATE_STRINGS.tooLong,
} as const

/** 多檔時的提示：已處理第一個，略過其餘 `count` 個。 */
export function ignoredFilesMessage(count: number): string {
  return `一次只能載入一個檔案：已處理第一個，略過其餘 ${count} 個。`
}

/** 閘口需要的檔案形狀（瀏覽器／node／jsdom `File` 皆符合）。 */
export interface GateFile {
  readonly name: string
  readonly size: number
  arrayBuffer(): Promise<ArrayBuffer>
}

/** R4 來源旗標。`hadCrlf`：CRLF 或單獨 CR 任一出現。 */
export interface SourceFlags {
  hadBom: boolean
  hadCrlf: boolean
}

export type GateRejectReason = 'too-large' | 'read-failed' | 'utf16' | 'not-utf8' | 'too-long'

export interface GateSuccess {
  status: 'ok'
  origin: 'file' | 'draft'
  /** 正規化後內容：LF、無前導 BOM、長度 ≤ INPUT_MAX_UNITS。 */
  text: string
  /** `sanitizeBasename` 的 basename（不含副檔名）。 */
  base: string
  /** 來源副檔名是否為 `.yml`。 */
  yml: boolean
  flags: SourceFlags
  /** 多檔時被略過的檔案數（草稿恆為 0）。 */
  ignoredFiles: number
}

export interface GateRejection {
  status: 'rejected'
  reason: GateRejectReason
  /** 可直接播報的繁中訊息（`GATE_MESSAGES` 之一）。 */
  message: string
  ignoredFiles: number
}

/** 已被較新讀取取代：呼叫端什麼都不做、不播報。 */
export interface GateStale {
  status: 'stale'
}

/** 沒有檔案（取消選檔、空拖放）：呼叫端什麼都不做。 */
export interface GateNoFile {
  status: 'no-file'
}

export type GateResult = GateSuccess | GateRejection | GateStale | GateNoFile

export type DecodeResult = { ok: true; text: string } | { ok: false; reason: 'utf16' | 'not-utf8' }

// ---------------------------------------------------------------------------
// 純函式
// ---------------------------------------------------------------------------

/** `size` ≤ FILE_MAX_BYTES。 */
export function fitsFileSize(size: number): boolean {
  return size <= FILE_MAX_BYTES
}

/** 長度（UTF-16 code unit）≤ INPUT_MAX_UNITS。 */
export function fitsLength(text: string): boolean {
  return text.length <= INPUT_MAX_UNITS
}

function hasZeroByte(bytes: Uint8Array): boolean {
  return bytes.indexOf(0) !== -1
}

/**
 * fatal UTF-8 解碼（保留 BOM 字元，由 `normalizeText` 剝除）。UTF-16 BOM、
 * 解碼失敗且含 0x00、解碼成功但含 U+0000 → `utf16`；其餘失敗 → `not-utf8`。
 */
export function decodeBytes(bytes: Uint8Array): DecodeResult {
  if (bytes.length >= 2) {
    const b0 = bytes[0]
    const b1 = bytes[1]
    if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff)) return { ok: false, reason: 'utf16' }
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return { ok: false, reason: hasZeroByte(bytes) ? 'utf16' : 'not-utf8' }
  }
  if (text.indexOf(String.fromCharCode(0)) !== -1) return { ok: false, reason: 'utf16' }
  return { ok: true, text }
}

/** CRLF 與單獨 CR 一律轉 LF。 */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** 剝除一個前導 BOM（U+FEFF）並正規化換行，回報 R4 來源旗標。 */
export function normalizeText(text: string): { text: string; flags: SourceFlags } {
  const hadBom = text.charCodeAt(0) === 0xfeff
  const body = hadBom ? text.slice(1) : text
  const hadCrlf = body.indexOf('\r') !== -1
  return { text: hadCrlf ? normalizeNewlines(body) : body, flags: { hadBom, hadCrlf } }
}

function reject(reason: GateRejectReason, ignoredFiles: number): GateRejection {
  const message =
    reason === 'too-large'
      ? GATE_MESSAGES.tooLarge
      : reason === 'read-failed'
        ? GATE_MESSAGES.readFailed
        : reason === 'utf16'
          ? GATE_MESSAGES.utf16
          : reason === 'not-utf8'
            ? GATE_MESSAGES.notUtf8
            : GATE_MESSAGES.tooLong
  return { status: 'rejected', reason, message, ignoredFiles }
}

function finish(
  decoded: string,
  rawName: unknown,
  origin: GateSuccess['origin'],
  ignoredFiles: number,
): GateSuccess | GateRejection {
  const { text, flags } = normalizeText(decoded)
  if (!fitsLength(text)) return reject('too-long', ignoredFiles)
  const { base, yml } = sanitizeBasename(rawName)
  return { status: 'ok', origin, text, base, yml, flags, ignoredFiles }
}

/** 檔案路徑第 7–10 步（已讀出位元組之後；同步、純）。 */
export function gateBytes(bytes: Uint8Array, name: string, ignoredFiles = 0): GateSuccess | GateRejection {
  const decoded = decodeBytes(bytes)
  if (!decoded.ok) return reject(decoded.reason, ignoredFiles)
  return finish(decoded.text, name, 'file', ignoredFiles)
}

/** 草稿路徑：字串來源（換行／BOM 正規化＋長度上限＋儲存名淨化）。 */
export function gateDraftText(text: string, storedName: unknown): GateSuccess | GateRejection {
  return finish(text, storedName, 'draft', 0)
}

// ---------------------------------------------------------------------------
// 世代號
// ---------------------------------------------------------------------------

export interface Gate {
  /**
   * 上傳／拖放檔案：多檔只取第一個。`FileList`、`File[]` 皆可；null／空 →
   * `no-file`。永不擲錯。
   */
  readFiles(files: ArrayLike<GateFile> | null | undefined): Promise<GateResult>
  /** 還原草稿（同步）；推進世代號。 */
  readDraft(text: string, storedName: unknown): GateSuccess | GateRejection
  /** 讓進行中的讀取失效（例：清空、載入範例等其他整份取代內容的動作）。 */
  invalidate(): void
}

export function createGate(): Gate {
  let generation = 0

  return {
    async readFiles(files) {
      if (files == null || files.length === 0) return { status: 'no-file' }
      const gen = ++generation
      const file = files[0]!
      const ignoredFiles = files.length - 1

      if (!fitsFileSize(file.size)) return reject('too-large', ignoredFiles)

      let bytes: Uint8Array
      try {
        bytes = new Uint8Array(await file.arrayBuffer())
      } catch {
        if (gen !== generation) return { status: 'stale' }
        return reject('read-failed', ignoredFiles)
      }
      if (gen !== generation) return { status: 'stale' }

      return gateBytes(bytes, file.name, ignoredFiles)
    },

    readDraft(text, storedName) {
      generation++
      return gateDraftText(text, storedName)
    },

    invalidate() {
      generation++
    },
  }
}
