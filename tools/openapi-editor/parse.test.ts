// @vitest-environment node
/**
 * T1.1（(internal design doc) r4〈D5 YAML 解析〉〈下載矩陣〉格式判定四步、
 * 〈主頁狀態模型〉版本取原文字面；TASKS.md T1.1）：`parse()` 的分類、格式判定、
 * js-yaml（Swagger UI 5.34.1 內建，JSON_SCHEMA）純量規則對齊、大整數原文位數、
 * 位置（UTF-16 code unit）。
 *
 * 「與 Swagger UI 顯示一致」的 golden 比對走 `analyze()`（parse → normalize），
 * 放在 normalize.test.ts；本檔只釘 parse 層自己的契約。
 *
 * 不可見字元一律以 `\u` 跳脫書寫。
 */
import { describe, expect, it } from 'vitest'
import {
  isStackOverflow,
  jsonPointer,
  locateJsonError,
  parse,
  pointerTail,
  RawInt,
  RawNumber,
  TAG_DIRECTIVE_MAX,
  truncatePointer,
  type ParseResult,
} from './parse.js'
import { POINTER_MAX_UNITS, RAW_LITERAL_MAX_UNITS, SITE_LIST_MAX } from './types.js'

type Parsed = Extract<ParseResult, { kind: 'parsed' }>

function parsed(text: string, mode: 'preview' | 'convert' = 'preview'): Parsed {
  const r = parse(text, mode)
  if (r.kind !== 'parsed') throw new Error(`expected parsed, got ${r.kind}: ${JSON.stringify(r)}`)
  return r
}

function rejected(text: string): Exclude<ParseResult, { kind: 'parsed' }> {
  const r = parse(text)
  if (r.kind === 'parsed') throw new Error(`expected rejection, got parsed: ${JSON.stringify(r.value)}`)
  return r
}

/** 取單一 `v:` 的值（preview 模式）。 */
const v = (scalar: string): unknown => (parsed(`v: ${scalar}\n`).value as Record<string, unknown>).v

describe('格式判定四步（PLAN〈下載矩陣〉）', () => {
  it('1. 首字元不是 { / [ → YAML 來源', () => {
    const r = parsed('openapi: 3.0.0\n')
    expect(r.source).toBe('yaml')
  })

  it('2. 嚴格 JSON 成功 → JSON 來源', () => {
    const r = parsed('  \n{"openapi": "3.0.0", "paths": {}}')
    expect(r.source).toBe('json')
    expect(r.value).toEqual({ openapi: '3.0.0', paths: {} })
  })

  it('3. 嚴格 JSON 失敗但 yaml 成功 → YAML 來源（頂層 flow mapping）', () => {
    const r = parsed('{openapi: 3.0.0, info: {title: t, version: "1"}, paths: {}}\n')
    expect(r.source).toBe('yaml')
    expect(r.value).toEqual({ openapi: '3.0.0', info: { title: 't', version: '1' }, paths: {} })
  })

  it('3. 尾逗號 JSON 由 yaml 接手（YAML flow 允許尾逗號）', () => {
    const r = parsed('{"a": 1,}')
    expect(r.source).toBe('yaml')
    expect(r.value).toEqual({ a: 1 })
  })

  it('4. 兩者皆失敗 → JSON 來源＋JSON 診斷（含位置）', () => {
    // `{"a": 1, "b": }` 是合法 YAML flow（b: null），故用兩者皆不收的 `]`
    const r = rejected('{"a": 1,\n  "b": ]}')
    expect(r.kind).toBe('syntax-error')
    expect(r.source).toBe('json')
    expect(r.diagnostics).toHaveLength(1)
    const d = r.diagnostics[0]!
    expect(d.severity).toBe('error')
    expect(d.from).toBe(16)
    expect(d.line).toBe(2)
    expect(d.col).toBe(8)
  })

  it('4. JSON 未結束 → 位置落在文末', () => {
    const r = rejected('{"a": [1, 2')
    expect(r.source).toBe('json')
    expect(r.kind).toBe('syntax-error')
    expect(r.diagnostics[0]!.from).toBe(11)
  })

  it('JSON 錯誤定位器與 JSON.parse 的合法性判定一致', () => {
    const corpus = [
      '{}', '[]', '{"a":1}', '{"a":[1,2,{"b":null}]}', '{"a":-0.5e+3}', '{"a":"\\u00e9\\n"}', ' {"a":true} ',
      '{', '{"a"}', '{"a":}', '{"a":1,}', '[1,]', '[01]', '[1.]', '[.5]', '[-]', '["\\x"]', '["\\u12"]', '["a\tb"]',
      '{"a":1}x', '{"a":tru}', "{'a':1}", '[1 2]', '{"a" 1}', '[1e]', '[-01]', '{"a":1}}',
    ]
    for (const t of corpus) {
      let ok = true
      try {
        JSON.parse(t)
      } catch {
        ok = false
      }
      expect(locateJsonError(t, 0) === null, t).toBe(ok)
    }
    expect(locateJsonError('[1,]', 0)?.offset).toBe(3)
    expect(locateJsonError('{"a":1}x', 0)?.offset).toBe(7)
    expect(locateJsonError('["a\tb"]', 0)?.offset).toBe(3)
  })

  it('頂層陣列（JSON）→ not-object', () => {
    expect(rejected('[1, 2]').kind).toBe('not-object')
    expect(rejected('[1, 2]').source).toBe('json')
  })
})

describe('分類', () => {
  it('empty：空字串、純空白、純註解、只有 ---', () => {
    for (const t of ['', '  \n\t\n', '# hi\n', '---\n', '---\n# c\n']) {
      const r = rejected(t)
      expect(r.kind, JSON.stringify(t)).toBe('empty')
      expect(r.source).toBe('yaml')
      expect(r.diagnostics).toEqual([])
    }
  })

  it('multi-document（含尾端空文件）', () => {
    for (const t of ['a: 1\n---\nb: 2\n', 'a: 1\n---\n', '{a: 1}\n---\n{b: 2}\n']) {
      const r = rejected(t)
      expect(r.kind, JSON.stringify(t)).toBe('multi-document')
      expect(r.source).toBe('yaml')
      expect(r.diagnostics).toHaveLength(1)
    }
  })

  it('只有文件結束標記 ... 仍是單一文件', () => {
    expect(parsed('a: 1\n...\n').value).toEqual({ a: 1 })
  })

  it('not-object：頂層純量、陣列、null', () => {
    for (const t of ['hello\n', '- 1\n- 2\n', '~\n', '42\n']) {
      const r = rejected(t)
      expect(r.kind, JSON.stringify(t)).toBe('not-object')
      expect(r.diagnostics).toHaveLength(1)
    }
  })

  it('YAML 語法錯誤 → syntax-error（帶位置）', () => {
    const r = rejected('a: 1\nb: [x\n')
    expect(r.kind).toBe('syntax-error')
    expect(r.source).toBe('yaml')
    const d = r.diagnostics[0]!
    expect(d.line).toBeGreaterThan(0)
    expect(d.from).toBeTypeOf('number')
    expect(d.message).not.toMatch(/\n/)
  })

  it('永不擲錯：各種怪輸入都回傳結果', () => {
    const inputs = ['\u0000', '\uFEFF', '{', '[', '"', "'", '&a', '*a', '!', '%YAML 1.2', '? ', ': :', '\ud800', 'a: *nope\n']
    for (const t of inputs) {
      expect(() => parse(t), JSON.stringify(t)).not.toThrow()
      expect(() => parse(t, 'convert'), JSON.stringify(t)).not.toThrow()
    }
  })
})

