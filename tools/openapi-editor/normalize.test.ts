// @vitest-environment node
/**
 * T1.2（(internal design doc) r4〈模組切分〉normalize.ts、R11、R14；TASKS.md T1.2）：
 * - `normalize()` 單元：迭代走訪、深度上限 98、循環、非有限數降級、不支援型別、自有屬性。
 * - `analyze()`（pipeline.ts：parse → normalize）對 M1 golden：
 *   `__fixtures__/golden/swagger-oracle.json` 由瀏覽器實跑 Swagger UI 5.34.1
 *   `specActions.parseToJson(原文)` 產生（U10：本工具輸出 ≡ Swagger UI 解析結果）。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { jsonStringLength, normalize } from './normalize.js'
import { analyze, analyzeAndConvert } from './pipeline.js'
import { parse, RawInt } from './parse.js'
import {
  EXPANSION_MAX_NODES,
  EXPANSION_MAX_OUTPUT_UNITS,
  INPUT_MAX_UNITS,
  NORMALIZE_MAX_CONTAINER_DEPTH,
  POINTER_MAX_UNITS,
  SITE_LIST_MAX,
  type ParseOutcome,
} from './types.js'

type Renderable = Extract<ParseOutcome, { specJson: string }>

function renderable(o: ParseOutcome): Renderable {
  if (!('specJson' in o)) throw new Error(`expected renderable, got ${o.kind}: ${JSON.stringify('diagnostics' in o ? o.diagnostics : o)}`)
  return o
}

const nestObj = (n: number): unknown => {
  let v: unknown = 1
  for (let i = 0; i < n; i++) v = { a: v }
  return v
}
const nestArr = (n: number): unknown => {
  let v: unknown = 1
  for (let i = 0; i < n; i++) v = [v]
  return v
}
/** oracle-run.mjs 的 block YAML 產生器（n 層 mapping）。 */
const blockYamlObj = (n: number): string => {
  let s = ''
  for (let i = 0; i < n; i++) s += '  '.repeat(i) + 'a:' + (i === n - 1 ? ' 1' : '') + '\n'
  return s
}

describe('normalize：輸出與型別', () => {
  it('輸出為 JSON.stringify 字串（R11），不安全整數維持 number（U10）', () => {
    const r = normalize({ a: 9223372036854775807, b: [1, 'x', null, true], c: {} })
    expect(r).toEqual({ ok: true, json: '{"a":9223372036854776000,"b":[1,"x",null,true],"c":{}}', degraded: [] })
  })

  it('__proto__／constructor 自有資料屬性照樣輸出，且不經 setter', () => {
    const o = JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}') as object
    const r = normalize(o)
    expect(r.ok && r.json).toBe('{"__proto__":{"x":1},"constructor":2}')
  })

  it('null 原型物件可接受；非可列舉與 symbol 鍵不輸出', () => {
    const o = Object.create(null) as Record<string, unknown>
    o.a = 1
    Object.defineProperty(o, 'hidden', { value: 2, enumerable: false })
    ;(o as Record<symbol, unknown>)[Symbol('s')] = 3
    const r = normalize(o)
    expect(r.ok && r.json).toBe('{"a":1}')
  })

  it('共用子樹（alias 的 DAG）不是循環', () => {
    const shared = { x: 1 }
    const r = normalize({ a: shared, b: shared, c: [shared, shared] })
    expect(r.ok && r.json).toBe('{"a":{"x":1},"b":{"x":1},"c":[{"x":1},{"x":1}]}')
  })

  it('-0 輸出為 0', () => {
    const r = normalize({ a: -0 })
    expect(r.ok && r.json).toBe('{"a":0}')
  })
})

