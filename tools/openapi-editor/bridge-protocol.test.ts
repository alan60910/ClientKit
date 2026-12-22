// @vitest-environment node
/**
 * T1.5（(internal design doc)〈Bridge 協定〉）：bridge 訊息型別、
 * builder 與 iframe → 主頁訊息的嚴格形狀驗證、外部連結驗證。
 *
 * iframe 端一切訊息視為不可信（規格內容可能已攻陷 iframe）：任何形狀不符
 * 一律回 null；合法時回傳「只含已知欄位的新物件」，絕不回傳輸入本身。
 */
import { describe, expect, it } from 'vitest'
import {
  DIRECTIVE_MAX,
  MESSAGE_MAX,
  NONCE_MAX,
  NONCE_MIN,
  NO_RENDER_SEQ,
  OPERATION_COUNT_MAX,
  BLOCKED_MAX,
  URL_MAX,
  isValidNonce,
  isValidVendorBase,
  makeInit,
  makeRender,
  makeTheme,
  parseChildMessage,
  validateExternalUrl,
} from './bridge-protocol.js'

const NONCE = 'abcdefghijklmnop_-0123456789ABCD'
const VENDOR = 'https://alan60910.github.io/ClientKit/vendor/swagger-ui/'

const rendered = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'rendered',
  seq: 1,
  operationCount: 3,
  hasErrors: false,
  blocked: 0,
  ...over,
})

describe('常數', () => {
  it('上限值釘死', () => {
    expect(MESSAGE_MAX).toBe(500)
    expect(OPERATION_COUNT_MAX).toBe(100000)
    expect(BLOCKED_MAX).toBe(100000)
    expect(URL_MAX).toBe(8192)
    expect(DIRECTIVE_MAX).toBe(100)
    expect(NONCE_MIN).toBe(16)
    expect(NONCE_MAX).toBe(128)
    expect(NO_RENDER_SEQ).toBe(0)
  })
})

describe('isValidNonce', () => {
  it.each([
    ['16 字元下限', 'a'.repeat(16)],
    ['128 字元上限', 'Z'.repeat(128)],
    ['base64url 字元集', NONCE],
  ])('接受：%s', (_l, n) => {
    expect(isValidNonce(n)).toBe(true)
  })
  it.each([
    ['15 字元', 'a'.repeat(15)],
    ['129 字元', 'a'.repeat(129)],
    ['空字串', ''],
    ['含 +', 'a'.repeat(15) + '+'],
    ['含 /', 'a'.repeat(15) + '/'],
    ['含 =', 'a'.repeat(15) + '='],
    ['含空白', 'a'.repeat(15) + ' '],
    ['結尾換行', 'a'.repeat(16) + '\n'],
    ['非 ASCII', 'a'.repeat(15) + '\u00e9'],
    ['數字', 1234567890123456],
    ['null', null],
    ['undefined', undefined],
  ])('拒絕：%s', (_l, n) => {
    expect(isValidNonce(n)).toBe(false)
  })
})

describe('isValidVendorBase', () => {
  it.each([
    ['GitHub Pages https', VENDOR],
    ['localhost 子路徑 http', 'http://localhost:5173/sub/vendor/swagger-ui/'],
    ['根路徑', 'http://127.0.0.1:4173/vendor/swagger-ui/'],
  ])('接受：%s', (_l, s) => {
    expect(isValidVendorBase(s)).toBe(true)
  })
  it.each([
    ['相對路徑', '/vendor/swagger-ui/'],
    ['協定相對', '//h/vendor/swagger-ui/'],
    ['ftp:', 'ftp://h/vendor/swagger-ui/'],
    ['file:', 'file:///C:/vendor/swagger-ui/'],
    ['javascript:', 'javascript:/vendor/swagger-ui/'],
    ['data:', 'data:text/plain,/vendor/swagger-ui/'],
    ['缺尾斜線', 'https://h/vendor/swagger-ui'],
    ['缺 vendor 段', 'https://h/swagger-ui/'],
    ['多一段', 'https://h/vendor/swagger-ui/x/'],
    ['指向檔案', 'https://h/vendor/swagger-ui/swagger-ui-bundle.js'],
    ['段名不完整', 'https://h/myvendor/swagger-ui/'],
    ['帶 query', 'https://h/vendor/swagger-ui/?a=1'],
    ['空 query', 'https://h/vendor/swagger-ui/?'],
    ['帶 hash', 'https://h/vendor/swagger-ui/#x'],
    ['空 hash', 'https://h/vendor/swagger-ui/#'],
    ['query 偽裝路徑', 'https://h/evil?/vendor/swagger-ui/'],
    ['hash 偽裝路徑', 'https://h/#/vendor/swagger-ui/'],
    ['帶帳密', 'https://u:p@h/vendor/swagger-ui/'],
    ['只帶帳號', 'https://u@h/vendor/swagger-ui/'],
    ['非正規形：大寫 scheme', 'HTTPS://h/vendor/swagger-ui/'],
    ['非正規形：前導空白', ' https://h/vendor/swagger-ui/'],
    ['非正規形：dot-segment', 'https://h/a/../vendor/swagger-ui/'],
    ['非正規形：反斜線', 'https:\\\\h\\vendor\\swagger-ui\\'],
    ['非正規形：tab', 'https://h/ven\tdor/swagger-ui/'],
    ['空字串', ''],
    ['非字串', 42],
    ['null', null],
  ])('拒絕：%s', (_l, s) => {
    expect(isValidVendorBase(s)).toBe(false)
  })
  it('過長拒絕', () => {
    expect(isValidVendorBase(`https://h/${'a/'.repeat(URL_MAX)}vendor/swagger-ui/`)).toBe(false)
  })
})

