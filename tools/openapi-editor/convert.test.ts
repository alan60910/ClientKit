// @vitest-environment node
/**
 * T1.3（(internal design doc) r4〈下載矩陣〉、R4、R5；TASKS.md T1.3）：下載轉換。
 * - 四個 ok 格：YAML→YAML／JSON→JSON 為原文（LF、無 BOM）；YAML→JSON、JSON→YAML 為轉換。
 * - 轉換的往返不變式：`analyze(轉換結果).specJson === analyze(原文).specJson`（預覽一致）。
 * - JSON→YAML 的引號策略另以 `yaml` 的 YAML 1.1 schema 與 1.2 core schema 重讀，確認
 *   每個字串仍是同一個字串（往返不變式本身擋不住 `yes` 這類只有 YAML 1.1 讀者會誤讀的值）。
 * - 大整數保留原文位數（R5）；停用格回 `{ ok: false, reason }`。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse as yamlParse } from 'yaml'
import { CONVERT_OUTPUT_TOO_LARGE, CONVERT_YAML_OUTPUT_TOO_LARGE, convert } from './convert.js'
import { analyze, analyzeAndConvert, capPreview } from './pipeline.js'
import { CONVERT_MAX_OUTPUT_UNITS, type ConvertResult, type ConvertTarget, type ParseOutcome } from './types.js'

type Ok = Extract<ConvertResult, { ok: true }>

function conv(text: string, target: ConvertTarget): Ok {
  const r = convert(text, analyze(text), target)
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`)
  return r
}

function spec(o: ParseOutcome): string {
  if (!('specJson' in o)) throw new Error(`not renderable: ${o.kind} ${JSON.stringify('diagnostics' in o ? o.diagnostics : o)}`)
  return o.specJson
}

function expectCleanText(t: string): void {
  expect(t.includes('\r')).toBe(false)
  expect(t.charCodeAt(0)).not.toBe(0xfeff)
  expect(t.endsWith('\n')).toBe(true)
}

const BIG = '9223372036854775807'

describe('同格式：原文（LF、無 BOM）', () => {
  it('YAML→YAML 與 JSON→JSON 回原文', () => {
    const y = 'openapi: 3.0.0 # c\npaths: {}\n'
    expect(conv(y, 'yaml')).toEqual({ ok: true, target: 'yaml', text: y, unsafeIntegerCount: 0, degraded: [] })
    const j = '{"openapi": "3.0.0", "paths": {}}\n'
    expect(conv(j, 'json').text).toBe(j)
  })

  it('CRLF／CR／BOM → LF、無 BOM', () => {
    expect(conv('\uFEFFopenapi: 3.0.0\r\npaths: {}\r\n', 'yaml').text).toBe('openapi: 3.0.0\npaths: {}\n')
    expect(conv('\uFEFF{"a": 1,\r\n"b": 2}\r', 'json').text).toBe('{"a": 1,\n"b": 2}\n')
  })

  it('半成品可存原文：YAML syntax-error／multi-document 下載 YAML；JSON syntax-error 下載 JSON', () => {
    expect(conv('a: [\n', 'yaml').text).toBe('a: [\n')
    expect(conv('a: 1\n---\nb: 2\n', 'yaml').text).toBe('a: 1\n---\nb: 2\n')
    expect(conv('{"a": ]', 'json').text).toBe('{"a": ]')
  })

  it('同格式也回報大整數個數（R5 告知）', () => {
    expect(conv(`a: ${BIG}\n`, 'yaml').unsafeIntegerCount).toBe(1)
  })
})

describe('停用格（下載矩陣）', () => {
  const disabled: Array<[string, string, ConvertTarget]> = [
    ['YAML syntax-error → JSON', 'a: [\n', 'json'],
    ['YAML not-object → JSON', '- 1\n', 'json'],
    ['YAML normalize-rejected → JSON', 'a: &x\n  b: *x\n', 'json'],
    ['YAML multi-document → JSON', 'a: 1\n---\nb: 2\n', 'json'],
    ['JSON syntax-error → YAML', '{"a": ]', 'yaml'],
    ['JSON not-object → YAML', '[1, 2]', 'yaml'],
    ['JSON normalize-rejected → YAML', '{"a":'.repeat(99) + '1' + '}'.repeat(99), 'yaml'],
    ['empty → YAML', '', 'yaml'],
    ['empty → JSON', '# only comment\n', 'json'],
  ]
  for (const [name, text, target] of disabled) {
    it(name, () => {
      const r = convert(text, analyze(text), target)
      expect(r.ok).toBe(false)
      expect(r.target).toBe(target)
      expect(!r.ok && r.reason.length).toBeGreaterThan(0)
    })
  }

  it('JSON not-object 下載 JSON 仍為原文（不補結尾換行）', () => {
    expect(conv('[1, 2]', 'json').text).toBe('[1, 2]')
  })
})

describe('YAML→JSON', () => {
  it('2 空格縮排＋結尾換行（與 JSON.stringify(v, null, 2) 同格式）', () => {
    const r = conv('openapi: 3.0.0\ninfo:\n  title: t\n  tags: [a, b]\npaths: {}\nempty: []\n', 'json')
    expect(r.text).toBe(
      '{\n  "openapi": "3.0.0",\n  "info": {\n    "title": "t",\n    "tags": [\n      "a",\n      "b"\n    ]\n  },\n  "paths": {},\n  "empty": []\n}\n',
    )
    expectCleanText(r.text)
  })

  it('鍵順序照原文（整數樣的鍵不被 JS 物件重排）', () => {
    const r = conv('responses:\n  default: d\n  "404": n\n  200: ok\n', 'json')
    expect(r.text).toBe('{\n  "responses": {\n    "default": "d",\n    "404": "n",\n    "200": "ok"\n  }\n}\n')
  })

  it('大整數保留原文位數（十六進位換成十進位精確值）；alias 處也保留', () => {
    const r = conv(`a: &n ${BIG}\nb: *n\nc: 0x7FFFFFFFFFFFFFFF\nd: -12345678901234567890\ne: 5\n`, 'json')
    expect(r.text).toBe(
      `{\n  "a": ${BIG},\n  "b": ${BIG},\n  "c": ${BIG},\n  "d": -12345678901234567890,\n  "e": 5\n}\n`,
    )
    expect(r.unsafeIntegerCount).toBe(4)
  })

  it('__proto__／constructor 鍵保留', () => {
    const r = conv('__proto__: {x: 1}\nconstructor: 2\n', 'json')
    expect(r.text).toBe('{\n  "__proto__": {\n    "x": 1\n  },\n  "constructor": 2\n}\n')
  })

  it('.nan／.inf → null＋degraded（與預覽相同的清單）', () => {
    const text = 'a: .nan\nb: [-.inf]\n'
    const r = conv(text, 'json')
    expect(r.text).toBe('{\n  "a": null,\n  "b": [\n    null\n  ]\n}\n')
    expect(r.degraded).toHaveLength(2)
    const o = analyze(text)
    expect('degraded' in o && o.degraded).toEqual(r.degraded)
  })

  it('js-yaml 規則：0b101、+.5、1e400、yes、時間戳、null 鍵', () => {
    const r = conv('a: 0b101\nb: +.5\nc: 1e400\nd: yes\ne: 2001-12-14\n~: n\nf: !!float 1\n', 'json')
    expect(JSON.parse(r.text)).toEqual({ a: 5, b: '+.5', c: '1e400', d: 'yes', e: '2001-12-14', null: 'n', f: 1 })
  })

  it('CRLF／BOM 輸入 → 輸出 LF、無 BOM', () => {
    const r = conv('\uFEFFa: "x"\r\nb: |\r\n  l1\r\n  l2\r\n', 'json')
    expect(r.text).toBe('{\n  "a": "x",\n  "b": "l1\\nl2\\n"\n}\n')
    expectCleanText(r.text)
  })
})

describe('JSON→YAML', () => {
  it('區塊樣式、2 空格、序列縮排、空容器', () => {
    const r = conv('{"openapi": "3.0.0", "info": {"title": "Pet store"}, "tags": [{"name": "a", "x": [1, [2, 3]]}, "s"], "e": {}, "f": []}', 'yaml')
    expect(r.text).toBe(
      'openapi: "3.0.0"\ninfo:\n  title: Pet store\ntags:\n  - name: a\n    x:\n      - 1\n      - - 2\n        - 3\n  - s\ne: {}\nf: []\n',
    )
    expectCleanText(r.text)
  })

  it('鍵順序照原文；整數樣的鍵加引號', () => {
    const r = conv('{"responses": {"default": {"description": "d"}, "200": {"description": "ok"}}}', 'yaml')
    expect(r.text).toBe('responses:\n  default:\n    description: d\n  "200":\n    description: ok\n')
  })

  it('大整數保留原文位數', () => {
    const r = conv(`{"a": ${BIG}, "b": [-9223372036854775808], "c": 9007199254740991}`, 'yaml')
    expect(r.text).toBe(`a: ${BIG}\nb:\n  - -9223372036854775808\nc: 9007199254740991\n`)
    expect(r.unsafeIntegerCount).toBe(2)
    expect(r.degraded).toEqual([])
  })

  it('溢位數字字面（1e400、-1E+400、≥ 309 位整數）照原文、不加引號（R5；使用者裁決），不計入大整數', () => {
    const huge = '9'.repeat(400)
    const json = `{"a": 1e400, "b": [-1E+400, ${huge}], "c": -${huge}, "d": 1.5e400, "e": 1e-400}`
    const r = conv(json, 'yaml')
    // 1e-400 下溢為 0（有限數，照一般數字輸出）
    expect(r.text).toBe(`a: 1e400\nb:\n  - -1E+400\n  - ${huge}\nc: -${huge}\nd: 1.5e400\ne: 0\n`)
    expect(r.unsafeIntegerCount).toBe(0)
    expect(r.degraded).toEqual([])
    // 預覽不變：js-yaml 把溢位字面讀成字串；不加引號的 YAML 在 js-yaml 規則下也讀成同一字串
    expect(spec(analyze(r.text))).toBe(spec(analyze(json)))
    expect(JSON.parse(spec(analyze(json)))).toEqual({ a: '1e400', b: ['-1E+400', huge], c: '-' + huge, d: '1.5e400', e: 0 })
  })

  it('YAML 來源的溢位字面（js-yaml 為字串）→ JSON 仍為字串', () => {
    const r = conv(`a: 1e400\nb: ${'9'.repeat(400)}\n`, 'json')
    expect(JSON.parse(r.text)).toEqual({ a: '1e400', b: '9'.repeat(400) })
  })

  it('數字：指數形式補小數點與指數正負號（YAML 1.1 float 規則），值不變', () => {
    const json = '{"a": 1e21, "b": 5e-7, "c": 1.5e300, "d": -2.5E-10, "e": 0.1, "f": 123, "g": -0, "h": 1.0}'
    const r = conv(json, 'yaml')
    expect(r.text).toBe('a: 1.0e+21\nb: 5.0e-7\nc: 1.5e+300\nd: -2.5e-10\ne: 0.1\nf: 123\ng: 0\nh: 1\n')
    expect(spec(analyze(r.text))).toBe(spec(analyze(json)))
    // YAML 1.1 規格的 float／int 規則（嚴格版，無 yaml 函式庫的寬鬆處理）
    const yaml11Float = /^[-+]?(?:[0-9][0-9_]*)?\.[0-9.]*(?:[eE][-+][0-9]+)?$/
    const yaml11Int = /^[-+]?(?:0|[1-9][0-9_]*)$/
    for (const line of r.text.trimEnd().split('\n')) {
      const value = line.slice(line.indexOf(': ') + 2)
      expect(yaml11Float.test(value) || yaml11Int.test(value), value).toBe(true)
    }
  })

  it('__proto__ 鍵保留', () => {
    const r = conv('{"__proto__": {"x": 1}, "constructor": 2}', 'yaml')
    expect(r.text).toBe('__proto__:\n  x: 1\nconstructor: 2\n')
  })

  it('多行字串用 literal block（chomping 依結尾換行數）', () => {
    const r = conv(JSON.stringify({ a: 'l1\nl2', b: 'l1\nl2\n', c: 'l1\n\n', d: [' lead\nx'] }), 'yaml')
    expect(r.text).toBe('a: |-\n  l1\n  l2\nb: |\n  l1\n  l2\nc: |+\n  l1\n\nd:\n  - " lead\\nx"\n')
  })

  it('超長鍵改用顯式鍵 `? `', () => {
    const k = 'k'.repeat(1500)
    const text = JSON.stringify({ [k]: { x: 1 }, short: 1 })
    const r = conv(text, 'yaml')
    expect(r.text.startsWith(`? ${k}\n:\n  x: 1\n`)).toBe(true)
    expect(spec(analyze(r.text))).toBe(spec(analyze(text)))
  })

  it('CRLF／BOM 的 JSON 輸入 → 輸出 LF、無 BOM', () => {
    const r = conv('\uFEFF{\r\n  "a": "x\\r\\ny"\r\n}\r\n', 'yaml')
    expect(r.text).toBe('a: "x\\r\\ny"\n')
    expectCleanText(r.text)
  })
})

describe('JSON→YAML 引號策略：YAML 1.1 讀者與 js-yaml 都不誤讀', () => {
  const tricky = [
    'yes', 'no', 'on', 'off', 'y', 'n', 'Y', 'N', 'Yes', 'NO', 'On', 'OFF', '~', 'null', 'Null', 'NULL', 'true', 'True', 'FALSE',
    '0755', '1_000', '1:30', '190:20:30', '0b101', '0x1F', '0o17', '+.5', '-.5', '.5', '1e3', '1e400', '3.0', '3.1', '-0', '+1', '12',
    BIG, '.inf', '-.Inf', '.nan', 'NaN', 'Infinity', 'inf', 'nan', '2001-12-14', '2001-12-14 10:00:00', '2001-12-14t21:59:43.10-05:00',
    '<<', '=', '', ' ', '  lead', 'trail  ', 'a: b', 'a:b', 'a #b', '#x', '- x', '-', '? x', '?', ':x', '@x', '`x', '!x', '&x', '*x',
    '|x', '>x', '%x', '"x', "'x", '[x', ']x', '{x', '}x', ',x', 'x,y', 'x\ny', 'x\n', 'tab\tx', '\tx', 'x\r\ny',
    '\u2028', 'a\u2029b', '\u0085', '\uFEFFx', '\u007f', '\u0000', '\u001b', '\u00a0', 'é', '中文說明', '\u{1F600}', '\ud800',
    '/pets/{id}', '$ref', 'application/json', 'x-foo', 'snake_case', 'a b c', 'a  b', 'Pet store', 'e.g.', 'v1.2.3',
    '---', '...', '--- x', 'multi\nline\n', 'keep\n\n', '\nleading newline', ' leading space line\nx', 'trailing space \nx',
  ]

  const asValues = Object.fromEntries(tricky.map((s, i) => [`k${i}`, s]))
  const asKeys = Object.fromEntries(tricky.map((s, i) => [s, i]))
  const asSeq = { list: tricky }

  for (const [label, obj] of [
    ['值', asValues],
    ['鍵', asKeys],
    ['序列項', asSeq],
  ] as const) {
    it(`${label}：往返預覽一致（js-yaml 規則）`, () => {
      const json = JSON.stringify(obj)
      const r = conv(json, 'yaml')
      expectCleanText(r.text)
      expect(spec(analyze(r.text))).toBe(spec(analyze(json)))
    })

    it(`${label}：以 YAML 1.1 schema 與 1.2 core 重讀，字串仍為同一字串`, () => {
      const r = conv(JSON.stringify(obj), 'yaml')
      for (const schema of ['yaml-1.1', 'core'] as const) {
        const back = yamlParse(r.text, { schema, merge: false, uniqueKeys: true, maxAliasCount: 0 }) as unknown
        expect(back, schema).toEqual(obj)
      }
    })
  }
})

describe('往返不變式（預覽一致）', () => {
  const jsonFixture = JSON.stringify({
    openapi: '3.0.3',
    info: { title: '寵物 API', version: '1.0.0', description: '# 標題\n\n- 項目一\n- 項目二\n\n```\ncode\n```\n' },
    paths: {
      '/pets/{id}': {
        get: {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', format: 'int64', maximum: 9223372036854775807n } }],
          responses: { default: { description: 'err' }, '200': { description: 'ok' }, '404': { description: 'nf' } },
        },
      },
    },
    components: { schemas: { E: { enum: ['yes', 'no', 'on', 'off', null, true, 1.5, -0.25, 1e21, 5e-7, 0] } } },
    'x-empty': {},
    'x-list': [[], {}, [[]], ''],
  }, (_k, v: unknown) => (typeof v === 'bigint' ? `@@BIG${v}@@` : v)).replace(/"@@BIG(-?\d+)@@"/g, '$1')

  it('JSON→YAML→analyze ≡ analyze(JSON)', () => {
    const r = conv(jsonFixture, 'yaml')
    expect(r.unsafeIntegerCount).toBe(1)
    expect(r.text).toContain('maximum: 9223372036854775807\n')
    expect(spec(analyze(r.text))).toBe(spec(analyze(jsonFixture)))
  })

  const yamlFixture = [
    'openapi: 3.0',
    'info:',
    '  title: &t 寵物 API',
    '  version: 1.0',
    '  description: |',
    '    # 標題',
    '',
    '    內文',
    'x-anchor: *t',
    'x-nums: [0b101, -0x1F, 0o17, 0755, +.5, .5, 1e400, 1_000, 9223372036854775807, -0, 1.50, 12e03]',
    'x-words: [yes, no, on, off, y, n, ~, Null, True, 2001-12-14, 1:30]',
    'x-keys:',
    '  200: a',
    '  ~: b',
    '  true: c',
    '  1.5: d',
    '  <<: e',
    'x-nonfinite: [.nan, .inf, -.inf]',
    'x-base: &b {k: v}',
    'x-merge:',
    '  <<: *b',
    'x-quoted: "line1\\nline2"',
    "x-single: 'it''s'",
    'x-folded: >',
    '  folded',
    '  text',
    '',
  ].join('\n')

  it('YAML→JSON→analyze ≡ analyze(YAML)', () => {
    const r = conv(yamlFixture, 'json')
    expect(r.degraded).toHaveLength(3)
    expect(r.unsafeIntegerCount).toBe(1)
    expect(spec(analyze(r.text))).toBe(spec(analyze(yamlFixture)))
  })

  it('YAML→JSON→YAML→analyze 仍一致', () => {
    const j = conv(yamlFixture, 'json').text
    const y = conv(j, 'yaml').text
    expect(spec(analyze(y))).toBe(spec(analyze(yamlFixture)))
  })
})

describe('analyzeAndConvert 的單次解析路徑 ≡ analyze', () => {
  // analyzeAndConvert 以 convert 模式（Map／RawInt）解析一次再轉回一般物件求 outcome；
  // 必須與預覽的 analyze（preview 模式）逐欄相同。
  const golden = JSON.parse(readFileSync(new URL('./__fixtures__/golden/swagger-oracle.json', import.meta.url), 'utf8')) as {
    cases: Array<{ name: string; text: string }>
  }
  const extra: Array<[string, string]> = [
    ['big ints', `a: &n ${BIG}\nb: *n\nc: {"${BIG}": 1}\n${BIG}: k\nd: [0x7FFFFFFFFFFFFFFF]\n`],
    ['json big ints', `{"a": ${BIG}, "b": [1e400, ${'9'.repeat(400)}], "c": {"__proto__": 1}}`],
    ['nonfinite alias', 'a: &x .nan\nb: [*x, *x]\n'],
    ['null keys', '~: 1\nx: {null: 2}\n'],
    ['deep alias', `a: &d ${'['.repeat(61)}${']'.repeat(61)}\nb: ${'['.repeat(41)}*d${']'.repeat(41)}\n`],
    ['redefined anchors', 'a: &x {p: 1}\nb: *x\nc: &x [&x 1, *x]\nd: *x\n'],
    ['redefined anchors nested', 'a: &x [&x [&x 1, *x], *x]\nb: *x\nc: &x {p: &x 2, q: *x}\nd: [*x, &x 3, *x]\n'],
    ['alias keys', 'a: &k foo\n*k : 1\n&n ~: 2\nb: *n\n'],
    ['json-like dup key', '{"a": 1, "a": 2,}'],
    ['undefined alias', 'a: *nope\n'],
    ['bomb', 'a: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c,*c]\ne: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d,*d]\nf: &f [*e,*e,*e,*e,*e,*e,*e,*e,*e,*e]\ng: &g [*f,*f,*f,*f,*f,*f,*f,*f,*f,*f]\n'],
  ]
  const all: Array<[string, string]> = [...golden.cases.map((c): [string, string] => [c.name, c.text]), ...extra]
  for (const [name, text] of all) {
    // bomb 案本機約 0.85 s（analyze＋兩次 analyzeAndConvert 各撞一次展開預算）；CI 慢 3–5 倍，放寬逾時
    it(name, { timeout: 60_000 }, () => {
      const expected = analyze(text)
      for (const target of ['yaml', 'json'] as const) {
        const { outcome, convert: c } = analyzeAndConvert(text, target)
        expect(outcome).toEqual(expected)
        // 傳入已解析結果與否，轉換結果相同
        expect(c).toEqual(convert(text, expected, target))
      }
    })
  }
})

describe('analyzeAndConvert', () => {
  it('回傳 outcome 與 convert；停用格也附 reason', () => {
    const a = analyzeAndConvert('openapi: 3.0.0\n', 'json')
    expect(a.outcome.kind).toBe('ok')
    expect(a.convert).toEqual({ ok: true, target: 'json', text: '{\n  "openapi": "3.0.0"\n}\n', unsafeIntegerCount: 0, degraded: [] })
    const b = analyzeAndConvert('a: [\n', 'json')
    expect(b.outcome.kind).toBe('syntax-error')
    expect(b.convert.ok).toBe(false)
  })

  it('永不擲錯', () => {
    for (const t of ['', '\uFEFF', '{', 'a: &a [*a]\n', '{"__proto__": 1}']) {
      for (const target of ['yaml', 'json'] as const) expect(() => analyzeAndConvert(t, target)).not.toThrow()
    }
  })
})

describe('展開預算：YAML→JSON 下載', () => {
  const TOO_LARGE = '展開 anchor／alias 後內容過大'
  const laughs = (w: number, d: number): string => {
    let s = `l0: &l0 [${Array(w).fill('"lol"').join(',')}]\n`
    for (let i = 1; i < d; i++) s += `l${i}: &l${i} [${Array(w).fill(`*l${i - 1}`).join(',')}]\n`
    return s
  }

  it('alias 炸彈：analyzeAndConvert 回 { ok:false }，原因為展開過大（同格式 YAML 仍可存原文）', { timeout: 60_000 }, () => {
    const t = laughs(10, 12)
    const t0 = performance.now()
    const r = analyzeAndConvert(t, 'json')
    // 本機約 0.4 s；只設防卡死的寬上限（預算失效時 10^12 個值永遠展不完），不以牆鐘判快慢
    expect(performance.now() - t0).toBeLessThan(20_000)
    expect(r.outcome.kind).toBe('normalize-rejected')
    expect(r.convert.ok).toBe(false)
    expect(!r.convert.ok && r.convert.reason).toContain(TOO_LARGE)
    expect(analyzeAndConvert(t, 'yaml').convert).toMatchObject({ ok: true, text: t })
  })

  it('輸出器自身也有預算：即使呼叫端傳入不相符的 outcome，也不會展開炸彈', () => {
    const t = laughs(10, 12)
    const fake = analyze('openapi: 3.0.0\n')
    // 小預算讓測試便宜；預設預算下同一路徑的耗時見 hand-back 量測表
    const r = convert(t, fake, 'json', undefined, { maxNodes: 100_000 })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toContain(TOO_LARGE)
    const r2 = convert(t, fake, 'json', undefined, { maxOutputUnits: 1_000_000 })
    expect(!r2.ok && r2.reason).toContain(CONVERT_OUTPUT_TOO_LARGE)
  })

  it(`縮排輸出長度：恰為上限通過、多 1 字元即拒絕（預設 CONVERT_MAX_OUTPUT_UNITS = ${CONVERT_MAX_OUTPUT_UNITS}）`, () => {
    // 深處引用共用陣列：縮排讓輸出遠大於緊湊 JSON（預覽可過、下載可能被拒的情形）
    const t = `e: &e [${Array(100).fill('"a\\tb"').join(',')}]\nk: ${'['.repeat(30)}${Array(50).fill('*e').join(',')}${']'.repeat(30)}\nz: {"__proto__": 1}\n`
    const o = analyze(t)
    expect(o.kind).toBe('object-unknown-version')
    const full = conv(t, 'json').text
    expect(full.length).toBeGreaterThan(4 * spec(o).length)
    // 計費不含結尾換行
    const at = convert(t, o, 'json', undefined, { maxOutputUnits: full.length - 1 })
    expect(at.ok && at.text).toBe(full)
    const over = convert(t, o, 'json', undefined, { maxOutputUnits: full.length - 2 })
    expect(over.ok).toBe(false)
    expect(!over.ok && over.reason).toBe(`${CONVERT_OUTPUT_TOO_LARGE}（超過 ${full.length - 2} 字元），無法轉換格式。`)
  })

  it('節點數：恰為上限通過、多 1 個即拒絕（alias 每次出現都計入）', () => {
    // 根 1 ＋ a（1＋9）＋ k（1＋R×10）
    const R = 30
    const t = `a: &e [${Array(9).fill('1').join(',')}]\nk: [${Array(R).fill('*e').join(',')}]\n`
    const nodes = 1 + 10 + 1 + R * 10
    const o = analyze(t)
    expect(convert(t, o, 'json', undefined, { maxNodes: nodes }).ok).toBe(true)
    const over = convert(t, o, 'json', undefined, { maxNodes: nodes - 1 })
    expect(!over.ok && over.reason).toContain(TOO_LARGE)
  })

  it('上限內的大量 alias 照常轉換，輸出與展開後的 JSON 相同（JSON 方向）', () => {
    const t = 'e: &e {d: x, n: [1, 2]}\nk:\n' + '  - *e\n'.repeat(10_000)
    const r = conv(t, 'json')
    const v = JSON.parse(r.text) as { k: unknown[] }
    expect(v.k).toHaveLength(10_000)
    expect(r.text).toBe(JSON.stringify(JSON.parse(spec(analyze(t))), null, 2) + '\n')
  })
})

/**
 * 修復批 F3：JSON→YAML 沒有 alias，但區塊樣式每層縮排 2 格、每行
 * 重複前導空白——深巢狀時輸出約為輸入的 98 倍（審查實證：96 層、輸入 100K → 輸出 9.8M）。
 * YAML 輸出器比照 emitJson 邊輸出邊計費，共用 CONVERT_MAX_OUTPUT_UNITS；計費為**最終文字的
 * 完整長度（含結尾換行）**。
 */