describe('normalize：非有限數 → null＋degraded', () => {
  it('NaN／±Infinity 降級並列出 JSON Pointer', () => {
    const r = normalize({ a: NaN, b: [Infinity, -Infinity], 'c/d': { e: NaN } })
    if (!r.ok) throw new Error('expected ok')
    expect(r.json).toBe('{"a":null,"b":[null,null],"c/d":{"e":null}}')
    expect(r.degraded).toHaveLength(4)
    expect(r.degraded.every((d) => d.severity === 'warning')).toBe(true)
    expect(r.degraded.map((d) => d.message.match(/\/[^\s）]*/)?.[0])).toEqual(['/a', '/b/0', '/b/1', '/c~1d/e'])
  })

  it('以 hints 附上原文位置', () => {
    const r = normalize({ a: NaN }, { nonFinite: [{ pointer: '/a', from: 3, to: 7, line: 1, col: 4 }] })
    if (!r.ok) throw new Error('expected ok')
    expect(r.degraded[0]).toMatchObject({ severity: 'warning', from: 3, to: 7, line: 1, col: 4 })
  })

  it('長路徑（修復批 F2）：訊息內 pointer 截斷；截斷的位點不附位置（不以截斷字串對應，避免撞名）', () => {
    const ELLIPSIS = String.fromCharCode(0x2026)
    const key = 'K'.repeat(5000)
    const value = { [key]: { a: NaN, b: NaN } }
    const truncated = ELLIPSIS + `/${key}/a`.slice(-(POINTER_MAX_UNITS - 1))
    // 即使 hints 剛好帶了同一個截斷字串，也不對應（兩個不同的長路徑可能截成同一字串）
    const r = normalize(value, { nonFinite: [{ pointer: truncated, from: 1, to: 2, line: 1, col: 2 }] })
    if (!r.ok) throw new Error('expected ok')
    expect(r.json).toBe(JSON.stringify({ [key]: { a: null, b: null } }))
    expect(r.degraded).toHaveLength(2)
    for (const d of r.degraded) {
      expect(d.message.length).toBeLessThan(POINTER_MAX_UNITS + 60)
      expect(d.from).toBeUndefined()
    }
    expect(r.degraded[0]!.message).toContain(truncated)
  })

  it('長路徑（F7）：循環、不支援型別、accessor 的拒絕訊息內 pointer 也截斷', () => {
    const key = 'K'.repeat(5000)
    const o = analyze(`openapi: 3.0.0\n? ${key}\n: &x\n  b: *x\n`)
    expect(o.kind).toBe('normalize-rejected')
    expect('diagnostics' in o && o.diagnostics[0]!.message).toContain('自我參照')
    expect('diagnostics' in o && o.diagnostics[0]!.message.length).toBeLessThan(POINTER_MAX_UNITS + 60)
    const accessor = {}
    Object.defineProperty(accessor, 'g', { enumerable: true, get: () => 1 })
    for (const bad of [new Date(0), accessor, undefined]) {
      const r = normalize({ [key]: { v: bad } })
      expect(r.ok).toBe(false)
      expect(!r.ok && r.diagnostics[0]!.message.length).toBeLessThan(POINTER_MAX_UNITS + 60)
    }
  })
})

/**
 * 位點清單上限與 Worker 輸出體積（修復批 F2）。審查實證：鍵長 5K／10K／20K、各 1,000 筆大整數，
 * 輸入 22K／27K／37K → outcome 5.1／10.1／20.1 MB（與鍵長成正比）；`.nan` 長鍵 42K 字元 YAML
 * analyze 17.4 s。修復前本機量測（顯式長鍵 `? K…`）：大整數 × 1000、鍵 8K／17K → outcome
 * 8.1M／17.1M；`.nan` × 1000、鍵 8K → 51 ms、17K → 1,050 ms（斷崖位置在 8K 與 17K 之間，
 * 推定為 V8 對 > 16,383 字元的字串不算完整雜湊，normalize 以完整 pointer 當 Map 鍵時全部撞桶）。
 */