describe('重複鍵', () => {
  it('YAML 重複鍵 → syntax-error（toJS 雖成功也不可放行）', () => {
    const r = rejected('a: 1\nb: 2\na: 3\n')
    expect(r.kind).toBe('syntax-error')
    expect(r.diagnostics[0]!.line).toBe(3)
  })

  it('YAML 字串化後才重複的鍵（js-yaml 以 String(key) 判重）→ syntax-error', () => {
    for (const t of ['1: a\n"1": b\n', '0x1F: a\n31: b\n', '~: a\nnull: b\n', 'true: a\n"true": b\n']) {
      const r = rejected(t)
      expect(r.kind, JSON.stringify(t)).toBe('syntax-error')
      expect(r.diagnostics[0]!.line, JSON.stringify(t)).toBe(2)
    }
  })

  it('JSON 重複鍵 → JSON 來源 syntax-error（位置指向第二個鍵）', () => {
    const r = rejected('{"a": 1,\n "b": {"x": 1, "x": 2}}')
    expect(r.kind).toBe('syntax-error')
    expect(r.source).toBe('json')
    const d = r.diagnostics[0]!
    expect(d.from).toBe(24)
    expect(d.to).toBe(27)
    expect(d.line).toBe(2)
    expect(d.col).toBe(16)
  })

  it('YAML 重複鍵的訊息由本工具產生（uniqueKeys:false；不是 yaml 的 "Map keys must be unique"）', () => {
    const r = rejected('a: 1\nb: {x: 1, x: 2}\n')
    expect(r.diagnostics).toHaveLength(1)
    expect(r.diagnostics[0]!.message).toBe('重複的鍵「x」。')
    expect(r.diagnostics[0]!.message).not.toMatch(/unique/i)
    expect([r.diagnostics[0]!.from, r.diagnostics[0]!.line, r.diagnostics[0]!.col]).toEqual([15, 2, 11])
  })

  /**
   * 修復批 F6（使用者裁決 (a)）：恢復 PLAN〈下載矩陣〉格式判定第 4 步。
   * 首字元 `{`／`[`、嚴格 JSON 失敗時，第 3 步 yaml 的重複鍵命中視為「yaml 解析失敗」→
   * JSON 來源＋JSON 診斷（判重仍由 buildYaml 以 Set 做，O(N)）。
   */
  it('嚴格 JSON 失敗＋重複鍵的 JSON 樣文字 → 第 4 步：JSON 來源＋JSON 診斷', () => {
    for (const t of ['{"a": 1, "a": 2,}', '{"openapi":"3.0.0","a":1,"a":2,}']) {
      const r = rejected(t)
      expect(r.kind, t).toBe('syntax-error')
      expect(r.source, t).toBe('json')
      expect(r.diagnostics, t).toHaveLength(1)
      // 診斷是嚴格 JSON 的（尾逗號後的 `}`），不是重複鍵
      expect(r.diagnostics[0]!.message, t).toMatch(/^JSON 語法錯誤/)
      expect(r.diagnostics[0]!.from, t).toBe(t.length - 1)
    }
    // 頂層 YAML flow mapping 的重複鍵同樣走第 4 步（首字元 `{`）
    const f = rejected('{a: 1, a: 2}')
    expect(f.source).toBe('json')
    expect(f.diagnostics[0]!.message).toMatch(/^JSON 語法錯誤/)
    // 判重依 js-yaml 的 String(key)（yaml 預設判重的超集合）：`1` 與 `"1"` 也算重複 → 同樣走第 4 步
    const s = rejected('{1: a, "1": b,}')
    expect(s.source).toBe('json')
    expect(s.diagnostics[0]!.message).toMatch(/^JSON 語法錯誤/)
  })

  it('嚴格 JSON 的重複鍵維持 JSON 來源＋重複鍵訊息（第 2 步）', () => {
    const r = rejected('{"a":1,"a":2}')
    expect(r.kind).toBe('syntax-error')
    expect(r.source).toBe('json')
    expect(r.diagnostics[0]!.message).toBe('重複的鍵「a」。')
    expect(r.diagnostics[0]!.from).toBe(7)
  })

  it('首字元不是 { / [ 的 YAML 重複鍵維持 YAML 來源＋重複鍵訊息', () => {
    for (const t of ['a: 1\nb: 2\na: 3\n', 'a: {x: 1, x: 2}\n', '- {x: 1, x: 2}\n']) {
      const r = rejected(t)
      expect(r.kind, t).toBe('syntax-error')
      expect(r.source, t).toBe('yaml')
      expect(r.diagnostics[0]!.message, t).toMatch(/^重複的鍵/)
    }
  })

  it('首字元 { 且 yaml 成功、無重複鍵 → 仍是第 3 步的 YAML 來源（其他語意錯誤不改判）', () => {
    expect(parsed('{"a": 1,}').source).toBe('yaml')
    const r = rejected('{a: !!binary x}')
    expect(r.source).toBe('yaml')
    expect(r.diagnostics[0]!.message).toContain('不支援的標籤')
  })

  it('JSON 不同層的同名鍵不算重複', () => {
    expect(parsed('{"a": {"x": 1}, "b": {"x": 2}, "c": [{"x": 1}, {"x": 1}]}').source).toBe('json')
  })
})

describe('js-yaml 純量規則對齊（Swagger UI JSON_SCHEMA）', () => {
  it('二進位：0b101 / ±0b101 / 0b0 為整數；0b1_01、0B101、0b102、0b 為字串', () => {
    expect(v('0b101')).toBe(5)
    expect(v('-0b101')).toBe(-5)
    expect(v('+0b101')).toBe(5)
    expect(v('0b0')).toBe(0)
    for (const s of ['0b1_01', '0B101', '0b102', '0b']) expect(v(s), s).toBe(s)
  })

  it('帶號十六／八進位為整數；大寫前綴與底線為字串', () => {
    expect(v('-0x1F')).toBe(-31)
    expect(v('+0x1F')).toBe(31)
    expect(v('-0o17')).toBe(-15)
    expect(v('+0o17')).toBe(15)
    for (const s of ['0X1F', '0O17', '0x1_F', '1_000']) expect(v(s), s).toBe(s)
  })

  it('舊式八進位 0755 讀成十進位 755', () => {
    expect(v('0755')).toBe(755)
    expect(v('-0755')).toBe(-755)
  })

  it('+.5 / -.5 為字串，.5 為 0.5', () => {
    expect(v('+.5')).toBe('+.5')
    expect(v('-.5')).toBe('-.5')
    expect(v('.5')).toBe(0.5)
  })

  it('溢位的浮點／整數字面值為字串（js-yaml resolve 要求 isFinite）', () => {
    expect(v('1e400')).toBe('1e400')
    expect(v('-1e400')).toBe('-1e400')
    const huge = '9'.repeat(400)
    expect(v(huge)).toBe(huge)
  })

  it('.inf / .nan 變體保留為非有限數（normalize 才降級）', () => {
    expect(v('.inf')).toBe(Infinity)
    expect(v('-.inf')).toBe(-Infinity)
    expect(v('.INF')).toBe(Infinity)
    expect(Number.isNaN(v('.NaN'))).toBe(true)
    expect(v('inf')).toBe('inf')
    expect(v('nan')).toBe('nan')
  })

  it('布林只認 true/false 三種大小寫；yes/no/on/off 為字串', () => {
    expect(v('True')).toBe(true)
    expect(v('FALSE')).toBe(false)
    for (const s of ['yes', 'no', 'on', 'off', 'y', 'n']) expect(v(s), s).toBe(s)
  })

  it('時間戳維持字串', () => {
    expect(v('2001-12-14')).toBe('2001-12-14')
    expect(v('2001-12-14t21:59:43.10-05:00')).toBe('2001-12-14t21:59:43.10-05:00')
  })

  it('merge key << 維持字面鍵（merge:false）', () => {
    const r = parsed('base: &b {a: 1}\nchild:\n  <<: *b\n  c: 2\n')
    expect(r.value).toEqual({ base: { a: 1 }, child: { '<<': { a: 1 }, c: 2 } })
  })

  it('%YAML 1.1 指示詞不改變 schema（js-yaml 仍用 JSON_SCHEMA）', () => {
    const r = parsed('%YAML 1.1\n---\na: yes\nb: 0b101\nc: 1_000\n')
    expect(r.value).toEqual({ a: 'yes', b: 5, c: '1_000' })
  })
})

