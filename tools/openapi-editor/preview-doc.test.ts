/**
 * `preview-doc.ts`（T3.4）：CSP 指令表、hash 常數三方一致、srcdoc 結構、
 * `<V>` 推導與字元集白名單反例。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import BOOT from './preview-bootstrap.js?raw'
import {
  BOOTSTRAP_SHA256,
  OVERRIDE_CSS_SHA256,
  VENDOR_ASSET_DIR,
  buildCsp,
  composePreviewDoc,
  isCspSafeVendorBase,
  previewDocForPage,
} from './preview-doc.js'

const BOOT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'preview-bootstrap.js')
const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('base64')
const V = 'https://alan60910.github.io/ClientKit/vendor/swagger-ui/'

/** 解析 CSP 字串為「指令 → source 清單」。 */
function parseCsp(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const part of csp.split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    const [name, ...sources] = tokens
    expect(map.has(name!), `重複指令 ${name}`).toBe(false)
    map.set(name!, sources)
  }
  return map
}

/** bootstrap 內所有覆寫 CSS 變體（`var OVERRIDE_CSS… = "…";`），JSON 解碼。 */
function overrideCssVariants(text: string): string[] {
  return [...text.matchAll(/var OVERRIDE_CSS\w* = ("(?:[^"\\]|\\.)*");/g)].map((m) => JSON.parse(m[1]!) as string)
}

describe('hash 常數', () => {
  const bytes = readFileSync(BOOT_PATH)

  it('bootstrap：fs 位元組 sha256 ＝ ?raw 值 sha256 ＝ BOOTSTRAP_SHA256', () => {
    expect(BOOT).toBe(bytes.toString('utf8'))
    expect(sha256(bytes)).toBe(BOOTSTRAP_SHA256)
    expect(sha256(Buffer.from(BOOT, 'utf8'))).toBe(BOOTSTRAP_SHA256)
  })

  it('覆寫 CSS：每個變體解碼後 UTF-8 的 sha256 都列在 CSP（目前恰一個變體）', () => {
    const variants = overrideCssVariants(BOOT)
    expect(variants).toHaveLength(1)
    const styleSources = parseCsp(buildCsp(V)).get('style-src-elem')!
    for (const css of variants) {
      expect(sha256(Buffer.from(css, 'utf8'))).toBe(OVERRIDE_CSS_SHA256)
      expect(styleSources).toContain(`'sha256-${sha256(Buffer.from(css, 'utf8'))}'`)
    }
  })
})

describe('CSP 指令表（PLAN〈預覽文件〉最終 CSP）', () => {
  const csp = parseCsp(buildCsp(V))

  it('恰為定案的 13 條指令與 source', () => {
    expect(Object.fromEntries(csp)).toEqual({
      'default-src': ["'none'"],
      'script-src': [`${V}swagger-ui-bundle.js`, `'sha256-${BOOTSTRAP_SHA256}'`],
      'style-src-elem': [`${V}swagger-ui.css`, `'sha256-${OVERRIDE_CSS_SHA256}'`],
      'style-src-attr': ["'none'"],
      'img-src': ['data:'],
      'font-src': ["'none'"],
      'connect-src': ["'none'"],
      'frame-src': ["'none'"],
      'worker-src': ["'none'"],
      'object-src': ["'none'"],
      'media-src': ["'none'"],
      'base-uri': ["'none'"],
      'form-action': ["'none'"],
    })
  })

  it("default-src 'none'；connect／base-uri／form-action／object-src 為 'none'", () => {
    for (const d of ['default-src', 'connect-src', 'base-uri', 'form-action', 'object-src']) {
      expect(csp.get(d), d).toEqual(["'none'"])
    }
  })

  it('script-src 沒有任何 unsafe-*、nonce、萬用字元或 self；全文無 unsafe-', () => {
    const script = csp.get('script-src')!
    for (const s of script) {
      expect(s).not.toMatch(/unsafe-|nonce-|strict-dynamic|^\*|'self'/)
    }
    expect(buildCsp(V)).not.toContain('unsafe-')
    expect(buildCsp(V)).not.toMatch(/(^|\s)\*/)
  })
})

describe('srcdoc 結構', () => {
  const doc = previewDocForPage('https://alan60910.github.io/ClientKit/tools/openapi-editor/')

  it('previewDocForPage 由頁面 URL 上溯兩層推得 <V>', () => {
    expect(doc).toMatchObject({ ok: true, vendorBase: V })
  })

  it('CSP meta 為 head 第一個子元素，其後恰一支 inline bootstrap，無其他靜態元素', () => {
    if (!doc.ok) throw new Error('unexpected')
    expect(doc.srcdoc).toBe(
      '<!doctype html><html><head>' +
        `<meta http-equiv="Content-Security-Policy" content="${doc.csp.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">` +
        `<script>${BOOT}</script>` +
        '</head><body></body></html>',
    )
    expect(doc.csp).toBe(buildCsp(V))
    // 靜態標記（扣掉 bootstrap 原文——其註解提到 <base>）只有 meta 與 script
    const markup = doc.srcdoc.replace(BOOT, '')
    const openTags = markup.match(/<[a-z!][^>]*>/gi)
    expect(openTags).toEqual([
      '<!doctype html>',
      '<html>',
      '<head>',
      expect.stringMatching(/^<meta http-equiv="Content-Security-Policy" content="/),
      '<script>',
      '<body>',
    ])
  })

  it.each([
    ['尾斜線目錄', 'http://127.0.0.1:5173/tools/openapi-editor/', 'http://127.0.0.1:5173/vendor/swagger-ui/'],
    ['無尾斜線目錄', 'http://127.0.0.1:5173/tools/openapi-editor', 'http://127.0.0.1:5173/vendor/swagger-ui/'],
    ['index.html＋query＋hash', 'http://127.0.0.1:4173/tools/openapi-editor/index.html?x=1#y', 'http://127.0.0.1:4173/vendor/swagger-ui/'],
    ['子路徑', 'https://alan60910.github.io/ClientKit/tools/openapi-editor/', V],
    ['百分比編碼的子路徑', 'https://h.test/%E5%B7%A5%E5%85%B7/tools/openapi-editor/', 'https://h.test/%E5%B7%A5%E5%85%B7/vendor/swagger-ui/'],
  ])('%s', (_name, page, expected) => {
    expect(previewDocForPage(page)).toMatchObject({ ok: true, vendorBase: expected })
  })
})

describe('<V> 字元集白名單（防 CSP 指令注入，PLAN〈M3 交接〉6）', () => {
  // `;`／`'`／`,`／`*` 在 URL path 不會被百分比編碼，能經由頁面 URL 混進 <V>
  it.each([
    ['分號', 'https://h.test/a;b/tools/openapi-editor/', 'https://h.test/a;b/vendor/swagger-ui/'],
    ['單引號', "https://h.test/a'b/tools/openapi-editor/", "https://h.test/a'b/vendor/swagger-ui/"],
    ['逗號', 'https://h.test/a,b/tools/openapi-editor/', 'https://h.test/a,b/vendor/swagger-ui/'],
    ['星號', 'https://h.test/a*b/tools/openapi-editor/', 'https://h.test/a*b/vendor/swagger-ui/'],
    ['CSP 注入嘗試', "https://h.test/x;script-src-elem*;'/tools/openapi-editor/", null],
  ])('頁面路徑含%s → 拒絕組字', (_name, page, derived) => {
    const r = previewDocForPage(page)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.reason).toBe('vendor-base-rejected')
    if (derived !== null) expect(r.vendorBase).toBe(derived)
  })

  // 空白經 URL 解析會被編成 %20，所以直接餵給組字函式
  it.each([
    ['空白', 'https://h.test/a b/vendor/swagger-ui/'],
    ['tab', 'https://h.test/a\tb/vendor/swagger-ui/'],
    ['換行', 'https://h.test/a\nb/vendor/swagger-ui/'],
    ['前導空白', ' https://h.test/vendor/swagger-ui/'],
    ['分號', 'https://h.test/a;b/vendor/swagger-ui/'],
    ['單引號', "https://h.test/a'b/vendor/swagger-ui/"],
    ['雙引號', 'https://h.test/a"b/vendor/swagger-ui/'],
    ['逗號', 'https://h.test/a,b/vendor/swagger-ui/'],
    ['星號', 'https://h.test/a*b/vendor/swagger-ui/'],
    ['星號 host', 'https://*.h.test/vendor/swagger-ui/'],
    ['帳密', 'https://u:p@h.test/vendor/swagger-ui/'],
    ['query', 'https://h.test/vendor/swagger-ui/?a'],
    ['hash', 'https://h.test/vendor/swagger-ui/#a'],
    ['非 http(s)', 'data:text/html,vendor/swagger-ui/'],
    ['尾段不符', 'https://h.test/vendor/swagger-ui'],
    ['相對路徑', '/vendor/swagger-ui/'],
    ['空字串', ''],
  ])('<V> 含%s → composePreviewDoc 回 {ok:false}、buildCsp 擲錯', (_name, vb) => {
    expect(isCspSafeVendorBase(vb)).toBe(false)
    expect(composePreviewDoc(vb)).toEqual({ ok: false, reason: 'vendor-base-rejected', vendorBase: vb })
    expect(() => buildCsp(vb)).toThrow()
  })

  it('推導本身失敗（非 URL）→ {ok:false, vendorBase:null}', () => {
    expect(previewDocForPage('not a url')).toEqual({ ok: false, reason: 'vendor-base-rejected', vendorBase: null })
  })

  it('合格的 <V>（含 port、百分比編碼、~._-）可組字', () => {
    for (const vb of [
      'http://127.0.0.1:5173/vendor/swagger-ui/',
      'https://h.test/a~b.c_d-e/%E5%B7%A5/vendor/swagger-ui/',
    ]) {
      expect(isCspSafeVendorBase(vb)).toBe(true)
      expect(composePreviewDoc(vb).ok).toBe(true)
    }
  })

  it(`VENDOR_ASSET_DIR 為 ${VENDOR_ASSET_DIR}`, () => {
    expect(VENDOR_ASSET_DIR).toBe('vendor/swagger-ui/')
  })
})