describe('位點清單上限與輸出體積（Worker → 主頁）', () => {
  const BIG = '9007199254740993'
  /** 鍵頭：超過 1024 字元的 implicit key 是 YAML 語法錯誤，長鍵改用顯式鍵 `? `（審查的重現形狀）。 */
  const head = (key: string): string => (key.length > 1000 ? `? ${key}\n:\n` : `${key}:\n`)
  const bigUnder = (key: string, n: number): string => {
    let s = `openapi: 3.0.0\n${head(key)}`
    for (let i = 0; i < n; i++) s += `  n${i}: ${BIG}\n`
    return s
  }
  const nanUnder = (key: string, n: number): string => {
    let s = `openapi: 3.0.0\n${head(key)}`
    for (let i = 0; i < n; i++) s += `  n${i}: .nan\n`
    return s
  }

  it('1,000 筆大整數：unsafeIntegers 100 筆、unsafeIntegerTotal 1000；下載轉換的 unsafeIntegerCount 為總數', () => {
    const t = bigUnder('k', 1000)
    const o = renderable(analyze(t))
    expect(o.unsafeIntegers).toHaveLength(SITE_LIST_MAX)
    expect(o.unsafeIntegerTotal).toBe(1000)
    for (const target of ['yaml', 'json'] as const) {
      const d = analyzeAndConvert(t, target)
      expect(d.outcome).toEqual(o)
      expect(d.convert.ok && d.convert.unsafeIntegerCount, target).toBe(1000)
    }
    const j = '{"openapi": "3.0.0", "k": [' + Array(1000).fill(BIG).join(', ') + ']}'
    expect(renderable(analyze(j)).unsafeIntegerTotal).toBe(1000)
    for (const target of ['yaml', 'json'] as const) {
      const d = analyzeAndConvert(j, target)
      expect(d.convert.ok && d.convert.unsafeIntegerCount, target).toBe(1000)
    }
  })

  it('長鍵 × 多筆大整數：outcome 的序列化體積與輸入同階（比值有上界，不隨鍵長放大）', () => {
    for (const keyLen of [5_000, 10_000, 20_000]) {
      const t = bigUnder('K'.repeat(keyLen), 1000)
      const o = renderable(analyze(t))
      expect(o.unsafeIntegers).toHaveLength(SITE_LIST_MAX)
      for (const s of o.unsafeIntegers) expect(s.pointer.length).toBeLessThanOrEqual(POINTER_MAX_UNITS)
      // specJson ≈ 輸入；位點 100 筆 × 約 300 字元 ≈ 30K。修復前 1000 筆 × 完整 pointer → 本機鍵 8K／17K 量得比值 312／489
      const ratio = JSON.stringify(o).length / t.length
      expect(ratio, `keyLen=${keyLen}`).toBeLessThan(3)
    }
  })

  it('長鍵 × 多筆 .nan：全部降級為 null（不受清單上限影響）、degraded 有上限、preview ≡ download', () => {
    const key = 'K'.repeat(20_000)
    const t = nanUnder(key, 1000)
    const o = renderable(analyze(t))
    const spec = JSON.parse(o.specJson) as Record<string, Record<string, unknown>>
    const values = Object.values(spec[key]!)
    expect(values).toHaveLength(1000)
    expect(values.every((v) => v === null)).toBe(true)
    expect(o.degraded.length).toBeLessThanOrEqual(101)
    expect(o.degraded[o.degraded.length - 1]!.message).toContain('另有 900 處')
    // 彙總列帶 omitted，一般列不帶（下載告知據此計總數；修復批 G2）
    expect(o.degraded[o.degraded.length - 1]!.omitted).toBe(900)
    expect(o.degraded.slice(0, -1).every((d) => d.omitted === undefined)).toBe(true)
    expect(JSON.stringify(o).length / t.length).toBeLessThan(3)
    expect(analyzeAndConvert(t, 'json').outcome).toEqual(o)
    // 短路徑的 .nan 照常附原文位置
    const short = renderable(analyze(nanUnder('k', 150)))
    expect(short.degraded[0]).toMatchObject({ line: 3, col: 7 })
  })

  /**
   * 斷崖回歸（T3.0 改寫，降低 CI 抖動）：不再比「鍵長 5K 與 20K」兩個不同大小的輸入，改與
   * **同一鍵長、同樣 1,000 個子項但值為有限數**的對照組比——兩者 parse／normalize／stringify
   * 的工作量相同，只差「非有限數位點」那一段，機器快慢與 GC 對兩邊同向，比值的期望 ≈ 1。
   * 量測：熱身後兩組交錯各量 `ROUNDS` 次、各取最小值（濾掉 GC／JIT 尖峰）。
   */
  it('長鍵 × 多筆 .nan 的 analyze 不再斷崖（鍵長 20K 跨過 V8 長字串雜湊門檻 16,383；對照組比值）', { timeout: 120_000 }, () => {
    const time = (t: string): number => {
      const t0 = performance.now()
      analyze(t)
      return performance.now() - t0
    }
    const key = 'K'.repeat(20_000)
    const nan = nanUnder(key, 1000)
    const control = nan.replaceAll(': .nan\n', ': 1234\n')
    expect(control.length).toBe(nan.length)
    expect(renderable(analyze(control)).degraded).toEqual([])
    time(nan)
    time(control)
    const ROUNDS = 5
    let n = Infinity
    let c = Infinity
    for (let round = 0; round < ROUNDS; round++) {
      n = Math.min(n, time(nan))
      c = Math.min(c, time(control))
    }
    // 2026-12-17 本機（node 24）：修復後 .nan 14–19 ms、對照組 14–19 ms，比值 0.93–0.99；暫時把
    // normalize 改回「每個非有限數都以完整 pointer 當 Map 鍵」（修復前的路徑）→ .nan 約 1,000 ms、
    // 比值 66–68，本測試失敗。門檻 6 ≈ 兩者的幾何平均，兩邊各留約 6–10 倍餘裕。
    expect(n, 'hang guard').toBeLessThan(20_000)
    expect(n / Math.max(c, 1), `.nan: ${n.toFixed(0)} ms, 對照組: ${c.toFixed(0)} ms`).toBeLessThan(6)
  })
})