describe('builder：makeInit', () => {
  it('組出 init 且只含四欄', () => {
    expect(makeInit(NONCE, VENDOR, 'dark')).toEqual({
      type: 'init',
      nonce: NONCE,
      vendorBase: VENDOR,
      theme: 'dark',
    })
    expect(Object.keys(makeInit(NONCE, VENDOR, 'light')).sort()).toEqual(
      ['nonce', 'theme', 'type', 'vendorBase'],
    )
  })
  it('nonce 不合法擲錯', () => {
    expect(() => makeInit('short', VENDOR, 'light')).toThrow()
  })
  it('vendorBase 不合法擲錯', () => {
    expect(() => makeInit(NONCE, 'https://h/vendor/swagger-ui', 'light')).toThrow()
  })
  it('theme 不合法擲錯', () => {
    expect(() => makeInit(NONCE, VENDOR, 'auto' as never)).toThrow()
  })
})

describe('builder：makeRender', () => {
  it('specJson 為字串（R11）', () => {
    expect(makeRender(7, '{"openapi":"3.1.0"}')).toEqual({
      type: 'render',
      seq: 7,
      specJson: '{"openapi":"3.1.0"}',
    })
  })
  it.each([
    ['物件', { openapi: '3.1.0' }],
    ['null', null],
    ['數字', 1],
  ])('specJson 非字串擲錯：%s', (_l, spec) => {
    expect(() => makeRender(1, spec as never)).toThrow()
  })
  it.each([
    ['0', 0],
    ['-1', -1],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['2**53', 2 ** 53],
    ['字串', '1'],
  ])('seq 不合法擲錯：%s', (_l, seq) => {
    expect(() => makeRender(seq as never, '{}')).toThrow()
  })
  it('seq 上限 MAX_SAFE_INTEGER 可接受', () => {
    expect(makeRender(Number.MAX_SAFE_INTEGER, '{}').seq).toBe(Number.MAX_SAFE_INTEGER)
  })
})

describe('builder：makeTheme', () => {
  it.each(['light', 'dark'] as const)('%s', (mode) => {
    expect(makeTheme(mode)).toEqual({ type: 'theme', mode })
  })
  it('其他值擲錯', () => {
    expect(() => makeTheme('system' as never)).toThrow()
  })
})

describe('parseChildMessage：ready', () => {
  it('接受並回傳新物件', () => {
    const input = { type: 'ready', nonce: NONCE }
    const out = parseChildMessage(input)
    expect(out).toEqual({ type: 'ready', nonce: NONCE })
    expect(out).not.toBe(input)
  })
  it.each([
    ['缺 nonce', { type: 'ready' }],
    ['nonce 過短', { type: 'ready', nonce: 'abc' }],
    ['nonce 非字串', { type: 'ready', nonce: 12 }],
    ['nonce 含非法字元', { type: 'ready', nonce: `${NONCE}<` }],
  ])('拒絕：%s', (_l, m) => {
    expect(parseChildMessage(m)).toBeNull()
  })
})

