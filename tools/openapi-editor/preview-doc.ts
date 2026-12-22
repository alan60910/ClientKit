/**
 * openapi-editor 預覽文件（`srcdoc`）組裝：純邏輯、不碰 DOM。
 *
 * 文件**靜態部分恰好兩個元素**（PLAN〈預覽文件〉）：
 * 1. `<meta http-equiv="Content-Security-Policy">`——`<head>` 第一個子元素
 *    （meta CSP 只對其後內容生效）；
 * 2. 一支 inline classic bootstrap（`preview-bootstrap.js` 以 `?raw` 原樣
 *    嵌入，CSP 以其位元組的 sha256 放行）。
 * `<base>`、vendor CSS／bundle、覆寫 CSS 一律由 bootstrap 自檢通過後動態注入。
 *
 * `<V>`（vendor 目錄絕對 URL）在**執行期**由 `vendorAssetUrl(location.href, …)`
 * 推得（站台可搬移、不寫死建置期路徑），組進 CSP 前必過字元集白名單——CSP 以
 * `;` 分隔指令、以空白分隔 source、`'` 包關鍵字、`,` 分隔多重 policy、`*`
 * 為萬用字元，任何一個混入都能改寫 policy（PLAN〈M3 交接〉6）。白名單之外
 * 另疊 `isValidVendorBase`（http(s) 絕對、正規形、無帳密／query／hash、以
 * `/vendor/swagger-ui/` 結尾）；不合格即回 `{ok:false}`，呼叫端進錯誤狀態，
 * 不組任何文件。
 *
 * hash 常數：`BOOTSTRAP_SHA256`＝bootstrap 檔案位元組的 sha256；
 * `OVERRIDE_CSS_SHA256`＝bootstrap 內 `OVERRIDE_CSS` 字串常數**解碼後 UTF-8**
 * 的 sha256（目前只有一個變體）。兩者由 `preview-doc.test.ts` 釘住
 * （fs 位元組＝`?raw` 值＝常數）；改 bootstrap 任何位元組都要同步更新。
 *
 * 前提（S1a）：父頁本身沒有 CSP；日後替工具頁加 CSP 須重驗。
 */
import BOOTSTRAP_SOURCE from './preview-bootstrap.js?raw'
import { vendorAssetUrl } from '../../src/lib/vendor-asset-url.js'
import { isValidVendorBase } from './bridge-protocol.js'

/** `preview-bootstrap.js` 位元組的 sha256（base64）。 */
export const BOOTSTRAP_SHA256 = 'iksRs3arxAF++49LMWsrbIe2x2M8x8+6D9qK01bJwpM='
/** bootstrap 內 `OVERRIDE_CSS` 解碼後 UTF-8 的 sha256（base64）。 */
export const OVERRIDE_CSS_SHA256 = 'Ll/CD1QxCP6ocYwZitOrewKJloUn7cKppuRC5HWPnwY='

/** vendor 目錄相對站台根的路徑（`public/vendor/swagger-ui/`）。 */
export const VENDOR_ASSET_DIR = 'vendor/swagger-ui/'
export const VENDOR_BUNDLE_FILE = 'swagger-ui-bundle.js'
export const VENDOR_CSS_FILE = 'swagger-ui.css'

/**
 * `<V>` 字元集白名單：URL 非保留字元＋`%`（百分比編碼）＋`:`（scheme／port）
 * ＋`/`。刻意排除 `;`／`'`／`"`／`,`／`*`／空白與控制字元，也順帶排除
 * `?`／`#`／`@`（query／fragment／帳密）。須與 bootstrap 的 `VENDOR_CHARSET`
 * 逐字一致（測試比對 `.source`）。
 */
export const VENDOR_BASE_CHARSET = /^[A-Za-z0-9._~%:\/-]+$/

/** `<V>` 可安全組進 CSP：白名單字元集＋`isValidVendorBase`。 */
export function isCspSafeVendorBase(v: unknown): v is string {
  return typeof v === 'string' && VENDOR_BASE_CHARSET.test(v) && isValidVendorBase(v)
}

/**
 * 最終 CSP（PLAN〈預覽文件〉r4 定案）。`vendorBase` 不合格即擲錯——呼叫端
 * 應走 `composePreviewDoc`／`previewDocForPage`（回傳結果、不擲錯）。
 */
export function buildCsp(vendorBase: string): string {
  if (!isCspSafeVendorBase(vendorBase)) {
    throw new Error('buildCsp: vendorBase 不合格（字元集或形狀）')
  }
  return [
    "default-src 'none'",
    `script-src ${vendorBase}${VENDOR_BUNDLE_FILE} 'sha256-${BOOTSTRAP_SHA256}'`,
    `style-src-elem ${vendorBase}${VENDOR_CSS_FILE} 'sha256-${OVERRIDE_CSS_SHA256}'`,
    "style-src-attr 'none'",
    'img-src data:',
    "font-src 'none'",
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "media-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export type PreviewDocResult =
  | {
      readonly ok: true
      /** 與 CSP 內 `<V>` 相同的值；握手時原樣放進 `init.vendorBase`。 */
      readonly vendorBase: string
      readonly csp: string
      /** 設給 `iframe.srcdoc`（屬性值以 DOM property 設定，不需再跳脫）。 */
      readonly srcdoc: string
    }
  | {
      readonly ok: false
      readonly reason: 'vendor-base-rejected'
      /** 推得的值（推導本身失敗時為 null）；僅供除錯，不得組進任何文件。 */
      readonly vendorBase: string | null
    }

/** 以既定的 `<V>` 組出 srcdoc；`<V>` 不合格回 `{ok:false}`。 */
export function composePreviewDoc(vendorBase: string): PreviewDocResult {
  if (!isCspSafeVendorBase(vendorBase)) {
    return { ok: false, reason: 'vendor-base-rejected', vendorBase }
  }
  const csp = buildCsp(vendorBase)
  const srcdoc =
    '<!doctype html><html><head>' +
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}">` +
    `<script>${BOOTSTRAP_SOURCE}</script>` +
    '</head><body></body></html>'
  return { ok: true, vendorBase, csp, srcdoc }
}

/** 主頁入口：`pageHref` 通常為 `location.href`。 */
export function previewDocForPage(pageHref: string): PreviewDocResult {
  let vendorBase: string
  try {
    vendorBase = vendorAssetUrl(pageHref, VENDOR_ASSET_DIR)
  } catch {
    return { ok: false, reason: 'vendor-base-rejected', vendorBase: null }
  }
  return composePreviewDoc(vendorBase)
}