describe('normalize：拒絕（normalize-rejected）', () => {
  const MAX = NORMALIZE_MAX_CONTAINER_DEPTH

  it(`深度：容器數（根算 1）≤ ${MAX} 通過、${MAX + 1} 拒絕；物件與陣列同`, () => {
    expect(normalize(nestObj(MAX)).ok).toBe(true)
    expect(normalize(nestArr(MAX)).ok).toBe(true)
    expect(normalize(nestObj(MAX + 1)).ok).toBe(false)
    expect(normalize(nestArr(MAX + 1)).ok).toBe(false)
    const r = normalize(nestObj(MAX + 1))
    expect(!r.ok && r.diagnostics[0]!.message).toContain('/a/a')
  })

  it('迭代走訪：深度 100000 的物件鏈不爆堆疊', () => {
    expect(() => normalize(nestObj(100_000))).not.toThrow()
    expect(normalize(nestObj(100_000)).ok).toBe(false)
  })

  it('循環 → 拒絕並指出位置', () => {
    const a: Record<string, unknown> = { x: 1 }
    a.self = a
    const r = normalize({ root: a })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.diagnostics[0]!.message).toContain('/root/self')
    const arr: unknown[] = []
    arr.push(arr)
    expect(normalize({ arr }).ok).toBe(false)
  })

  it('Map／Set／Date／Uint8Array／BigInt／RawInt／函式／symbol／undefined 皆拒絕（parse 不會產生；防禦）', () => {
    const bad: unknown[] = [
      new Map([['a', 1]]),
      new Set([1]),
      new Date(0),
      new Uint8Array([1]),
      10n,
      new RawInt('9223372036854775807', 9223372036854775807, '9223372036854775807'),
      () => 1,
      Symbol('x'),
      undefined,
    ]
    for (const b of bad) {
      const r = normalize({ v: b })
      expect(r.ok, String(typeof b)).toBe(false)
      expect(!r.ok && r.diagnostics[0]!.message, String(typeof b)).toContain('/v')
    }
  })

  it('非一般原型的物件（類別實例）拒絕；accessor 屬性拒絕且不呼叫 getter', () => {
    class Foo {
      a = 1
    }
    expect(normalize({ v: new Foo() }).ok).toBe(false)
    let called = false
    const o = {}
    Object.defineProperty(o, 'g', {
      enumerable: true,
      get() {
        called = true
        return 1
      },
    })
    expect(normalize({ v: o }).ok).toBe(false)
    expect(called).toBe(false)
  })
})

// ───────────────────────────── golden（U10） ─────────────────────────────

interface GoldenCase {
  name: string
  text: string
  swagger?: { ok: true; value: unknown } | { ok: false; error: string }
  expectOutcome?: string
  /**
   * 已知、刻意保留的差異：本工具的期望分類；值差時另有 `ourValue`（本工具 specJson 的期望值）。
   * swagger 欄仍為 Swagger 實際結果。
   */
  knownDivergence?: { ourOutcome: string; ourValue?: unknown; note: string }
}
interface Golden {
  cases: GoldenCase[]
  depth: Record<string, Record<string, string>>
  /** 同一 anchor 被引用 N 次：Swagger 值的 JSON 長度與 sha256（值本身不入檔）。 */
  refs: Record<string, { ok: true; length: number; sha256: string }>
}

const golden = JSON.parse(readFileSync(new URL('./__fixtures__/golden/swagger-oracle.json', import.meta.url), 'utf8')) as Golden

/** oracle 以 {"$": …} 標記非 JSON 值；非有限數在 JSON 文字裡只能是 null（normalize 降級，列 degraded）。 */
function untag(v: unknown, counter: { nonFinite: number }): unknown {
  if (Array.isArray(v)) return v.map((x) => untag(x, counter))
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    if (typeof o.$ === 'string' && Object.keys(o).length === 1) {
      if (o.$ === 'NaN' || o.$ === 'Infinity' || o.$ === '-Infinity') {
        counter.nonFinite++
        return null
      }
      if (o.$ === '-0') return 0
      throw new Error(`unexpected tagged value ${o.$}`)
    }
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, untag(x, counter)]))
  }
  return v
}