describe('parseChildMessage：rendered', () => {
  it('接受', () => {
    expect(parseChildMessage(rendered({ hasErrors: true, blocked: 2 }))).toEqual({
      type: 'rendered',
      seq: 1,
      operationCount: 3,
      hasErrors: true,
      blocked: 2,
    })
  })
  it.each([
    ['0', 0],
    ['100000', 100000],
  ])('operationCount 邊界接受：%s', (_l, n) => {
    expect(parseChildMessage(rendered({ operationCount: n }))).not.toBeNull()
  })
  it.each([
    ['-1', -1],
    ['100001', 100001],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ["'3'", '3'],
    ['null', null],
    ['缺', undefined],
  ])('operationCount 拒絕：%s', (_l, n) => {
    const m = rendered({ operationCount: n })
    if (n === undefined) delete m.operationCount
    expect(parseChildMessage(m)).toBeNull()
  })
  it.each([
    ['0', 0],
    ['100000', 100000],
  ])('blocked 邊界接受：%s', (_l, n) => {
    expect(parseChildMessage(rendered({ blocked: n }))).not.toBeNull()
  })
  it.each([
    ['-1', -1],
    ['100001', 100001],
    ['0.5', 0.5],
    ['字串', '0'],
    ['缺', undefined],
  ])('blocked 拒絕：%s', (_l, n) => {
    const m = rendered({ blocked: n })
    if (n === undefined) delete m.blocked
    expect(parseChildMessage(m)).toBeNull()
  })
  it.each([
    ['字串 true', 'true'],
    ['數字 1', 1],
    ['null', null],
    ['Boolean 物件', new Boolean(false)],
  ])('hasErrors 非 boolean 拒絕：%s', (_l, v) => {
    expect(parseChildMessage(rendered({ hasErrors: v }))).toBeNull()
  })
  it.each([
    ['0', 0],
    ['-1', -1],
    ['2**53', 2 ** 53],
    ['1.5', 1.5],
    ['NaN', Number.NaN],
    ["'1'", '1'],
    ['BigInt', 1n],
  ])('seq 拒絕：%s', (_l, seq) => {
    expect(parseChildMessage(rendered({ seq }))).toBeNull()
  })
  it('seq 接受 MAX_SAFE_INTEGER', () => {
    expect(parseChildMessage(rendered({ seq: Number.MAX_SAFE_INTEGER }))).not.toBeNull()
  })
  it('多餘欄位被忽略、不出現在結果', () => {
    const out = parseChildMessage(rendered({ extra: '<img>', html: 'x' }))
    expect(out).toEqual({
      type: 'rendered',
      seq: 1,
      operationCount: 3,
      hasErrors: false,
      blocked: 0,
    })
  })
})