describe('輸出預算：JSON→YAML 下載', () => {
  /** n 層巢狀物件，最內層是 m 個 0 的陣列（輸入每項 2 字元；輸出每項一行、背著約 2n 個前導空白）。 */
  const deepJson = (n: number, m: number): string => {
    let inner = '[' + Array(m).fill('0').join(',') + ']'
    for (let i = 0; i < n; i++) inner = `{"a": ${inner}}`
    return inner
  }

  it('輸出長度：恰為上限通過、多 1 字元即拒絕（含 `- ` 精簡行、literal block、顯式長鍵、引號字串）', () => {
    const t = JSON.stringify({
      openapi: '3.0.0',
      list: [{ a: 1, b: [{ c: 'x' }, ['y', 'z']] }, [], {}, 'p\nq\n', 'true'],
      ['K'.repeat(1200)]: { s: 'multi\nline', n: null, big: 0 },
      e: 'é',
    }).replace('"big":0', `"big":${BIG}`)
    const o = analyze(t)
    const full = conv(t, 'yaml').text
    expect(full).toContain('- a: 1')
    expect(full).toContain('? ' + 'K'.repeat(1200))
    const at = convert(t, o, 'yaml', undefined, { maxOutputUnits: full.length })
    expect(at.ok && at.text).toBe(full)
    expect(at.ok && at.unsafeIntegerCount).toBe(1)
    const over = convert(t, o, 'yaml', undefined, { maxOutputUnits: full.length - 1 })
    expect(over).toEqual({
      ok: false,
      target: 'yaml',
      reason: `${CONVERT_YAML_OUTPUT_TOO_LARGE}（超過 ${full.length - 1} 字元），無法轉換格式。`,
    })
    expect(CONVERT_YAML_OUTPUT_TOO_LARGE).toBe('轉換後的 YAML 內容過大')
  })

  it('深巢狀放大案：輸出遠大於輸入；注入上限（輸入的 20 倍）即拒絕，不先組出超大字串', () => {
    const t = deepJson(90, 2000)
    const o = analyze(t)
    expect(o.kind).toBe('object-unknown-version')
    const full = conv(t, 'yaml').text
    expect(full.length / t.length).toBeGreaterThan(20)
    const r = convert(t, o, 'yaml', undefined, { maxOutputUnits: 20 * t.length })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toContain(CONVERT_YAML_OUTPUT_TOO_LARGE)
    // 同格式 JSON 原文下載不受影響
    expect(convert(t, o, 'json', undefined, { maxOutputUnits: 10 }).ok).toBe(true)
  })

  it('analyzeAndConvert（正式路徑、預設上限）照常轉換一般文件', () => {
    const r = analyzeAndConvert(deepJson(90, 50), 'yaml')
    expect(r.convert.ok).toBe(true)
    expect(CONVERT_MAX_OUTPUT_UNITS).toBe(100_000_000)
  })
})

describe('T3.8：outcome 因預覽上限不帶 specJson 時，轉換照常', () => {
  const YAML = 'openapi: 3.0.0\ninfo:\n  title: t\n  version: "1"\npaths: {}\n'
  const JSON_DOC = '{"openapi":"3.0.0","info":{"title":"t","version":"1"},"paths":{}}'

  it.each<[string, string, ConvertTarget]>([
    ['YAML→JSON', YAML, 'json'],
    ['JSON→YAML', JSON_DOC, 'yaml'],
    ['同格式原文', YAML, 'yaml'],
  ])('%s：結果與完整 outcome 相同', (_l, text, target) => {
    const full = analyze(text)
    const capped = capPreview(full, 0)
    expect(capped).not.toHaveProperty('specJson')
    const r = convert(text, capped, target)
    expect(r.ok).toBe(true)
    expect(r).toEqual(convert(text, full, target))
  })
})
