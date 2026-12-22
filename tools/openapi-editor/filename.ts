/**
 * T1.4（(internal design doc)〈檔名（`filename.ts`）〉；TASKS.md
 * T1.4）：上傳／草稿來源的 basename 淨化與下載副檔名決定。純邏輯、零 DOM，
 * node 可測。
 *
 * ── 固定管線（PLAN r3，依序，不得重排）──
 * 1. 去路徑：以 `/` 與 `\` 切分取最後一段。
 * 2. 剝除**一層**已知副檔名（`.yaml`／`.yml`／`.json`，不分大小寫），記錄
 *    來源是否為 `.yml`。只看原字串結尾：`a.yaml.` 不剝（第 6 步去尾點後
 *    露出的 `.yaml` 也不回頭再剝）；被方向標記（例如 U+200E）隔開的 `.y`＋標記＋`aml` 亦不剝。
 * 3. 刪除：C0 控制字元（U+0000–001F）、DEL 與 C1（U+007F–009F）、bidi
 *    控制字元（U+202A–202E、U+2066–2069）、方向標記（U+200E、U+200F、
 *    U+061C）、Windows 非法字元 `<>:"/\|?*`。
 * 4. Windows 保留名：取**第一個點之前的主幹**、去掉主幹尾端空白後比對（不分
 *    大小寫）。清單＝`CON` `PRN` `AUX` `NUL` `CONIN$` `CONOUT$`
 *    `COM0`–`COM9` `LPT0`–`LPT9`，以及上標變體 `COM¹²³`／`LPT¹²³`
 *    （U+00B9／U+00B2／U+00B3）——依 Microsoft「Naming Files」文件列舉，
 *    多列入的 `COM0`／`LPT0`／`CONIN$`／`CONOUT$` 只是多加一個底線，無害。
 *    命中時把 `_` **插在保留字正後方**（主幹尾端空白與第一個點之前）：
 *    `CON.backup` → `CON_.backup`、`CON .backup` → `CON_ .backup`、
 *    `NUL ` → `NUL_ `（第 6 步再去尾空白）。不加在整串結尾，否則
 *    `CON.backup_` 再淨化一次仍命中，草稿 round-trip 會壞。
 *    「去主幹尾端空白後比對」是為了擋 `CON ` 這類——不比對的話第 6 步去尾
 *    空白後會重新造出 `CON`。
 * 5. 截斷至 100 個 UTF-16 code unit；若第 100 個 unit（index 99）是高代理
 *    就截在 99，絕不切開代理對。
 * 6. 去結尾點與空白（JS `\s`，含 NBSP、全形空白）。
 * 7. 空值退 `openapi`。
 *    （收尾防護）第 5 步截斷若切進主幹（主幹長於 100），第 6 步去尾空白
 *    可能重新露出保留字（例：`CON`＋97 個空白＋`x`）。此時再套一次第 4 步
 *    的插底線規則。此防護只在該情境生效，其餘輸入結果與純八步管線相同。
 * 8. 附加副檔名：一律由**下載格式**決定（`downloadFilename`）；來源為
 *    `.yml` 且下載 YAML 時保留 `.yml`。
 *
 * ── 草稿名 ──
 * 草稿信封的 `name` 存 `draftName(base, yml)`＝`base`＋（`.yml`｜`.yaml`），
 * 讀回再過 `sanitizeBasename`。對任何由 `sanitizeBasename` 產生的 `base`，
 * `sanitizeBasename(draftName(base, yml))` 恆等於 `{ base, yml }`（測試以
 * 全 fixture 驗證）：`base` 已無路徑分隔、非法字元、保留主幹、尾點尾空白，
 * 且長度 ≤ 100，第 2 步恰好剝回附加的那一層。
 *
 * ── 範圍外 ──
 * 不處理孤立代理（lone surrogate）、零寬字元（U+200B–200D、U+FEFF）與
 * U+2028／2029：PLAN 未列入；瀏覽器下載時自行處理檔名編碼。
 */

/** 第 7 步的預設 basename。 */
export const DEFAULT_BASENAME = 'openapi'

/** 第 5 步的長度上限（UTF-16 code unit）。 */
export const MAX_BASENAME_UNITS = 100

export interface SanitizedBasename {
  /** 淨化後的 basename（不含副檔名），非空、≤ 100 unit。 */
  base: string
  /** 來源副檔名是否為 `.yml`（不分大小寫）。 */
  yml: boolean
}

