// @vitest-environment node
/**
 * parse.worker.ts 殼的純邏輯（T1.9）：`handleRequest` 與 `installWorker`（注入假 scope）。
 * 不起真 Worker；匯入本身在 node 下不得安裝 onmessage（守衛：只在 WorkerGlobalScope）。
 */
import { describe, expect, it } from 'vitest'
import { analyze, analyzeAndConvert, capPreview } from './pipeline.js'
import { handleRequest, installWorker, type WorkerScopeLike } from './parse.worker.js'
import {
  EXPANSION_MAX_OUTPUT_UNITS,
  INPUT_MAX_UNITS,
  PREVIEW_MAX_UNITS,
  type ParseOutcome,
  type WorkerMessage,
  type WorkerResponse,
} from './types.js'

const YAML_DOC = 'openapi: 3.0.0\ninfo:\n  title: t\n  version: "1"\npaths: {}\n'
const BAD_JSON = '{"openapi": "3.0.0",'

describe('handleRequest', () => {
  it('preview → {id, outcome: analyze(text)}，不帶 convert', () => {
    const res = handleRequest({ id: 7, kind: 'preview', text: YAML_DOC })
    expect(res).toEqual({ id: 7, outcome: analyze(YAML_DOC) })
    expect(res && 'outcome' in res && res.outcome.kind).toBe('ok')
  })

  it('preview 帶 target 時忽略 target（預覽不轉換）', () => {
    const res = handleRequest({ id: 1, kind: 'preview', text: YAML_DOC, target: 'json' })
    expect(res).toEqual({ id: 1, outcome: analyze(YAML_DOC) })
  })

  it('download 無 target → 只有 outcome', () => {
    const res = handleRequest({ id: 2, kind: 'download', text: YAML_DOC })
    expect(res).toEqual({ id: 2, outcome: analyze(YAML_DOC) })
    expect(res).not.toHaveProperty('convert')
  })

  it('download 帶 target → analyzeAndConvert（可轉換格）', () => {
    const res = handleRequest({ id: 3, kind: 'download', text: YAML_DOC, target: 'json' })
    const expected = analyzeAndConvert(YAML_DOC, 'json')
    expect(res).toEqual({ id: 3, outcome: expected.outcome, convert: expected.convert })
    expect(expected.convert.ok).toBe(true)
  })

  it('download 帶 target → 停用格也附上 convert{ok:false, reason}', () => {
    const res = handleRequest({ id: 4, kind: 'download', text: BAD_JSON, target: 'yaml' })
    const expected = analyzeAndConvert(BAD_JSON, 'yaml')
    expect(res).toEqual({ id: 4, outcome: expected.outcome, convert: expected.convert })
    expect(expected.convert.ok).toBe(false)
  })

  it.each([
    ['null', null],
    ['字串', 'preview'],
    ['陣列', [1]],
    ['缺 id', { kind: 'preview', text: '' }],
    ['id 非數字', { id: '1', kind: 'preview', text: '' }],
    ['id 非有限', { id: Number.NaN, kind: 'preview', text: '' }],
  ])('沒有可用 id 的請求（%s）→ null（丟棄）', (_label, data) => {
    expect(handleRequest(data)).toBeNull()
  })

  it.each([
    ['kind 不合', { id: 5, kind: 'render', text: '' }],
    ['text 非字串', { id: 5, kind: 'preview', text: 42 }],
    ['target 不合', { id: 5, kind: 'download', text: '', target: 'xml' }],
  ])('有 id 但形狀不合（%s）→ {id, failure: bad-request}', (_label, data) => {
    expect(handleRequest(data)).toEqual({ id: 5, failure: 'bad-request' })
  })

  it('text 超過 INPUT_MAX_UNITS → bad-request（Worker 端自守 4M 防線，不只靠主頁呼叫端；F7）', () => {
    const over = 'a'.repeat(INPUT_MAX_UNITS + 1)
    expect(handleRequest({ id: 6, kind: 'preview', text: over })).toEqual({ id: 6, failure: 'bad-request' })
    expect(handleRequest({ id: 6, kind: 'download', text: over, target: 'json' })).toEqual({ id: 6, failure: 'bad-request' })
    // 剛好等於上限照常處理（純量頂層 → not-object，重點是不被拒收）
    const res = handleRequest({ id: 8, kind: 'preview', text: 'a'.repeat(INPUT_MAX_UNITS) })
    expect(res && 'outcome' in res && res.outcome.kind).toBe('not-object')
  })
})