/**
 * Swagger UI 自己的管線（Immutable fromJS 的 isProtoKey）會丟掉 `__proto__`／`constructor`
 * 鍵（golden key-proto／key-proto-json／merge-proto 皆無此二鍵）。本工具首渲把 specJson
 * 文字交給同一條 Swagger 管線，顯示結果因此一致；但我們這一側必須把它們當成一般資料保留
 * （下載轉換不可吃掉使用者資料），所以比對前才從我們的輸出移除。
 * Object.fromEntries 以 CreateDataProperty 寫入，不會觸發 __proto__ setter。
 */
function stripProtoKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripProtoKeys)
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => k !== '__proto__' && k !== 'constructor')
        .map(([k, x]) => [k, stripProtoKeys(x)]),
    )
  }
  return v
}

describe('golden：analyze(原文) ≡ Swagger UI parseToJson(原文)', () => {
  it('golden 檔有 124 案（12-14 首版 101 案＋12-15 追加 17 個 anchor／alias 案＋修復批 6 個 U10 殘餘案）、depth 與 refs 表', () => {
    expect(golden.cases).toHaveLength(124)
    expect(golden.cases[100]!.name).toBe('swagger-2.0-unquoted')
    expect(golden.cases[101]!.name).toBe('alias-redef-scalar')
    expect(golden.cases[117]!.name).toBe('alias-refs-100')
    expect(golden.cases[118]!.name).toBe('strict-quoted-continuation')
    expect(Object.keys(golden.depth)).toEqual(expect.arrayContaining(['obj-json', 'arr-json', 'obj-yaml', 'arr-yaml', 'wrapped-json']))
    expect(Object.keys(golden.refs)).toEqual(['1000', '10000'])
    // 已知差異：集合當鍵 ×2、循環 ×2（既有 self-anchor 另以名稱處理）；修復批 U10 殘餘 6 案：
    // 本工具較嚴 ×4（官方可顯示、本工具 syntax-error）、值差 `v: !` ×1、較寬 `//` 註解 JSON ×1
    expect(golden.cases.filter((c) => c.knownDivergence).map((c) => c.name)).toEqual([
      'alias-key-seq',
      'alias-key-map',
      'cycle-seq',
      'cycle-nested',
      'strict-quoted-continuation',
      'strict-flow-content-indent',
      'strict-doc-start-inline',
      'strict-implicit-key-1025',
      'tag-bare-bang',
      'json-line-comment',
    ])
  })

  it('U10 殘餘 6 案的 Swagger 實測結果（2026-12-15 Edge 159 × Swagger UI 5.34.1）', () => {
    const sw = (name: string): GoldenCase['swagger'] => golden.cases.find((c) => c.name === name)!.swagger
    for (const n of ['strict-quoted-continuation', 'strict-flow-content-indent', 'strict-doc-start-inline', 'strict-implicit-key-1025']) {
      expect(sw(n)?.ok, n).toBe(true) // 官方可顯示、本工具較嚴
    }
    expect(sw('tag-bare-bang')).toEqual({ ok: true, value: { v: null } })
    expect(sw('json-line-comment')?.ok).toBe(false)
  })

  for (const c of golden.cases) {
    it(c.name, () => {
      const outcome = analyze(c.text)
      if (c.expectOutcome !== undefined) {
        expect(outcome.kind).toBe(c.expectOutcome)
        return
      }
      if (c.knownDivergence !== undefined) {
        // 刻意保留的差異：釘住本工具的分類（Swagger 的實際結果記在 golden 的 swagger 欄）
        expect(outcome.kind).toBe(c.knownDivergence.ourOutcome)
        // 值差：再釘住本工具的值
        if (c.knownDivergence.ourValue !== undefined) {
          expect(JSON.parse(renderable(outcome).specJson)).toEqual(c.knownDivergence.ourValue)
        }
        return
      }
      const sw = c.swagger!
      if (!sw.ok) {
        // Swagger 不顯示 → 本工具必為非可渲染分類
        expect(['ok', 'object-unknown-version']).not.toContain(outcome.kind)
        // 自參照 anchor：Swagger "parse failed without parser error"；本工具由 normalize 擋（循環）
        expect(outcome.kind).toBe(c.name === 'self-anchor' ? 'normalize-rejected' : 'syntax-error')
        return
      }
      const r = renderable(outcome)
      const counter = { nonFinite: 0 }
      const expected = untag(sw.value, counter)
      const actual = stripProtoKeys(JSON.parse(r.specJson))
      expect(actual).toEqual(expected)
      // 鍵順序也要一致（Swagger 顯示順序＝JS 物件鍵順序）
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
      // 非有限數：Swagger 保留 NaN／±Infinity 為 JS number，JSON 文字無法承載 → 降級為 null 並列出（殘餘差異）
      expect(r.degraded).toHaveLength(counter.nonFinite)
      for (const d of r.degraded) {
        expect(d.severity).toBe('warning')
        expect(d.line).toBeGreaterThan(0)
      }
    })
  }

  // 與 (internal design doc) 的 refsText 相同
  const refsText = (n: number): string => 'e: &e {d: x}\nk:\n' + '  - *e\n'.repeat(n)
  for (const [n, want] of Object.entries(golden.refs)) {
    it(`refs-${n}（同一 anchor 被引用 ${n} 次；比對長度與 sha256）`, () => {
      const actual = JSON.stringify(stripProtoKeys(JSON.parse(renderable(analyze(refsText(Number(n)))).specJson)))
      expect(actual.length).toBe(want.length)
      expect(createHash('sha256').update(actual).digest('hex')).toBe(want.sha256)
    })
  }
})