const PATH_SEPARATOR = /[\\/]/
const KNOWN_EXTENSION = /\.(ya?ml|json)$/i
/**
 * 第 3 步刪除的字元類：C0（U+0000–001F）、DEL 與 C1（U+007F–009F）、方向標記（U+200E、
 * U+200F、U+061C）、bidi 控制字元（U+202A–202E、U+2066–2069）、Windows 非法字元
 * `<>:"/` 反斜線 `|?*`。以 code point 組成（比照 convert.ts）：原始碼不放這些不可見字元的
 * 字面，也不寫 regex 跳脫（編輯工具曾把跳脫還原成實際字元，造成無法目視審查的原始碼）。
 */
const cp = (...codes: number[]): string => String.fromCharCode(...codes)
const STRIPPED_CHARS = new RegExp(
  `[${cp(0x00)}-${cp(0x1f)}${cp(0x7f)}-${cp(0x9f)}${cp(0x200e, 0x200f, 0x061c)}` +
    `${cp(0x202a)}-${cp(0x202e)}${cp(0x2066)}-${cp(0x2069)}<>:"/${cp(0x5c, 0x5c)}|?*]`,
  'g',
)
const RESERVED_STEM = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])$/i
const TRAILING_WHITESPACE = /\s+$/
const TRAILING_DOTS_AND_WHITESPACE = /[.\s]+$/

/**
 * 第 4 步：主幹（第一個點之前、去尾空白）命中保留名時，在保留字正後方插入
 * `_`；未命中原樣回傳。
 */
function escapeReservedStem(name: string): string {
  const dot = name.indexOf('.')
  const stem = (dot === -1 ? name : name.slice(0, dot)).replace(TRAILING_WHITESPACE, '')
  if (!RESERVED_STEM.test(stem)) return name
  return `${stem}_${name.slice(stem.length)}`
}

/** 第 5 步：截斷至上限，不切開代理對。 */
function truncateUnits(name: string): string {
  if (name.length <= MAX_BASENAME_UNITS) return name
  let cut = MAX_BASENAME_UNITS
  const last = name.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return name.slice(0, cut)
}

/**
 * 第 1–7 步。非字串輸入（storage 讀回的怪值等）一律
 * `{ base: 'openapi', yml: false }`。
 */
export function sanitizeBasename(raw: unknown): SanitizedBasename {
  if (typeof raw !== 'string') return { base: DEFAULT_BASENAME, yml: false }

  // 1. 去路徑
  const segments = raw.split(PATH_SEPARATOR)
  let name = segments[segments.length - 1] ?? ''

  // 2. 剝一層已知副檔名
  let yml = false
  const ext = KNOWN_EXTENSION.exec(name)
  if (ext) {
    yml = ext[1]!.toLowerCase() === 'yml'
    name = name.slice(0, ext.index)
  }

  // 3. 去控制字元／bidi／方向標記／Windows 非法字元
  name = name.replace(STRIPPED_CHARS, '')

  // 4. Windows 保留名
  name = escapeReservedStem(name)

  // 5. 截斷
  name = truncateUnits(name)

  // 6. 去結尾點與空白
  name = name.replace(TRAILING_DOTS_AND_WHITESPACE, '')

  // 收尾防護：截斷切進主幹後重新露出的保留名（見檔頭）
  name = escapeReservedStem(name)

  // 7. 空值退預設
  if (name === '') name = DEFAULT_BASENAME

  return { base: name, yml }
}

/**
 * 第 8 步：下載檔名。副檔名只由下載格式決定；來源為 `.yml` 且下載 YAML
 * 時保留 `.yml`。`base` 應為 `sanitizeBasename` 的輸出。
 */
export function downloadFilename(base: string, format: 'yaml' | 'json', yml: boolean): string {
  if (format === 'json') return `${base}.json`
  return `${base}${yml ? '.yml' : '.yaml'}`
}

/**
 * 草稿信封 `name` 欄位值：`base`＋（`yml` ? `.yml` : `.yaml`）。讀回時
 * `sanitizeBasename(draftName(base, yml))` 還原為 `{ base, yml }`（見檔頭
 * 「草稿名」）。
 */
export function draftName(base: string, yml: boolean): string {
  return `${base}${yml ? '.yml' : '.yaml'}`
}