// ── T3.8（U18）預覽專用上限 ─────────────────────────────────────────────

function specLength(o: ParseOutcome): number {
  if (!('specJson' in o)) throw new Error(`expected specJson, got ${o.kind}`)
  return o.specJson.length
}

function outcomeOf(res: ReturnType<typeof handleRequest>): ParseOutcome {
  if (res === null || !('outcome' in res)) throw new Error('expected a WorkerResponse')
  return res.outcome
}

describe('T3.8 預覽專用上限（capPreview／handleRequest）', () => {
  it('常數：PREVIEW_MAX_UNITS＝16,000,000（緊湊 specJson）；EXPANSION_MAX_OUTPUT_UNITS 維持 1 億', () => {
    expect(PREVIEW_MAX_UNITS).toBe(16_000_000)
    expect(EXPANSION_MAX_OUTPUT_UNITS).toBe(100_000_000)
  })

  it('capPreview 邊界：長度＝上限通過（同一物件）；上限＋1 擋下——拿掉 specJson、帶實際長度與上限，其餘欄位不變', () => {
    const o = analyze(YAML_DOC)
    const len = specLength(o)
    expect(capPreview(o, len)).toBe(o)
    const capped = capPreview(o, len - 1)
    expect(capped).not.toHaveProperty('specJson')
    const rest: Record<string, unknown> = { ...o }
    delete rest.specJson
    expect(capped).toEqual({ ...rest, previewTooLarge: { units: len, maxUnits: len - 1 } })
    // 預設上限＝正式常數
    expect(capPreview(o)).toBe(o)
  })

  it('capPreview：不可渲染的 outcome 原樣回傳', () => {
    const bad = analyze(BAD_JSON)
    expect(capPreview(bad, 0)).toBe(bad)
  })

  it('handleRequest（注入上限）：preview 與不帶 target 的 download 都不回 specJson；帶 target 的轉換下載照常', () => {
    const len = specLength(analyze(YAML_DOC))
    const at = outcomeOf(handleRequest({ id: 1, kind: 'preview', text: YAML_DOC }, len))
    expect(specLength(at)).toBe(len)
    for (const kind of ['preview', 'download'] as const) {
      const o = outcomeOf(handleRequest({ id: 2, kind, text: YAML_DOC }, len - 1))
      expect(o.kind).toBe('ok')
      expect(o).not.toHaveProperty('specJson')
      expect(o).toHaveProperty('previewTooLarge', { units: len, maxUnits: len - 1 })
    }
    const conv = handleRequest({ id: 3, kind: 'download', text: YAML_DOC, target: 'json' }, len - 1) as WorkerResponse
    const expected = analyzeAndConvert(YAML_DOC, 'json')
    expect(conv.convert).toEqual(expected.convert)
    expect(conv.convert?.ok).toBe(true)
    expect(conv.outcome).not.toHaveProperty('specJson')
    expect(conv.outcome).toHaveProperty('previewTooLarge', { units: len, maxUnits: len - 1 })
  })

  it('正式上限（alias 展開）：specJson＝16,000,000 通過、16,000,001 擋下；超過者轉換下載照常', () => {
    // 1M 字元的 anchor 本體＋引用 14 次 → 緊湊 specJson 約 1,500 萬；x-pad（約 1M）逐字元線性調整總長。
    const ANCHOR = 'a'.repeat(1_000_000)
    const doc = (pad: number): string =>
      `openapi: 3.0.0\ninfo:\n  title: t\n  version: "1"\n  x-big: &s ${ANCHOR}\n  x-pad: ${'p'.repeat(pad)}\npaths: {}\nx-copies: [${Array(14).fill('*s').join(', ')}]\n`
    const base = specLength(analyze(doc(1)))
    const pad = PREVIEW_MAX_UNITS - base + 1
    expect(pad).toBeGreaterThan(0)

    const atLimit = outcomeOf(handleRequest({ id: 1, kind: 'preview', text: doc(pad) }))
    expect(specLength(atLimit)).toBe(PREVIEW_MAX_UNITS)

    const over = outcomeOf(handleRequest({ id: 2, kind: 'preview', text: doc(pad + 1) }))
    expect(over.kind).toBe('ok')
    expect(over).not.toHaveProperty('specJson')
    expect(over).toHaveProperty('previewTooLarge', { units: PREVIEW_MAX_UNITS + 1, maxUnits: PREVIEW_MAX_UNITS })

    const conv = handleRequest({ id: 3, kind: 'download', text: doc(pad + 1), target: 'json' }) as WorkerResponse
    expect(conv.convert?.ok).toBe(true)
    expect(conv.outcome).not.toHaveProperty('specJson')
  }, 60_000)
})