describe('golden depth 表（R14：容器數，根算 1）', () => {
  const MAX = NORMALIZE_MAX_CONTAINER_DEPTH
  const expectKind = (row: string, n: number): 'ok' | 'rejected' => (golden.depth[row]![String(n)] === 'ok' ? 'ok' : 'rejected')

  for (const n of [97, 98, 99, 100]) {
    it(`obj-json ${n}`, () => {
      const o = analyze(JSON.stringify(nestObj(n)))
      expect(expectKind('obj-json', n)).toBe(n <= MAX ? 'ok' : 'rejected')
      expect(o.kind).toBe(n <= MAX ? 'object-unknown-version' : 'normalize-rejected')
    })

    it(`wrapped-json ${n}（{openapi, x: nest(n-1)}）`, () => {
      const o = analyze(JSON.stringify({ openapi: '3.0.0', x: nestObj(n - 1) }))
      expect(expectKind('wrapped-json', n)).toBe(n <= MAX ? 'ok' : 'rejected')
      expect(o.kind).toBe(n <= MAX ? 'ok' : 'normalize-rejected')
    })

    it(`arr-json ${n}（頂層陣列是 not-object；另以物件包一層驗陣列深度）`, () => {
      expect(expectKind('arr-json', n)).toBe(n <= MAX ? 'ok' : 'rejected')
      expect(analyze(JSON.stringify(nestArr(n))).kind).toBe(n <= MAX ? 'not-object' : 'normalize-rejected')
      expect(analyze(JSON.stringify({ x: nestArr(n - 1) })).kind).toBe(n <= MAX ? 'object-unknown-version' : 'normalize-rejected')
    })

    it(`obj-yaml ${n}（block YAML）`, () => {
      const o = analyze(blockYamlObj(n))
      if (n <= MAX) {
        expect(expectKind('obj-yaml', n)).toBe('ok')
        expect(o.kind).toBe('object-unknown-version')
      } else {
        // 已知殘餘：官方 Swagger UI 直接解析 block YAML 時 99 層仍接受（js-yaml 對 block
        // mapping 的計數與 JSON 文字不同，golden obj-yaml 99 = ok），但本工具送出的是 JSON
        // 文字，99 層會被 Swagger 首渲拒絕，所以 normalize 一律在 99 拒絕。
        expect(o.kind).toBe('normalize-rejected')
      }
    })
  }

  it('YAML alias 讓輸出比 AST 更深：由 normalize 擋下', () => {
    // AST 最深 1+61 層（未超限，parse 放行）；b 處 1+41+61 = 103 層 > 98
    const inner = '['.repeat(61) + ']'.repeat(61)
    const t = `a: &d ${inner}\nb: ${'['.repeat(41)}*d${']'.repeat(41)}\n`
    const o = analyze(t)
    expect(o.kind).toBe('normalize-rejected')
    expect('diagnostics' in o && o.diagnostics[0]!.message).toContain('/b/0/0')
  })
})