describe('顯式標籤', () => {
  it('!!str / !!int / !!float / !!bool / !!null / !!map / !!seq / ! 接受', () => {
    const r = parsed('a: !!str 5\nb: !!int "5"\nc: !!float 1\nd: !!bool "true"\ne: !!null ""\nf: !!map {x: 1}\ng: !!seq [1]\nh: ! 5\ni: !!int 0b11\n')
    expect(r.value).toEqual({ a: '5', b: 5, c: 1, d: true, e: null, f: { x: 1 }, g: [1], h: '5', i: 3 })
  })

  it('U10 已知值差：`v: !`（空純量）本工具得 ""，官方 js-yaml 得 null（golden tag-bare-bang）', () => {
    expect(v('!')).toBe('')
  })

  it('!!binary / !!timestamp（oracle 實測 Swagger 報 unknown tag）→ syntax-error', () => {
    for (const t of ['v: !!binary aGk=\n', 'v: !!timestamp 2001-12-14\n']) {
      const r = rejected(t)
      expect(r.kind, t).toBe('syntax-error')
      // 位置落在被標記的節點（值本身；yaml AST 不保留 tag 的位置）
      expect(r.diagnostics[0]!.from, t).toBe(t.indexOf(' ', 4) + 1)
      expect(r.diagnostics[0]!.line, t).toBe(1)
    }
  })

  it('其他非 JSON_SCHEMA 標籤（未經 oracle 驗證，保守拒絕）→ syntax-error', () => {
    for (const t of ['v: !!set {a}\n', 'v: !!omap [{a: 1}]\n', 'v: !!pairs [{a: 1}]\n', 'v: !foo x\n', '!!merge <<: {a: 1}\n', 'v: !!map x\n', 'v: !!str [1]\n']) {
      expect(rejected(t).kind, t).toBe('syntax-error')
    }
  })

  it('顯式標籤與內容不符（js-yaml：cannot resolve）→ syntax-error', () => {
    for (const t of ['v: !!int abc\n', 'v: !!float abc\n', 'v: !!bool yes\n', 'v: !!null x\n', 'v: !!float 1e400\n', 'v: !!int 1.5\n']) {
      expect(rejected(t).kind, t).toBe('syntax-error')
    }
  })
})