class FakeScope implements WorkerScopeLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null
  posted: unknown[] = []
  /** 依序消耗：true 表示該次 postMessage 擲錯。 */
  throwPlan: boolean[] = []
  postMessage(message: unknown): void {
    if (this.throwPlan.shift()) throw new DOMException('could not be cloned', 'DataCloneError')
    this.posted.push(message)
  }
  send(data: unknown): void {
    this.onmessage?.({ data })
  }
}

describe('installWorker', () => {
  it('安裝時先送 ready，之後每個請求回一則回應', () => {
    const scope = new FakeScope()
    installWorker(scope)
    expect(scope.posted).toEqual([{ ready: true } satisfies WorkerMessage])
    scope.send({ id: 1, kind: 'preview', text: YAML_DOC })
    expect(scope.posted[1]).toEqual({ id: 1, outcome: analyze(YAML_DOC) })
  })

  it('postMessage 擲錯（clone 失敗）→ 改送 {id, failure: clone}', () => {
    const scope = new FakeScope()
    installWorker(scope)
    scope.throwPlan = [true]
    scope.send({ id: 9, kind: 'preview', text: YAML_DOC })
    expect(scope.posted.slice(1)).toEqual([{ id: 9, failure: 'clone' }])
  })

  it('連 fallback 也送不出去 → 吞掉（不擲出 onmessage）', () => {
    const scope = new FakeScope()
    installWorker(scope)
    scope.throwPlan = [true, true]
    expect(() => scope.send({ id: 9, kind: 'preview', text: YAML_DOC })).not.toThrow()
    expect(scope.posted.slice(1)).toEqual([])
  })

  it('處理函式擲錯 → {id, failure: error}', () => {
    const scope = new FakeScope()
    installWorker(scope, () => {
      throw new Error('boom')
    })
    scope.send({ id: 3, kind: 'preview', text: '' })
    expect(scope.posted.slice(1)).toEqual([{ id: 3, failure: 'error' }])
  })

  it('處理函式擲錯但請求無可用 id → 不回', () => {
    const scope = new FakeScope()
    installWorker(scope, () => {
      throw new Error('boom')
    })
    scope.send({ kind: 'preview' })
    expect(scope.posted.slice(1)).toEqual([])
  })

  it('沒有可用 id 的訊息 → 不回；有 id 的壞請求 → bad-request', () => {
    const scope = new FakeScope()
    installWorker(scope)
    scope.send('junk')
    scope.send({ id: 4, kind: 'nope', text: '' })
    expect(scope.posted.slice(1)).toEqual([{ id: 4, failure: 'bad-request' }])
  })
})