describe('analyze：分類與降級', () => {
  it('自參照 anchor → normalize-rejected（循環）', () => {
    const o = analyze('openapi: 3.0.0\na: &x\n  b: *x\n')
    expect(o.kind).toBe('normalize-rejected')
    expect('diagnostics' in o && o.diagnostics[0]!.message).toContain('/a/b')
  })

  it('.nan／.inf → null＋degraded（附原文位置）', () => {
    const o = renderable(analyze('openapi: 3.0.0\nx:\n  max: .inf\n  n: .nan\n'))
    expect(o.specJson).toBe('{"openapi":"3.0.0","x":{"max":null,"n":null}}')
    expect(o.degraded.map((d) => [d.line, d.col])).toEqual([
      [3, 8],
      [4, 6],
    ])
  })

  it('版本：有 openapi／swagger → ok；缺 → object-unknown-version（仍可渲染）', () => {
    expect(renderable(analyze('openapi: 3.1\n')).kind).toBe('ok')
    expect(renderable(analyze('openapi: 3.1\n')).version).toEqual({ field: 'openapi', raw: '3.1' })
    expect(renderable(analyze('{"swagger": "2.0"}')).kind).toBe('ok')
    const u = renderable(analyze('info: {title: t}\n'))
    expect(u.kind).toBe('object-unknown-version')
    expect(u.version).toBeNull()
  })

  it('不安全整數：預覽為 number、位點帶原文', () => {
    const o = renderable(analyze('openapi: 3.0.0\nmax: 9223372036854775807\n'))
    expect(o.specJson).toBe('{"openapi":"3.0.0","max":9223372036854776000}')
    expect(o.unsafeIntegers.map((s) => [s.pointer, s.raw])).toEqual([['/max', '9223372036854775807']])
  })

  it('不可渲染分類原樣轉交 parse 的診斷', () => {
    expect(analyze('').kind).toBe('empty')
    expect(analyze('a: 1\n---\nb: 2\n').kind).toBe('multi-document')
    expect(analyze('- 1\n').kind).toBe('not-object')
    expect(analyze('a: [\n').kind).toBe('syntax-error')
  })

  it('永不擲錯', () => {
    for (const t of ['\uFEFF', '{"a":', '&a [*a]', 'a: !!binary x', '{"__proto__": null}', 'a: &a [*a]\n']) {
      expect(() => analyze(t)).not.toThrow()
    }
  })
})