describe('parseChildMessage：error', () => {
  it('接受', () => {
    expect(parseChildMessage({ type: 'error', seq: 4, message: 'boom' })).toEqual({
      type: 'error',
      seq: 4,
      message: 'boom',
    })
  })
  it('seq = NO_RENDER_SEQ（0）可接受：握手期 vendor 載入失敗', () => {
    expect(parseChildMessage({ type: 'error', seq: NO_RENDER_SEQ, message: 'vendor' })).toEqual({
      type: 'error',
      seq: 0,
      message: 'vendor',
    })
  })
  it.each([
    ['-1', -1],
    ['2**53', 2 ** 53],
    ['1.5', 1.5],
    ['null', null],
    ["'2'", '2'],
  ])('seq 拒絕：%s', (_l, seq) => {
    expect(parseChildMessage({ type: 'error', seq, message: 'x' })).toBeNull()
  })
  it('message 499／500 原樣保留', () => {
    for (const n of [499, 500]) {
      const s = 'm'.repeat(n)
      const out = parseChildMessage({ type: 'error', seq: 1, message: s })
      expect(out).toEqual({ type: 'error', seq: 1, message: s })
    }
  })
  it('message 501 截斷至 500（不拒絕）', () => {
    const out = parseChildMessage({ type: 'error', seq: 1, message: 'm'.repeat(501) })
    expect(out).toEqual({ type: 'error', seq: 1, message: 'm'.repeat(500) })
  })
  it('超長 message 截斷至 500', () => {
    const out = parseChildMessage({ type: 'error', seq: 1, message: 'x'.repeat(1_000_000) })
    expect(out && out.type === 'error' ? out.message.length : -1).toBe(500)
  })
  it('截斷不拆 surrogate pair：落在 pair 中間時捨棄高位', () => {
    const msg = `${'a'.repeat(499)}\u{1F600}tail`
    const out = parseChildMessage({ type: 'error', seq: 1, message: msg })
    expect(out).toEqual({ type: 'error', seq: 1, message: 'a'.repeat(499) })
  })
  it('空字串 message 可接受', () => {
    expect(parseChildMessage({ type: 'error', seq: 1, message: '' })).not.toBeNull()
  })
  it('換行、控制字元、行分隔與 bidi 控制字元換成空白：訊息只能佔狀態列一行，不能偽造成別的狀態', () => {
    const ch = String.fromCharCode
    const seps = ['\n', '\r\n', '\t', ch(0), ch(0x1b), ch(0x85), ch(0x2028), ch(0x2029), ch(0x202e), ch(0x2066), ch(0x200f), ch(0x61c)]
    for (const sep of seps) {
      const out = parseChildMessage({ type: 'error', seq: 1, message: `boom${sep}${sep}草稿未儲存` })
      expect(out, JSON.stringify(sep)).toEqual({ type: 'error', seq: 1, message: 'boom 草稿未儲存' })
    }
  })
  it('一般文字（中文、emoji、多個空白）不受影響', () => {
    const message = "Cannot read  'x' 於 \u{1F600} 第 3 行"
    expect(parseChildMessage({ type: 'error', seq: 1, message })).toEqual({ type: 'error', seq: 1, message })
  })
  it.each([
    ['數字', 5],
    ['物件', { toString: () => 'x' }],
    ['null', null],
    ['缺', undefined],
  ])('message 非字串拒絕：%s', (_l, message) => {
    const m: Record<string, unknown> = { type: 'error', seq: 1, message }
    if (message === undefined) delete m.message
    expect(parseChildMessage(m)).toBeNull()
  })
})

describe('parseChildMessage：open-link', () => {
  it('原文 url 照轉（驗證另由 validateExternalUrl）', () => {
    expect(parseChildMessage({ type: 'open-link', url: 'javascript:alert(1)' })).toEqual({
      type: 'open-link',
      url: 'javascript:alert(1)',
    })
    expect(parseChildMessage({ type: 'open-link', url: '' })).toEqual({ type: 'open-link', url: '' })
  })
  it('長度 8192 接受、8193 拒絕（不截斷：截斷後的網址語意會變）', () => {
    expect(parseChildMessage({ type: 'open-link', url: 'a'.repeat(URL_MAX) })).not.toBeNull()
    expect(parseChildMessage({ type: 'open-link', url: 'a'.repeat(URL_MAX + 1) })).toBeNull()
  })
  it.each([
    ['數字', 1],
    ['URL 物件', new URL('https://x/')],
    ['缺', undefined],
  ])('url 非字串拒絕：%s', (_l, url) => {
    const m: Record<string, unknown> = { type: 'open-link', url }
    if (url === undefined) delete m.url
    expect(parseChildMessage(m)).toBeNull()
  })
})

describe('parseChildMessage：csp-violation', () => {
  it('接受', () => {
    expect(parseChildMessage({ type: 'csp-violation', directive: 'img-src' })).toEqual({
      type: 'csp-violation',
      directive: 'img-src',
    })
  })
  it('超過 DIRECTIVE_MAX 截斷', () => {
    const out = parseChildMessage({ type: 'csp-violation', directive: 'd'.repeat(DIRECTIVE_MAX + 50) })
    expect(out).toEqual({ type: 'csp-violation', directive: 'd'.repeat(DIRECTIVE_MAX) })
  })
  it('非字串拒絕', () => {
    expect(parseChildMessage({ type: 'csp-violation', directive: 3 })).toBeNull()
    expect(parseChildMessage({ type: 'csp-violation' })).toBeNull()
  })
})