describe('特殊鍵：__proto__ / constructor / toString', () => {
  it('YAML：保留為自有資料屬性，不污染原型', () => {
    const r = parsed('__proto__: {polluted: true}\nconstructor: 1\ntoString: 2\nhasOwnProperty: 3\n')
    const o = r.value as Record<string, unknown>
    expect(Object.getPrototypeOf(o)).toBe(Object.prototype)
    expect(Object.keys(o)).toEqual(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])
    expect(Object.getOwnPropertyDescriptor(o, '__proto__')?.value).toEqual({ polluted: true })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('JSON：保留為自有資料屬性', () => {
    const r = parsed('{"__proto__": {"polluted": true}, "constructor": 1}')
    const o = r.value as Record<string, unknown>
    expect(Object.getPrototypeOf(o)).toBe(Object.prototype)
    expect(Object.keys(o)).toEqual(['__proto__', 'constructor'])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('<<: {__proto__: …}（merge:false 下 << 是字面鍵，__proto__ 仍是資料）', () => {
    const r = parsed('base: &b {__proto__: {x: 1}, y: 2}\nm:\n  <<: *b\n  z: 3\n')
    const m = (r.value as Record<string, Record<string, unknown>>).m!
    expect(Object.keys(m)).toEqual(['<<', 'z'])
    const inner = m['<<'] as Record<string, unknown>
    expect(Object.getOwnPropertyDescriptor(inner, '__proto__')?.value).toEqual({ x: 1 })
    expect(Object.getPrototypeOf(inner)).toBe(Object.prototype)
  })

  it('convert 模式以 Map 保序且保留 __proto__', () => {
    const r = parsed('__proto__: 1\nb: 2\n200: x\n', 'convert')
    expect(r.value).toBeInstanceOf(Map)
    expect([...(r.value as Map<unknown, unknown>).keys()]).toEqual(['__proto__', 'b', 200])
  })
})

describe('鍵的字串化（js-yaml String(key)）', () => {
  it('null 鍵為 "null"（yaml 預設為空字串）', () => {
    expect(parsed('~: 1\n').value).toEqual({ null: 1 })
    expect(parsed('a: &n ~\n*n : 2\n').value).toEqual({ a: null, null: 2 })
  })

  it('數字／布林鍵', () => {
    expect(parsed('200: ok\n1.50: x\ntrue: y\n0x1F: z\n').value).toEqual({ 200: 'ok', '1.5': 'x', true: 'y', 31: 'z' })
  })

  it('集合當鍵（js-yaml 會字串化成 "a,b"／"[object Object]"；未對齊，保守拒絕）', () => {
    expect(rejected('? [a, b]\n: x\n').kind).toBe('syntax-error')
    expect(rejected('? {a: 1}\n: x\n').kind).toBe('syntax-error')
  })
})

describe('alias', () => {
  it('alias bomb：parse 不展開（DAG 共用、瞬間完成），由 normalize／convert 的展開預算擋下', { timeout: 30_000 }, () => {
    // 10 層 × 10：展開後 10^10 個葉值；parse 只建 10 個陣列。不展開的證據是下面的共用斷言；
    // 時間只設防卡死的寬上限（本機約 1 ms，若展開則永遠跑不完）。
    let bomb = 'l0: &l0 ["x","x","x","x","x","x","x","x","x","x"]\n'
    for (let i = 1; i < 10; i++) bomb += `l${i}: &l${i} [${Array(10).fill(`*l${i - 1}`).join(',')}]\n`
    const t0 = performance.now()
    const r = parsed(bomb)
    expect(performance.now() - t0).toBeLessThan(20_000)
    const v = r.value as Record<string, unknown[]>
    expect(v.l1![0]).toBe(v.l0)
    expect(v.l9![3]).toBe(v.l8)
    // 預覽／下載被拒的行為見 normalize.test.ts、convert.test.ts「展開預算」
  })

  it('同一 anchor 被引用 100、10,000 次照常解析（不再有 yaml maxAliasCount 的 100 次限制）', () => {
    const refs = (n: number): string => {
      let s = 'e: &e {description: x}\n'
      for (let i = 0; i < n; i++) s += `k${i}: *e\n`
      return s
    }
    for (const n of [99, 100, 10_000]) {
      const r = parsed(refs(n))
      const o = r.value as Record<string, unknown>
      expect(Object.keys(o)).toHaveLength(n + 1)
      expect(o[`k${n - 1}`]).toBe(o.e)
    }
  })

  it('DAG 共用：每個 alias 拿到同一個物件（preview 與 convert）', () => {
    const t = 'e: &e {d: x}\nk: [*e, *e]\nm: {a: *e}\n'
    const p = parsed(t).value as { e: object; k: object[]; m: { a: object } }
    expect(p.k[0]).toBe(p.e)
    expect(p.k[1]).toBe(p.e)
    expect(p.m.a).toBe(p.e)
    const c = parsed(t, 'convert').value as Map<string, unknown>
    expect((c.get('k') as unknown[])[1]).toBe(c.get('e'))
  })

  it('重複定義的 anchor：alias 取最近一次定義；集合內部重新定義者，集合結束時 anchor 指回集合（js-yaml／Swagger 實測）', () => {
    expect(parsed('a: &x 1\nb: *x\nc: &x 2\nd: *x\n').value).toEqual({ a: 1, b: 1, c: 2, d: 2 })
    // 集合內部重新定義：集合內的 alias 取內層定義；集合結束後 anchor 重新指回集合本身
    // （YAML 規格會讓 b 取內層的 1；js-yaml 在集合讀完後再登記一次外層 anchor。golden
    // alias-redef-inside-flow／-block／-seq／-nested 以 Swagger UI 實測釘住）
    const flow = parsed('a: &x [&x 1, *x]\nb: *x\n').value as Record<string, unknown>
    expect(flow).toEqual({ a: [1, 1], b: [1, 1] })
    expect(flow.b).toBe(flow.a)
    expect(parsed('c: &x\n  p: &x 1\n  q: *x\nd: *x\n').value).toEqual({ c: { p: 1, q: 1 }, d: { p: 1, q: 1 } })
    const conv = parsed('c: &x\n  - &x 1\n  - *x\nd: *x\ne: &x 2\nf: *x\n', 'convert').value as Map<string, unknown>
    expect(conv.get('d')).toBe(conv.get('c'))
    expect(conv.get('f')).toBe(2)
    // 巢狀兩層同名：內層集合結束時指回內層，外層結束時再指回外層
    const nested = parsed('a: &x [&x [&x 1, *x], *x]\nb: *x\n').value as Record<string, unknown[]>
    expect(nested.a![1]).toBe(nested.a![0])
    expect(nested.b).toBe(nested.a)
    const c = parsed('a: &x {p: 1}\nb: *x\nc: &x {q: 2}\nd: *x\n', 'convert').value as Map<string, unknown>
    expect(c.get('b')).toBe(c.get('a'))
    expect(c.get('d')).toBe(c.get('c'))
    expect(c.get('b')).not.toBe(c.get('d'))
  })

  it('自參照 anchor 產生循環物件（由 normalize 擋下，parse 本身照常回傳）', () => {
    const r = parsed('a: &x\n  b: *x\n')
    const a = (r.value as Record<string, Record<string, unknown>>).a!
    expect(a.b).toBe(a)
    const c = parsed('a: &x [1, *x]\n', 'convert').value as Map<string, unknown[]>
    expect(c.get('a')![1]).toBe(c.get('a'))
  })

  it('未定義的 alias → syntax-error（帶位置）', () => {
    const r = rejected('a: 1\nb: *nope\n')
    expect(r.kind).toBe('syntax-error')
    const d = r.diagnostics[0]!
    expect(d.message).toContain('*nope')
    expect([d.from, d.line, d.col]).toEqual([8, 2, 4])
  })

  it('前向參照（anchor 定義在 alias 之後）→ syntax-error（帶位置）', () => {
    const r = rejected('a: *x\nb: &x 1\n')
    expect(r.kind).toBe('syntax-error')
    expect([r.diagnostics[0]!.from, r.diagnostics[0]!.line]).toEqual([3, 1])
  })

  it('alias 當鍵：取 anchor 的純量值字串化；集合 anchor 當鍵 → syntax-error', () => {
    expect(parsed('a: &k foo\n*k : 1\n').value).toEqual({ a: 'foo', foo: 1 })
    expect(rejected('a: &k [1]\n*k : 1\n').kind).toBe('syntax-error')
  })

  it('帶 anchor 的 null 鍵：鍵字串化為 "null"，alias 拿到 null 值（js-yaml 的 anchorMap 存 null）', () => {
    expect(parsed('&k ~: 1\nb: *k\n').value).toEqual({ null: 1, b: null })
  })
})

describe('版本偵測：頂層 openapi／swagger 的原文字面', () => {
  it('openapi: 3.0 與 3.1 可區分（值雖為數字 3 / 3.1）', () => {
    expect(parsed('openapi: 3.0\n').version).toEqual({ field: 'openapi', raw: '3.0' })
    expect(parsed('openapi: 3.1\n').version).toEqual({ field: 'openapi', raw: '3.1' })
    expect((parsed('openapi: 3.0\n').value as Record<string, unknown>).openapi).toBe(3)
  })

  it('引號去除：openapi: "3.0.0"、swagger: \'2.0\'', () => {
    expect(parsed('openapi: "3.0.0"\n').version).toEqual({ field: 'openapi', raw: '3.0.0' })
    expect(parsed("swagger: '2.0'\n").version).toEqual({ field: 'swagger', raw: '2.0' })
    expect(parsed('swagger: 2.0\n').version).toEqual({ field: 'swagger', raw: '2.0' })
  })

  it('JSON 來源由 token 掃描取原文（數字不經 Number）', () => {
    expect(parsed('{"openapi": 3.0}').version).toEqual({ field: 'openapi', raw: '3.0' })
    expect(parsed('{"info": {"openapi": "x"}, "swagger": "2.0"}').version).toEqual({ field: 'swagger', raw: '2.0' })
    expect(parsed('{"openapi": "3.1.0"}').version).toEqual({ field: 'openapi', raw: '3.1.0' })
  })

  it('巢狀的 openapi 不算；缺欄位 → null', () => {
    expect(parsed('info:\n  openapi: 3.0.0\n').version).toBeNull()
    expect(parsed('{"a": {"openapi": "3.0.0"}}').version).toBeNull()
  })

  it('兩者並存時取 openapi', () => {
    expect(parsed('swagger: "2.0"\nopenapi: 3.0.3\n').version).toEqual({ field: 'openapi', raw: '3.0.3' })
  })
})

describe('大整數（R5）', () => {
  it('YAML：Scalar.source 取原文位數與位置；值維持（失真的）number', () => {
    const t = 'a: 1\nmax: 9223372036854775807\nneg: -9223372036854775808\nhex: 0x7FFFFFFFFFFFFFFF\nok: 9007199254740991\nq: "9223372036854775807"\n'
    const r = parsed(t)
    expect(r.unsafeIntegers.map((s) => [s.pointer, s.raw])).toEqual([
      ['/max', '9223372036854775807'],
      ['/neg', '-9223372036854775808'],
      ['/hex', '0x7FFFFFFFFFFFFFFF'],
    ])
    const s0 = r.unsafeIntegers[0]!
    expect(s0.from).toBe(t.indexOf('9223372036854775807'))
    expect(s0.to).toBe(s0.from + 19)
    expect(s0.line).toBe(2)
    expect(s0.col).toBe(6)
    const o = r.value as Record<string, unknown>
    expect(o.max).toBe(9223372036854775807)
    expect(o.q).toBe('9223372036854775807')
  })

  it('YAML：JSON Pointer 跳脫 ~ 與 /，陣列用索引', () => {
    const r = parsed('paths:\n  /a~b:\n    x: [1, 12345678901234567890]\n')
    expect(r.unsafeIntegers.map((s) => s.pointer)).toEqual(['/paths/~1a~0b/x/1'])
  })

  it('JSON：token 掃描取原文位數與位置', () => {
    const t = '{"a": 1,\n "b": [9007199254740993, -12345678901234567890, 1.5e300, 9007199254740991]}'
    const r = parsed(t)
    expect(r.unsafeIntegers.map((s) => [s.pointer, s.raw, s.line])).toEqual([
      ['/b/0', '9007199254740993', 2],
      ['/b/1', '-12345678901234567890', 2],
    ])
    expect(r.unsafeIntegers[0]!.from).toBe(t.indexOf('9007199254740993'))
    expect(r.unsafeIntegers[0]!.col).toBe(8)
    expect((r.value as { b: unknown[] }).b[0]).toBe(9007199254740992)
  })

  it('JSON：溢位數字依 js-yaml 讀成字串（1e400、400 位整數）', () => {
    const huge = '1' + '0'.repeat(400)
    const r = parsed(`{"a": 1e400, "b": ${huge}, "c": -1E+400}`)
    expect(r.value).toEqual({ a: '1e400', b: huge, c: '-1E+400' })
    expect(r.unsafeIntegers).toEqual([])
  })

  it('convert 模式：不安全整數成為 RawInt（十進位精確位數）', () => {
    const y = parsed('a: 9223372036854775807\nb: 0x7FFFFFFFFFFFFFFF\nc: +12345678901234567890\nd: 5\n', 'convert').value as Map<string, unknown>
    expect(y.get('a')).toEqual(new RawInt('9223372036854775807', 9223372036854775807, '9223372036854775807'))
    expect((y.get('b') as RawInt).digits).toBe('9223372036854775807')
    expect((y.get('c') as RawInt).digits).toBe('12345678901234567890')
    expect(y.get('d')).toBe(5)
    const j = parsed('{"a": -9223372036854775808, "b": 1}', 'convert').value as Map<string, unknown>
    expect((j.get('a') as RawInt).digits).toBe('-9223372036854775808')
    expect(j.get('b')).toBe(1)
  })

  it('convert 模式：JSON 溢位數字成為 RawNumber（保留原文字面，供 JSON→YAML 不加引號輸出）', () => {
    const huge = '1' + '0'.repeat(400)
    const j = parsed(`{"a": 1e400, "b": [${huge}], "c": -1E+400}`, 'convert')
    const m = j.value as Map<string, unknown>
    expect(m.get('a')).toEqual(new RawNumber('1e400'))
    expect((m.get('b') as unknown[])[0]).toEqual(new RawNumber(huge))
    expect(m.get('c')).toEqual(new RawNumber('-1E+400'))
    expect(j.unsafeIntegers).toEqual([])
    // YAML 來源：js-yaml 規則下本來就是字串（純量原文），不產生 RawNumber
    expect((parsed('a: 1e400\n', 'convert').value as Map<string, unknown>).get('a')).toBe('1e400')
  })
})

describe('原文字面 raw 的截斷（T3.0，review N3：內嵌使用者內容一律截斷）', () => {
  const MAX = RAW_LITERAL_MAX_UNITS
  const ELLIPSIS = String.fromCharCode(0x2026)

  it('YAML 前導零大整數：site.raw 截為前 MAX 個 unit＋「…」；convert 的 RawInt 仍是完整精確位數', () => {
    const lit = '0'.repeat(1_000_000) + '9223372036854775807'
    const t = `openapi: 3.0.0\nmax: ${lit}\n`
    const r = parsed(t)
    expect(r.unsafeIntegers).toHaveLength(1)
    const raw = r.unsafeIntegers[0]!.raw
    expect(raw).toBe('0'.repeat(MAX) + ELLIPSIS)
    // 位置仍指向完整原文
    expect(r.unsafeIntegers[0]!.to - r.unsafeIntegers[0]!.from).toBe(lit.length)
    // R5：下載轉換的位數來源是 RawInt，不受顯示截斷影響
    const c = (parsed(t, 'convert').value as Map<string, unknown>).get('max') as RawInt
    expect(c.digits).toBe('9223372036854775807')
    expect(c.source).toBe(lit)
  })

  it('JSON 最長的有限整數字面（-＋309 位）完整保留；恰 MAX 不截', () => {
    const lit = '-1' + '0'.repeat(308)
    expect(lit.length).toBeLessThanOrEqual(MAX)
    const r = parsed(`{"openapi": "3.0.0", "n": ${lit}}`)
    expect(r.unsafeIntegers.map((s) => s.raw)).toEqual([lit])
    const atMax = `${'0'.repeat(MAX - 19)}9223372036854775807`
    expect(parsed(`openapi: 3.0.0\nn: ${atMax}\n`).unsafeIntegers[0]!.raw).toBe(atMax)
    expect(parsed(`openapi: 3.0.0\nn: 0${atMax}\n`).unsafeIntegers[0]!.raw).toBe(`0${atMax}`.slice(0, MAX) + ELLIPSIS)
  })

  it('超長版本字串（YAML 與 JSON）：version.raw 截斷；仍判定為有版本', () => {
    const long = '3.' + '1'.repeat(1_000_000)
    for (const t of [`openapi: "${long}"\n`, `{"openapi": "${long}"}`, `swagger: ${long}\n`]) {
      const v = parsed(t).version
      expect(v, t.slice(0, 12)).not.toBeNull()
      expect(v!.raw).toBe(long.slice(0, MAX) + ELLIPSIS)
    }
    // 短版本不受影響
    expect(parsed('openapi: 3.1.0\n').version).toEqual({ field: 'openapi', raw: '3.1.0' })
  })

  it('截點落在 surrogate pair 中間 → 少取 1 個 unit，不產生孤立代理', () => {
    const smile = String.fromCharCode(0xd83d, 0xde00)
    const long = 'a'.repeat(MAX - 1) + smile + 'b'.repeat(100)
    for (const t of [`openapi: "${long}"\n`, `{"openapi": "${long}"}`]) {
      const raw = parsed(t).version!.raw
      expect(raw).toBe('a'.repeat(MAX - 1) + ELLIPSIS)
      expect(raw.charCodeAt(raw.length - 2)).toBe(0x61)
    }
  })
})

/** 位點 pointer 截斷（修復批 F2／F7）。 */
describe('pointer 截斷：truncatePointer／pointerTail', () => {
  const ELLIPSIS = String.fromCharCode(0x2026)

  it('不超過上限原樣；超過則「…」＋尾段，總長恰為上限', () => {
    expect(POINTER_MAX_UNITS).toBe(200)
    const p200 = '/' + 'a'.repeat(199)
    expect(truncatePointer(p200)).toBe(p200)
    const p201 = '/' + 'b' + 'a'.repeat(199)
    const t = truncatePointer(p201)
    expect(t).toHaveLength(200)
    expect(t).toBe(ELLIPSIS + 'a'.repeat(199))
    expect(truncatePointer('/abcdef', 4)).toBe(ELLIPSIS + 'def')
    expect(truncatePointer('')).toBe('')
  })

  it('不切開 surrogate pair（切點落在低代理時多丟 1 個 unit）', () => {
    const emoji = String.fromCodePoint(0x1f600)
    // '/x' + emoji + 'abc'：上限 5 → 尾段 4 個 unit 會從 emoji 的低代理開始 → 改從 'abc' 開始
    const t = truncatePointer('/x' + emoji + 'abc', 5)
    expect(t).toBe(ELLIPSIS + 'abc')
    expect(truncatePointer('/x' + emoji + 'abc', 6)).toBe(ELLIPSIS + emoji + 'abc')
  })

  it('pointerTail（由葉往根、不建完整字串）≡ truncatePointer(jsonPointer(segments))', () => {
    const emoji = String.fromCodePoint(0x1f600)
    const corpus: string[][] = [
      [],
      [''],
      ['a', 'b~c', 'd/e'],
      ['x'.repeat(300)],
      ['x'.repeat(150), 'y'.repeat(60)],
      ['~'.repeat(150), '/'.repeat(30)],
      ['k', emoji.repeat(120)],
      [emoji.repeat(150), 'z'],
      Array.from({ length: 400 }, () => ''),
      Array.from({ length: 80 }, (_, i) => String(i)),
    ]
    for (const segs of corpus) {
      for (const max of [4, 5, 6, 199, 200, 201]) {
        expect(pointerTail([...segs].reverse(), max), JSON.stringify([segs.length, max])).toBe(truncatePointer(jsonPointer(segs), max))
      }
    }
  })
})

/** R5 位點清單上限（修復批 F2）。 */
describe('位點清單上限（SITE_LIST_MAX）與 pointer 截斷', () => {
  const BIG = '9007199254740993'
  /** 鍵頭：超過 1024 字元的 implicit key 是 YAML 語法錯誤，長鍵改用顯式鍵 `? `。 */
  const head = (key: string): string => (key.length > 1000 ? `? ${key}\n:\n` : `${key}:\n`)
  const yamlBig = (n: number, key = 'k'): string => {
    let s = head(key)
    for (let i = 0; i < n; i++) s += `  n${i}: ${BIG}\n`
    return s
  }
  const jsonBig = (n: number, key = 'k'): string =>
    `{${JSON.stringify(key)}: {` + Array.from({ length: n }, (_, i) => `"n${i}": ${BIG}`).join(', ') + '}}'

  it('YAML 1,000 筆大整數：清單 100 筆（文件順序的前 100 筆）、總數 1000', () => {
    expect(SITE_LIST_MAX).toBe(100)
    for (const mode of ['preview', 'convert'] as const) {
      const r = parsed(yamlBig(1000), mode)
      expect(r.unsafeIntegers).toHaveLength(100)
      expect(r.unsafeIntegerTotal).toBe(1000)
      expect(r.unsafeIntegers[0]!.pointer).toBe('/k/n0')
      expect(r.unsafeIntegers[99]!.pointer).toBe('/k/n99')
    }
    // convert 模式：超過上限的也都是 RawInt（只有清單受限，值不受影響）
    const m = (parsed(yamlBig(1000), 'convert').value as Map<string, Map<string, unknown>>).get('k')!
    expect(m.get('n999')).toBeInstanceOf(RawInt)
  })

  it('JSON 1,000 筆大整數：清單 100 筆、總數 1000', () => {
    for (const mode of ['preview', 'convert'] as const) {
      const r = parsed(jsonBig(1000), mode)
      expect(r.unsafeIntegers).toHaveLength(100)
      expect(r.unsafeIntegerTotal).toBe(1000)
      expect(r.unsafeIntegers[99]!.pointer).toBe('/k/n99')
    }
  })

  it('剛好 100 筆：清單 100、總數 100；沒有大整數：總數 0', () => {
    const r = parsed(yamlBig(100))
    expect(r.unsafeIntegers).toHaveLength(100)
    expect(r.unsafeIntegerTotal).toBe(100)
    expect(parsed('a: 1\n').unsafeIntegerTotal).toBe(0)
    expect(parsed('{"a": 1}').unsafeIntegerTotal).toBe(0)
  })

  it('非有限數位點同樣只保留前 100 筆', () => {
    let s = 'k:\n'
    for (let i = 0; i < 300; i++) s += `  n${i}: .nan\n`
    expect(parsed(s).nonFinite).toHaveLength(100)
  })

  it('長鍵下的位點 pointer 截斷為「…」＋尾段（YAML 與 JSON）', () => {
    const key = 'K'.repeat(5000)
    for (const text of [yamlBig(3, key), jsonBig(3, key)]) {
      const r = parsed(text)
      const p = r.unsafeIntegers[2]!.pointer
      expect(p).toHaveLength(POINTER_MAX_UNITS)
      expect(p.startsWith(String.fromCharCode(0x2026))).toBe(true)
      expect(p.endsWith('KKK/n2')).toBe(true)
    }
    let s = `${head(key)}  a: .inf\n`
    expect(parsed(s).nonFinite[0]!.pointer).toHaveLength(POINTER_MAX_UNITS)
    s = `${head(key)}  a: 1\n`
    expect(parsed(s).nonFinite).toEqual([])
  })
})

/** 修復批 F7：診斷訊息內嵌的使用者內容一律截斷；堆疊溢位跨引擎判定。 */
describe('診斷訊息截斷與堆疊溢位判定（F7）', () => {
  const LONG = 'Q'.repeat(5000)
  const maxLen = (r: Exclude<ParseResult, { kind: 'parsed' }>): number => Math.max(...r.diagnostics.map((d) => d.message.length))

  it('未定義 alias 的名稱截斷', () => {
    const r = rejected(`a: *${LONG}\n`)
    expect(r.kind).toBe('syntax-error')
    expect(r.diagnostics[0]!.message).toContain('找不到別名')
    expect(maxLen(r)).toBeLessThan(150)
  })

  it('截斷不切開 surrogate pair（切點落在高代理時少取 1 個 unit）', () => {
    const emoji = String.fromCodePoint(0x1f600)
    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        if (c >= 0xd800 && c <= 0xdbff) {
          const n = s.charCodeAt(i + 1)
          if (!(n >= 0xdc00 && n <= 0xdfff)) return true
          i++
        } else if (c >= 0xdc00 && c <= 0xdfff) return true
      }
      return false
    }
    // alias 名稱上限 60：59 個 a＋emoji（第 60、61 個 unit）→ 切點在高代理之後
    const name = 'a'.repeat(59) + emoji + 'tail'
    const r = rejected(`x: *${name}\n`)
    expect(r.diagnostics[0]!.message).toContain('a'.repeat(59) + String.fromCharCode(0x2026))
    expect(hasLoneSurrogate(r.diagnostics[0]!.message)).toBe(false)
    // 同樣形狀的標籤與重複鍵
    for (const t of [`x: !${name} 1\n`, `${name}x: 1\n${name}x: 2\n`]) {
      const rr = rejected(t)
      for (const d of rr.diagnostics) expect(hasLoneSurrogate(d.message), t.slice(0, 8)).toBe(false)
    }
  })

  it('不支援的標籤截斷', () => {
    const r = rejected(`a: !${LONG} x\n`)
    expect(r.kind).toBe('syntax-error')
    expect(maxLen(r)).toBeLessThan(150)
    const r2 = rejected(`a: !!${LONG} x\n`)
    expect(maxLen(r2)).toBeLessThan(150)
  })

  it('深度超限訊息內的 pointer 截斷（YAML 與 JSON）', () => {
    const key = 'K'.repeat(5000)
    const yamlDeep = `? ${key}\n: ` + '['.repeat(120) + ']'.repeat(120) + '\n'
    const jsonDeep = `{"${key}": ` + '['.repeat(120) + ']'.repeat(120) + '}'
    for (const t of [yamlDeep, jsonDeep]) {
      const r = rejected(t)
      expect(r.kind).toBe('normalize-rejected')
      expect(r.diagnostics[0]!.message).toContain('巢狀層數超過')
      expect(maxLen(r)).toBeLessThan(300)
    }
  })

  it('yaml 函式庫訊息也有長度上限（UNEXPECTED_TOKEN 等會夾帶原文）', () => {
    for (const t of [`a: |${LONG}\n  x\n`, `a: >${LONG}\n  x\n`]) {
      const r = rejected(t)
      expect(r.kind).toBe('syntax-error')
      expect(r.diagnostics[0]!.message).toContain('QQQ')
      expect(maxLen(r)).toBeLessThanOrEqual(201)
    }
  })

  it('isStackOverflow：RangeError（V8／JSC）與 name 為 InternalError 的錯誤（Firefox）', () => {
    expect(isStackOverflow(new RangeError('Maximum call stack size exceeded'))).toBe(true)
    const ff = new Error('too much recursion')
    ff.name = 'InternalError'
    expect(isStackOverflow(ff)).toBe(true)
    expect(isStackOverflow(new Error('x'))).toBe(false)
    expect(isStackOverflow(new TypeError('x'))).toBe(false)
    expect(isStackOverflow({ name: 'InternalError' })).toBe(false)
    expect(isStackOverflow('InternalError')).toBe(false)
  })
})

describe('BOM／CRLF／surrogate pair 位置（UTF-16 code unit，相對原文）', () => {
  it('YAML 開頭 BOM：可解析，位置含 BOM 的 1 個 unit', () => {
    const r = parsed('\uFEFFa: 9223372036854775807\n')
    expect(r.value).toEqual({ a: 9223372036854775807 })
    expect(r.unsafeIntegers[0]!.from).toBe(4)
    expect(r.unsafeIntegers[0]!.col).toBe(5)
  })

  it('JSON 開頭 BOM：JSON.parse 不收 BOM，去掉後解析，位置仍相對原文', () => {
    const r = parsed('\uFEFF{"a": 9223372036854775807}')
    expect(r.source).toBe('json')
    expect(r.unsafeIntegers[0]!.from).toBe(7)
    expect(r.unsafeIntegers[0]!.col).toBe(8)
    const e = rejected('\uFEFF{"a": ]}')
    expect(e.source).toBe('json')
    expect(e.diagnostics[0]!.from).toBe(7)
  })

  it('CRLF：YAML 與 JSON 皆以 \\n 換行計行', () => {
    const y = parsed('a: 1\r\nb: 9223372036854775807\r\n')
    expect(y.unsafeIntegers[0]!.line).toBe(2)
    expect(y.unsafeIntegers[0]!.col).toBe(4)
    expect(y.unsafeIntegers[0]!.from).toBe(9)
    const j = rejected('{\r\n"a": 1,\r\n"a": 2}')
    expect(j.diagnostics[0]!.line).toBe(3)
    expect(j.diagnostics[0]!.col).toBe(1)
    expect(j.diagnostics[0]!.from).toBe(12)
  })

  it('surrogate pair 佔 2 個 unit', () => {
    const y = parsed('a: "\u{1F600}\u{1F600}"\nb: 9223372036854775807\n')
    expect(y.unsafeIntegers[0]!.from).toBe(13)
    expect(y.unsafeIntegers[0]!.col).toBe(4)
    const yErr = rejected('a: "\u{1F600}"\nb: [\n')
    expect(yErr.diagnostics[0]!.line).toBe(3)
    const j = parsed('{"\u{1F600}": 9223372036854775807}')
    expect(j.unsafeIntegers[0]!.from).toBe(7)
    expect(j.unsafeIntegers[0]!.col).toBe(8)
    expect(j.unsafeIntegers[0]!.pointer).toBe('/\u{1F600}')
  })
})

describe('%TAG 指示詞長度上限（修復批 G1：yaml 記憶體放大）', () => {
  const tagLine = (len: number): string => {
    const head = '%TAG !e! tag:x,2000:'
    return head + 'p'.repeat(len - head.length)
  }
  const doc = (line: string, nodes = 3, eol = '\n'): string =>
    [line, '---', 'openapi: 3.0.0', 'a:', ...Array.from({ length: nodes }, () => '- !e!a 1')].join(eol) + eol

  it('上限為 256；恰等於上限照常交給 yaml，超過 1 即在解析前拒絕並指向該行', () => {
    expect(TAG_DIRECTIVE_MAX).toBe(256)
    // 未知標籤本身就是 syntax-error（本工具不支援自訂標籤）——這裡只確認不是長度拒絕
    const ok = rejected(doc(tagLine(256)))
    expect(ok.diagnostics.some((d) => d.message.includes('%TAG 指示詞過長'))).toBe(false)
    const r = rejected(doc(tagLine(257)))
    expect(r.kind).toBe('syntax-error')
    expect(r.source).toBe('yaml')
    expect(r.diagnostics).toHaveLength(1)
    expect(r.diagnostics[0]!.message).toBe('%TAG 指示詞過長（超過 256 字元），不支援。')
    expect(r.diagnostics[0]!.line).toBe(1)
    expect(r.diagnostics[0]!.col).toBe(1)
  })

  it('CRLF 不計入行長；BOM 開頭、非首行的 %TAG 也檢查；短 %TAG 不受影響', () => {
    expect(rejected(doc(tagLine(256), 3, '\r\n')).diagnostics.some((d) => d.message.includes('過長'))).toBe(false)
    const bom = String.fromCharCode(0xfeff)
    expect(rejected(bom + doc(tagLine(300))).diagnostics[0]!.message).toContain('%TAG 指示詞過長')
    const second = '%YAML 1.2\n' + doc(tagLine(300))
    const r = rejected(second)
    expect(r.diagnostics[0]!.line).toBe(2)
    expect(parse('%TAG !e! tag:yaml.org,2002:\n---\nopenapi: 3.0.0\na: !e!str 1\n').kind).toBe('parsed')
  })

  it('任何一行開頭的 BOM 都不能讓 %TAG 躲過檢查（yaml 在文件外的每一行都會剝掉一個 BOM）', () => {
    const bom = String.fromCharCode(0xfeff)
    for (const [lead, line, eol] of [
      ['\n', 2, '\n'],
      ['# c\n', 2, '\n'],
      ['# c\r\n', 2, '\r\n'],
      ['%YAML 1.2\n', 2, '\n'],
      ['openapi: 3.0.0\n...\n', 3, '\n'],
    ] as const) {
      const r = rejected(lead + bom + doc(tagLine(300), 3, eol))
      expect(r.diagnostics, JSON.stringify(lead)).toHaveLength(1)
      expect(r.diagnostics[0]!.message).toBe('%TAG 指示詞過長（超過 256 字元），不支援。')
      expect(r.diagnostics[0]!.line).toBe(line)
    }
    // BOM 本身不計入行長
    const atLimit = rejected('\n' + bom + doc(tagLine(256)))
    expect(atLimit.diagnostics.some((d) => d.message.includes('過長'))).toBe(false)
  })

  it('長前綴 × 大量節點：在交給 yaml 之前就拒絕（不吃記憶體、不花時間）', () => {
    const t = doc('%TAG !e! tag:x,2000:' + 'p'.repeat(200_000), 22_000)
    const t0 = performance.now()
    const r = rejected(t)
    expect(r.diagnostics[0]!.message).toContain('%TAG 指示詞過長')
    // 修復前 yaml 會佔用約 800 MB、1 秒以上；拒絕路徑只掃一遍文字
    expect(performance.now() - t0).toBeLessThan(500)
  })
})

describe('深度守衛（遞迴前先擋）', () => {
  const nestJson = (n: number): string => '{"a":'.repeat(n) + '1' + '}'.repeat(n)
  it('JSON 98 層通過、99 層 normalize-rejected（token 掃描，未遞迴）', () => {
    expect(parse(nestJson(98)).kind).toBe('parsed')
    const r = rejected(nestJson(99))
    expect(r.kind).toBe('normalize-rejected')
    expect(r.diagnostics[0]!.from).toBe(98 * 5)
  })

  it('JSON 深度 100000 也不擲錯', () => {
    expect(rejected(nestJson(100_000)).kind).toBe('normalize-rejected')
  })

  // yaml 在組裝集合時自行接住堆疊溢位、記成 RESOURCE_EXHAUSTION（不擲錯）；一律轉成超深訊息，
  // 不顯示引擎原文（修復批 G2）。四種形狀、跨過函式庫溢位門檻（block 約 2,000、flow 序列約 1,000 層）。
  const deepCases: Array<[string, string]> = [
    ['flow 序列 100000 層', 'a: ' + '['.repeat(100_000) + ']'.repeat(100_000) + '\n'],
    ['flow 映射 20000 層', 'a: ' + '{b: '.repeat(20_000) + '1' + '}'.repeat(20_000) + '\n'],
    ['block 序列 5000 層', Array.from({ length: 5_000 }, (_, i) => ' '.repeat(i) + '-').join('\n') + ' 1\n'],
    ['block 映射 5000 層', Array.from({ length: 5_000 }, (_, i) => ' '.repeat(i) + 'k:').join('\n') + ' 1\n'],
  ]
  it.each(deepCases)('YAML %s：函式庫堆疊溢位轉成 normalize-rejected＋超深訊息', (_name, t) => {
    const r = rejected(t)
    expect(r.kind).toBe('normalize-rejected')
    expect(r.source).toBe('yaml')
    expect(r.diagnostics).toHaveLength(1)
    expect(r.diagnostics[0]!.message).toMatch(/^巢狀層數超過 98 層/)
    expect(r.diagnostics[0]!.message).not.toMatch(/call stack|recursion/i)
  })

  it('`{` 開頭、非嚴格 JSON 的超深結構：函式庫溢位視同 yaml 失敗，走第 4 步 JSON 來源', () => {
    const r = rejected('{"a": ' + '['.repeat(100_000) + ']'.repeat(100_000) + ',}')
    expect(r.source).toBe('json')
  })
})

/**
 * 規模比檢查（取代牆鐘門檻；CI 機器比開發機慢 3–5 倍也不影響）：同一工作在 n 與 8n 的耗時比。
 * 線性 ≈ 8、平方 ≈ 64。先以小尺寸熱身一次，之後小／大交錯量測、各取最小值（濾掉 GC／JIT
 * 尖峰）；第 2 輪起比值低於門檻即通過，最多 4 輪。另有極寬的絕對上限只防卡死。
 *
 * T3.0（降低 CI 抖動）：原為 n→4n、門檻 8——線性實測可到 5.7、平方 12–14，兩邊餘裕都只有約
 * 1.4 倍。改 n→8n 拉開兩者（2026-12-17 本機 node 24：線性 6.0–9.1、暫時把 yamlOptions 改回
 * `uniqueKeys: true` 的平方路徑 56–64），門檻 22 ≈ 幾何平均，兩邊各約 2.4 倍餘裕。
 */
const SCALE = 8
const SCALE_RATIO_MAX = 22
const SCALE_MAX_ROUNDS = 4
const HANG_GUARD_MS = 20_000
function scalingRatio(make: (n: number) => string, run: (text: string) => void, n: number): { small: number; large: number; ratio: number } {
  const small = make(n)
  const large = make(n * SCALE)
  const time = (t: string): number => {
    const t0 = performance.now()
    run(t)
    return performance.now() - t0
  }
  time(small)
  let s = Infinity
  let l = Infinity
  for (let round = 1; round <= SCALE_MAX_ROUNDS; round++) {
    s = Math.min(s, time(small))
    l = Math.min(l, time(large))
    if (round >= 2 && l / s < SCALE_RATIO_MAX) break
  }
  return { small: s, large: l, ratio: l / s }
}

describe('效能回歸：規模比（線性；原本的 O(N²) 路徑在 n→8n 時耗時約 ×56–64）', () => {
  // 本機（Ryzen 9 7940H）5,000 → 40,000：線性路徑比值 6.0–9.1，各輪約 40–600 ms；
  // 平方路徑（yaml uniqueKeys:true；yaml toJS 的 alias 解析同屬 O(N²)）比值 56–64（40,000 時 12–16 s）。
  const N = 5_000
  const block = (n: number): string => {
    let s = ''
    for (let i = 0; i < n; i++) s += `k${i}: v\n`
    return s
  }
  const flow = (n: number): string => '{' + Array.from({ length: n }, (_, i) => `k${i}: v`).join(', ') + '}\n'
  const same = (n: number): string => 'e: &e {d: x}\nk:\n' + '  - *e\n'.repeat(n)
  const distinct = (n: number): string => {
    let s = 'k:\n'
    for (let i = 0; i < n / 2; i++) s += `  - &a${i} x${i}\n  - *a${i}\n`
    return s
  }
  const expectLinear = (make: (n: number) => string, mode: 'preview' | 'convert'): void => {
    let last: ParseResult | undefined
    const r = scalingRatio(make, (t) => (last = parse(t, mode)), N)
    expect(last!.kind).toBe('parsed')
    expect(r.large, 'hang guard').toBeLessThan(HANG_GUARD_MS)
    expect(r.ratio, `n=${N}: ${r.small.toFixed(0)} ms, ${SCALE}n: ${r.large.toFixed(0)} ms`).toBeLessThan(SCALE_RATIO_MAX)
  }

  it('單一映射的大量鍵（block 與 flow；yaml 的重複鍵檢查是平方級）', { timeout: 120_000 }, () => {
    expectLinear(block, 'preview')
    expectLinear(flow, 'preview')
  })

  it('大量 alias：同一 anchor（yaml toJS 的 alias 解析是平方級）', { timeout: 120_000 }, () => {
    expectLinear(same, 'preview')
    expectLinear(same, 'convert')
  })

  it('大量 alias：各自不同的 anchor', { timeout: 120_000 }, () => {
    expectLinear(distinct, 'preview')
    expectLinear(distinct, 'convert')
  })
})