describe('展開預算（anchor／alias；取代 yaml maxAliasCount）', () => {
  const TOO_LARGE = '展開 anchor／alias 後內容過大'
  const expectTooLarge = (o: ParseOutcome): void => {
    expect(o.kind).toBe('normalize-rejected')
    expect('diagnostics' in o && o.diagnostics[0]!.message).toContain(TOO_LARGE)
  }
  /** w 寬、d 層的 billion laughs（展開後 w^d 個葉值）。 */
  const laughs = (w: number, d: number): string => {
    let s = `l0: &l0 [${Array(w).fill('"lol"').join(',')}]\n`
    for (let i = 1; i < d; i++) s += `l${i}: &l${i} [${Array(w).fill(`*l${i - 1}`).join(',')}]\n`
    return s
  }

  it('billion laughs（10×12、9×9、標準 9×10）→ normalize-rejected（預算擋下，不展開到底）', { timeout: 120_000 }, () => {
    for (const [w, d] of [
      [10, 12],
      [9, 9],
      [9, 10],
    ] as const) {
      const t0 = performance.now()
      const o = analyze(laughs(w, d))
      // 本機約 0.2–0.4 s（展開到 EXPANSION_MAX_NODES 即停）；若預算失效，展開 3.9 億～10^12 個值
      // 會跑上數分鐘或耗盡記憶體。這裡只設防卡死的寬上限，不以牆鐘判快慢（CI 慢 3–5 倍）。
      expect(performance.now() - t0, `${w}x${d}`).toBeLessThan(20_000)
      expectTooLarge(o)
    }
  })

  it('同一 anchor 被引用 100、10,000 次照常預覽（官方 Swagger UI 亦然）', () => {
    for (const n of [100, 10_000]) {
      const t = 'openapi: 3.0.0\nshared: &e {description: x}\npaths:\n' + Array.from({ length: n }, (_, i) => `  /p${i}: *e\n`).join('')
      const o = renderable(analyze(t))
      const spec = JSON.parse(o.specJson) as { paths: Record<string, unknown> }
      expect(Object.keys(spec.paths)).toHaveLength(n)
      expect(spec.paths[`/p${n - 1}`]).toEqual({ description: 'x' })
    }
  })

  /** parse（preview）→ normalize，帶小的預算覆寫以便在測試中精確驗證邊界。 */
  const normalizeWith = (text: string, limits: { maxNodes?: number; maxOutputUnits?: number }): ReturnType<typeof normalize> => {
    const p = parse(text)
    if (p.kind !== 'parsed') throw new Error(p.kind)
    return normalize(p.value, { nonFinite: p.nonFinite, ...limits })
  }
  const expectNormalizeTooLarge = (r: ReturnType<typeof normalize>): void => {
    expect(r.ok).toBe(false)
    expect(!r.ok && r.diagnostics[0]!.message).toContain(TOO_LARGE)
  }

  it('節點數恰為上限通過、多 1 個即拒絕（alias 每次出現都計入）', () => {
    // 值的個數：根 1 ＋ a（1＋m）＋ k（1＋R(1＋m)）＋ f（1＋p）
    const max = 50_000
    const m = 99
    const R = 400
    const p = max - (3 + m + R * (m + 1) + 1)
    expect(p).toBeGreaterThan(0)
    const doc = (fill: number): string =>
      `a: &e [${Array(m).fill('1').join(',')}]\nk: [${Array(R).fill('*e').join(',')}]\nf: [${Array(fill).fill('0').join(',')}]\n`
    expect(normalizeWith(doc(p), { maxNodes: max }).ok).toBe(true)
    expectNormalizeTooLarge(normalizeWith(doc(p + 1), { maxNodes: max }))
  })

  it('輸出長度恰為上限通過（json 長度即上限）、多 1 字元即拒絕', () => {
    const max = 2_000_000
    const L = 10_000
    const s = 'x'.repeat(L)
    const R = 150
    // {"a":"<s>","k":[R 個 "<s>"],"f":"<pad>"}
    const pad = max - (JSON.stringify({ a: s, k: [], f: '' }).length + R * (L + 2) + (R - 1))
    expect(pad).toBeGreaterThan(0)
    const doc = (n: number): string => `a: &s ${s}\nk: [${Array(R).fill('*s').join(',')}]\nf: ${'y'.repeat(n)}\n`
    const ok = normalizeWith(doc(pad), { maxOutputUnits: max })
    expect(ok.ok && ok.json.length).toBe(max)
    expectNormalizeTooLarge(normalizeWith(doc(pad + 1), { maxOutputUnits: max }))
  })

  it('輸出長度計算與 JSON.stringify 逐字一致（跳脫、代理對、非有限數、-0、指數、__proto__ 鍵）', () => {
    const t =
      'openapi: 3.0.0\n' +
      'a: &s "q\\"b\\\\c\\t\\n\\x01\\x7f é 😀"\n' +
      'b: [*s, *s, .nan, -.inf, -0, 1e21, 5e-7, 0.1, 9223372036854775807, true, false, null, ~]\n' +
      '__proto__: {constructor: *s, "": [], e: {}}\n'
    const p = parse(t)
    if (p.kind !== 'parsed') throw new Error(p.kind)
    const full = normalize(p.value)
    if (!full.ok) throw new Error('rejected')
    const n = full.json.length
    expect(normalize(p.value, { maxOutputUnits: n }).ok).toBe(true)
    expect(normalize(p.value, { maxOutputUnits: n - 1 }).ok).toBe(false)
  })

  it(`預設常數：EXPANSION_MAX_NODES ${EXPANSION_MAX_NODES}、EXPANSION_MAX_OUTPUT_UNITS ${EXPANSION_MAX_OUTPUT_UNITS}`, () => {
    // 無 alias 時每單位輸入最多產生 0.5 個值（`[0,0,…]`）：上限必須高於此，預算只會被展開觸發
    expect(EXPANSION_MAX_NODES).toBeGreaterThan(2 * (INPUT_MAX_UNITS / 2 + 1))
    expect(EXPANSION_MAX_OUTPUT_UNITS).toBeGreaterThan(5 * INPUT_MAX_UNITS)
  })

  it('跳脫字元與代理對也精確計入輸出長度（與 JSON.stringify 一致）', () => {
    const tricky = [
      'a"b\\c',
      'tab\there',
      'nl\nx',
      String.fromCharCode(1, 0x1f, 0x7f, 8, 12, 13),
      String.fromCharCode(0xd83d, 0xde00),
      String.fromCharCode(0xd800),
      String.fromCharCode(0xdc00, 0x41),
      String.fromCharCode(0x41, 0xd800),
    ]
    for (const t of tricky) expect(jsonStringLength(t), JSON.stringify(t)).toBe(JSON.stringify(t).length)
  })

  it('JSON 來源（無 alias）不觸發預算：INPUT_MAX_UNITS 內最多約 200 萬個值', () => {
    // `[0,0,…]` 每 2 字元一個值，是單位輸入產生最多值的寫法；上限需大於此值
    expect(EXPANSION_MAX_NODES).toBeGreaterThan(INPUT_MAX_UNITS / 2 + 1)
    const t = '{"a":[' + Array(1_000_000).fill('0').join(',') + ']}'
    expect(renderable(analyze(t)).specJson).toBe(t)
  })
})