describe('parseChildMessage：type 白名單與整體形狀', () => {
  it.each([
    ['未知 type', { type: 'pwned' }],
    ['主頁專用 init', { type: 'init', nonce: NONCE, vendorBase: VENDOR, theme: 'light' }],
    ['主頁專用 render', { type: 'render', seq: 1, specJson: '{}' }],
    ['主頁專用 theme', { type: 'theme', mode: 'dark' }],
    ['constructor', { type: 'constructor' }],
    ['toString', { type: 'toString' }],
    ['hasOwnProperty', { type: 'hasOwnProperty' }],
    ['__proto__ 字串', { type: '__proto__' }],
    ['大寫 READY', { type: 'READY', nonce: NONCE }],
    ['type 非字串', { type: 1 }],
    ['type String 物件', { type: new String('ready'), nonce: NONCE }],
    ['缺 type', { nonce: NONCE }],
  ])('拒絕：%s', (_l, m) => {
    expect(parseChildMessage(m)).toBeNull()
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['字串', 'ready'],
    ['JSON 字串', '{"type":"ready"}'],
    ['數字', 1],
    ['boolean', true],
    ['symbol', Symbol('x')],
    ['bigint', 1n],
    ['函式', () => ({ type: 'ready', nonce: NONCE })],
    ['陣列', ['ready', NONCE]],
    ['帶 type 屬性的陣列', Object.assign([], { type: 'ready', nonce: NONCE })],
    ['Date', new Date()],
    ['Map', new Map([['type', 'ready']])],
  ])('非一般物件拒絕：%s', (_l, m) => {
    expect(parseChildMessage(m)).toBeNull()
  })

  it('欄位只能來自自有屬性（原型鏈上的不算）', () => {
    const viaProto = Object.create({ type: 'ready', nonce: NONCE }) as unknown
    expect(parseChildMessage(viaProto)).toBeNull()
    const partial = Object.create({ nonce: NONCE }) as Record<string, unknown>
    partial.type = 'ready'
    expect(parseChildMessage(partial)).toBeNull()
  })

  it('JSON 的 __proto__ 自有鍵不會讓欄位生效', () => {
    const m = JSON.parse(`{"type":"ready","__proto__":{"nonce":"${NONCE}"}}`) as unknown
    expect(parseChildMessage(m)).toBeNull()
  })

  it('__proto__ 自有鍵在合法訊息中被忽略，結果不帶污染', () => {
    const m = JSON.parse(
      `{"type":"ready","nonce":"${NONCE}","__proto__":{"polluted":true}}`,
    ) as unknown
    const out = parseChildMessage(m) as Record<string, unknown> | null
    expect(out).toEqual({ type: 'ready', nonce: NONCE })
    expect(out && Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(out?.polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('null 原型物件可接受（結構化複製／跨 realm 之外的合法形狀）', () => {
    const m = Object.assign(Object.create(null) as Record<string, unknown>, {
      type: 'ready',
      nonce: NONCE,
    })
    expect(parseChildMessage(m)).toEqual({ type: 'ready', nonce: NONCE })
  })

  it('類別實例拒絕', () => {
    class Fake {
      type = 'ready'
      nonce = NONCE
    }
    expect(parseChildMessage(new Fake())).toBeNull()
  })

  it('getter 欄位拒絕且不呼叫 getter', () => {
    let called = 0
    const m = { type: 'ready' } as Record<string, unknown>
    Object.defineProperty(m, 'nonce', {
      enumerable: true,
      get() {
        called++
        return NONCE
      },
    })
    expect(parseChildMessage(m)).toBeNull()
    expect(called).toBe(0)
  })

  it('會擲錯的 getter 不外洩例外', () => {
    const m = {} as Record<string, unknown>
    Object.defineProperty(m, 'type', {
      enumerable: true,
      get() {
        throw new Error('boom')
      },
    })
    expect(() => parseChildMessage(m)).not.toThrow()
    expect(parseChildMessage(m)).toBeNull()
  })

  it('會擲錯的 Proxy 不外洩例外', () => {
    const p = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('trap')
        },
        getPrototypeOf() {
          throw new Error('trap')
        },
        get() {
          throw new Error('trap')
        },
      },
    )
    expect(() => parseChildMessage(p)).not.toThrow()
    expect(parseChildMessage(p)).toBeNull()
  })

  it('回傳物件與輸入脫鉤（事後改輸入不影響結果）', () => {
    const input = { type: 'error', seq: 2, message: 'a' }
    const out = parseChildMessage(input)
    input.message = 'changed'
    expect(out).toEqual({ type: 'error', seq: 2, message: 'a' })
  })
})

describe('validateExternalUrl', () => {
  it.each([
    ['https', 'https://x', 'https://x/'],
    ['http 帶路徑', 'http://example.com/a?b=1#c', 'http://example.com/a?b=1#c'],
    ['mailto', 'mailto:a@b', 'mailto:a@b'],
    ['大寫 HTTPS（scheme 正規化）', 'HTTPS://X.COM/', 'https://x.com/'],
    ['前導空白被 URL 剝除後仍為 https', ' https://x/', 'https://x/'],
  ])('接受並回傳 href：%s', (_l, raw, href) => {
    expect(validateExternalUrl(raw)).toBe(href)
  })

  it.each([
    ['javascript:', 'javascript:alert(1)'],
    ['JAVASCRIPT:', 'JAVASCRIPT:alert(1)'],
    ['混合大小寫', 'JaVaScRiPt:alert(1)'],
    ['前導空白', ' javascript:alert(1)'],
    ['前導控制字元', '\u0001\u0010javascript:alert(1)'],
    ['前導 NUL', '\u0000javascript:alert(1)'],
    ['中間 tab', 'java\tscript:alert(1)'],
    ['中間換行', 'java\nscript:alert(1)'],
    ['data:', 'data:text/html,<script>alert(1)</script>'],
    ['blob:', 'blob:https://x/uuid'],
    ['file:', 'file:///C:/Windows/win.ini'],
    ['vbscript:', 'vbscript:msgbox(1)'],
    ['about:', 'about:blank'],
    ['ftp:', 'ftp://x/'],
    ['ws:', 'wss://x/'],
    ['bogus scheme：host:port', 'localhost:3000'],
    ['bogus scheme：domain:port', 'example.com:8080'],
  ])('scheme 不在白名單：%s', (_l, raw) => {
    expect(validateExternalUrl(raw)).toBeNull()
  })

  it.each([
    ['Swagger 錨點', '#/tag'],
    ['片段', '#section'],
    ['根相對', '/relative'],
    ['協定相對', '//proto-relative.example/x'],
    ['相對檔名', 'foo.html'],
    ['無 scheme 網域', 'www.x.com'],
    ['空字串', ''],
    ['只有空白', '   '],
  ])('無 base 解析失敗即忽略：%s', (_l, raw) => {
    expect(validateExternalUrl(raw)).toBeNull()
  })

  it.each([
    ['帳號＋密碼', 'https://user:pass@example.com/'],
    ['只帶帳號', 'https://user@example.com/'],
    ['空密碼', 'https://user:@example.com/'],
    ['只帶密碼', 'https://:pass@example.com/'],
    ['偽裝主機', 'https://trusted.example@evil.example/path'],
    ['http 帶帳密', 'http://u:p@example.com/a?b=1'],
    ['百分比編碼帳號', 'https://%75ser@example.com/'],
    ['大寫 scheme 帶帳密', 'HTTPS://U:P@EXAMPLE.COM/'],
  ])('T3.6：帶帳密一律拒絕：%s', (_l, raw) => {
    expect(validateExternalUrl(raw)).toBeNull()
  })

  it.each([
    ['mailto 的 @ 不是 userinfo', 'mailto:user@example.com', 'mailto:user@example.com'],
    ['mailto 帶 query', 'mailto:a@b?subject=x', 'mailto:a@b?subject=x'],
    ['空 userinfo（解析後帳密皆空、href 不含 @）', 'http://@example.com/', 'http://example.com/'],
    ['@ 只出現在路徑', 'https://example.com/a@b', 'https://example.com/a@b'],
    ['@ 只出現在 query', 'https://example.com/?u=a@b', 'https://example.com/?u=a@b'],
  ])('T3.6：沒有帳密的 @ 照常接受：%s', (_l, raw, href) => {
    expect(validateExternalUrl(raw)).toBe(href)
  })

  it('長度上限：8193 拒絕', () => {
    const raw = `https://x/${'a'.repeat(URL_MAX)}`
    expect(raw.length).toBeGreaterThan(URL_MAX)
    expect(validateExternalUrl(raw)).toBeNull()
  })

  it('長度 8192 內接受', () => {
    const raw = `https://x/${'a'.repeat(URL_MAX - 'https://x/'.length)}`
    expect(raw.length).toBe(URL_MAX)
    expect(validateExternalUrl(raw)).toBe(raw)
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['數字', 1],
    ['URL 物件', new URL('https://x/')],
    ['帶 toString 的物件', { toString: () => 'https://x/' }],
  ])('非字串拒絕：%s', (_l, raw) => {
    expect(validateExternalUrl(raw)).toBeNull()
  })
})
