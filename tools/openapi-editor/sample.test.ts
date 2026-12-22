/**
 * (internal design doc) T2.1：範例規格（`sample.ts`）須能被解析管線接受為 OpenAPI 3.0.x，
 * 且涵蓋 PLAN〈版面〉要求的特徵（多 tag、path-item 層 `parameters`、`x-` 擴充、本地 `$ref`），
 * 並不含 Bearer／Pages 網址字樣。
 */
import { describe, expect, it } from 'vitest'
import { analyze } from './pipeline.js'
import { SAMPLE_SPEC } from './sample.js'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function collectKeys(value: Json, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) collectKeys(v, out)
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k)
      collectKeys(v, out)
    }
  }
  return out
}

describe('SAMPLE_SPEC', () => {
  const outcome = analyze(SAMPLE_SPEC)

  it('analyze() 判為 ok，版本欄位為 openapi 3.0.x', () => {
    expect(outcome.kind).toBe('ok')
    if (outcome.kind !== 'ok') return
    expect(outcome.version?.field).toBe('openapi')
    expect(outcome.version?.raw.startsWith('3.0')).toBe(true)
    expect(outcome.unsafeIntegers).toEqual([])
    expect(outcome.degraded).toEqual([])
  })

  it('含 ≥2 個 tag、本地 $ref、x- 擴充與 path-item 層 parameters', () => {
    if (outcome.kind !== 'ok' || !('specJson' in outcome)) throw new Error(`analyze 非 ok：${outcome.kind}`)
    const spec = JSON.parse(outcome.specJson) as { [key: string]: Json }
    const tags = spec['tags'] as Json[]
    expect(tags.length).toBeGreaterThanOrEqual(2)

    const keys = collectKeys(spec)
    expect(keys).toContain('$ref')
    expect(keys.some((k) => k.startsWith('x-'))).toBe(true)
    // 本地 $ref：一律指向同文件（`#/`）
    expect(outcome.specJson).toMatch(/"\$ref":"#\/components\//)
    expect(outcome.specJson).not.toMatch(/"\$ref":"(?!#)/)

    const paths = spec['paths'] as { [key: string]: { [key: string]: Json } }
    const pathItemsWithParams = Object.values(paths).filter((item) => Array.isArray(item['parameters']))
    expect(pathItemsWithParams.length).toBeGreaterThan(0)
  })

  it('description 帶輕量 Markdown（粗體／行內碼）', () => {
    expect(SAMPLE_SPEC).toMatch(/\*\*[^*\n]+\*\*/)
    expect(SAMPLE_SPEC).toMatch(/`[^`\n]+`/)
  })

  // GENERIC_PATTERNS 本身的掃描由 scripts/publish-public-openapi-fixtures.test.ts 走訪
  // tools/openapi-editor/**（含本範例）負責——本檔不得 import scripts/publish-public-lib.mjs：
  // 該檔被 export-ignore，公開匯出的 preflight `vitest run` 會因找不到它而轉紅。
  it('不含 Bearer 字樣與 Pages 網址（GENERIC_PATTERNS 的保守子集）', () => {
    expect(SAMPLE_SPEC).not.toMatch(/bearer/i)
    expect(SAMPLE_SPEC).not.toMatch(/github\.io/i)
  })
})
