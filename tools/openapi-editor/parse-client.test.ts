// @vitest-environment node
/**
 * parse-client 交錯序列（T1.9；PLAN r4 R3、模組表 `parse-client.ts`、〈下載矩陣〉）。
 * 注入假 Worker＋假計時器；每個 describe 對應一類交錯。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createParseClient, type ParseClient, type WorkerEventLike, type WorkerLike } from './parse-client.js'
import {
  INPUT_MAX_UNITS,
  WORKER_RETRY_TIMEOUT_MS,
  WORKER_TIMEOUT_MS,
  type ClientOutcome,
  type ConvertResult,
  type ParseOutcome,
  type WorkerRequest,
} from './types.js'

// 編譯期檢查：瀏覽器 `Worker` 可直接當 WorkerLike 用（main.ts 以工廠注入）。
const workerIsWorkerLike: (w: Worker) => WorkerLike = (w) => w
void workerIsWorkerLike

type Kind = 'message' | 'error' | 'messageerror'

class FakeWorker implements WorkerLike {
  readonly posted: WorkerRequest[] = []
  terminated = false
  private readonly listeners: Record<Kind, Array<(e: WorkerEventLike) => void>> = {
    message: [],
    error: [],
    messageerror: [],
  }
  postThrows = false
  addEventListener(type: Kind, listener: (e: WorkerEventLike) => void): void {
    this.listeners[type].push(listener)
  }
  postMessage(message: WorkerRequest): void {
    if (this.postThrows) throw new DOMException('could not be cloned', 'DataCloneError')
    this.posted.push(message)
  }
  terminate(): void {
    this.terminated = true
  }
  emit(type: Kind, event: WorkerEventLike): void {
    for (const l of this.listeners[type]) l(event)
  }
  ready(): void {
    this.emit('message', { data: { ready: true } })
  }
  /** 回最後一則（或指定 id 的）請求。 */
  reply(outcome: ParseOutcome, opts: { id?: number; convert?: ConvertResult } = {}): void {
    const id = opts.id ?? this.last().id
    const data: Record<string, unknown> = { id, outcome }
    if (opts.convert) data.convert = opts.convert
    this.emit('message', { data })
  }
  last(): WorkerRequest {
    const r = this.posted[this.posted.length - 1]
    if (!r) throw new Error('nothing posted')
    return r
  }
}

const okOutcome = (title: string): ParseOutcome => ({
  kind: 'ok',
  source: 'yaml',
  version: { field: 'openapi', raw: '3.0.0' },
  specJson: JSON.stringify({ openapi: '3.0.0', info: { title } }),
  unsafeIntegers: [],
  unsafeIntegerTotal: 0,
  degraded: [],
})
const errOutcome: ParseOutcome = { kind: 'syntax-error', source: 'yaml', diagnostics: [{ severity: 'error', message: 'x' }] }
const convJson = (text: string): ConvertResult => ({ ok: true, target: 'json', text, unsafeIntegerCount: 0, degraded: [] })
const convYaml = (text: string): ConvertResult => ({ ok: true, target: 'yaml', text, unsafeIntegerCount: 0, degraded: [] })

let workers: FakeWorker[]
let results: Array<[number, ClientOutcome]>
let client: ParseClient
let factoryThrows: boolean

const worker = (i: number): FakeWorker => {
  const w = workers[i]
  if (!w) throw new Error(`worker #${i} not created`)
  return w
}
const lastWorker = (): FakeWorker => worker(workers.length - 1)
const seqsOf = (): number[] => results.map(([s]) => s)

function make(onResult?: (seq: number, o: ClientOutcome) => void): ParseClient {
  return createParseClient({
    createWorker: () => {
      if (factoryThrows) throw new Error('blocked')
      const w = new FakeWorker()
      workers.push(w)
      return w
    },
    onPreviewResult: (seq, o) => {
      results.push([seq, o])
      onResult?.(seq, o)
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  })
}

/** 讓已 resolve 的 promise 回呼跑完。 */
const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  workers = []
  results = []
  factoryThrows = false
  client = make()
})
afterEach(() => {
  client.dispose()
  vi.useRealTimers()
})

describe('基本：preview', () => {
  it('第一次請求才建立 Worker（延遲建立），派送 {id, kind:preview, text}', () => {
    expect(workers).toHaveLength(0)
    client.requestPreview(1, 'a')
    expect(workers).toHaveLength(1)
    expect(worker(0).posted).toEqual([{ id: expect.any(Number), kind: 'preview', text: 'a' }])
  })

  it('回應 → onPreviewResult(seq, outcome)，恰一次', () => {
    client.requestPreview(1, 'a')
    worker(0).reply(okOutcome('a'))
    worker(0).reply(okOutcome('a')) // 重複回應：id 已結算，忽略
    expect(results).toEqual([[1, okOutcome('a')]])
  })

  it('非遞增的 seq 忽略（不派送、不回報）', () => {
    client.requestPreview(2, 'a')
    client.requestPreview(2, 'b')
    client.requestPreview(1, 'c')
    worker(0).reply(okOutcome('a'))
    expect(worker(0).posted.map((r) => r.text)).toEqual(['a'])
    expect(seqsOf()).toEqual([2])
  })
})

describe('preview／preview：latest-wins 單格下一筆', () => {
  it('in-flight 期間來的請求只留最新一筆；被取代者從不派送', () => {
    client.requestPreview(1, 'a')
    client.requestPreview(2, 'b')
    client.requestPreview(3, 'c')
    expect(worker(0).posted.map((r) => r.text)).toEqual(['a'])
    worker(0).reply(okOutcome('a'))
    expect(worker(0).posted.map((r) => r.text)).toEqual(['a', 'c'])
    worker(0).reply(okOutcome('c'))
    // seq 1 在回應時已不是最新 → 不回報；seq 2 從未派送 → 不回報
    expect(results).toEqual([[3, okOutcome('c')]])
  })

  it('in-flight 的請求仍是最新時照常回報', () => {
    client.requestPreview(1, 'a')
    worker(0).reply(errOutcome)
    client.requestPreview(2, 'b')
    worker(0).reply(okOutcome('b'))
    expect(results).toEqual([
      [1, errOutcome],
      [2, okOutcome('b')],
    ])
  })
})

describe('preview × download：互不取消', () => {
  it('preview in-flight 時的 download 排隊；preview 照常回報，接著派送 download', async () => {
    client.requestPreview(1, 'a')
    const p = client.requestDownload('d', 'json')
    expect(worker(0).posted).toHaveLength(1)
    worker(0).reply(okOutcome('a'))
    expect(results).toEqual([[1, okOutcome('a')]])
    expect(worker(0).last()).toMatchObject({ kind: 'download', text: 'd', target: 'json' })
    worker(0).reply(okOutcome('d'), { convert: convJson('{}') })
    await expect(p).resolves.toEqual({ outcome: okOutcome('d'), convert: convJson('{}') })
    expect(results).toHaveLength(1) // download 不回報給 preview
  })

  it('download in-flight 時的 preview 排隊；download 不被取消、preview 隨後派送', async () => {
    const p = client.requestDownload('d')
    client.requestPreview(1, 'a')
    client.requestPreview(2, 'b')
    expect(worker(0).posted.map((r) => r.kind)).toEqual(['download'])
    worker(0).reply(okOutcome('d'))
    await expect(p).resolves.toEqual({ outcome: okOutcome('d') })
    expect(worker(0).last()).toMatchObject({ kind: 'preview', text: 'b' })
    worker(0).reply(okOutcome('b'))
    expect(results).toEqual([[2, okOutcome('b')]])
  })

  it('download 無 target 時請求不帶 target 欄', () => {
    void client.requestDownload('d')
    expect(worker(0).last()).toEqual({ id: expect.any(Number), kind: 'download', text: 'd' })
  })

  it('兩類都在排隊時先派 download（使用者在等點擊結果）', () => {
    client.requestPreview(1, 'a')
    client.requestPreview(2, 'b')
    void client.requestDownload('d')
    worker(0).reply(okOutcome('a'))
    expect(worker(0).last()).toMatchObject({ kind: 'download', text: 'd' })
    worker(0).reply(okOutcome('d'))
    expect(worker(0).last()).toMatchObject({ kind: 'preview', text: 'b' })
  })

  it('多個 download 依點擊順序（FIFO）各自結算，一次點擊一個結果', async () => {
    const p1 = client.requestDownload('x', 'json')
    const p2 = client.requestDownload('y', 'yaml')
    worker(0).reply(okOutcome('x'), { convert: convJson('X') })
    expect(worker(0).last()).toMatchObject({ text: 'y', target: 'yaml' })
    worker(0).reply(okOutcome('y'), { convert: convYaml('Y') })
    await expect(p1).resolves.toEqual({ outcome: okOutcome('x'), convert: convJson('X') })
    await expect(p2).resolves.toEqual({ outcome: okOutcome('y'), convert: convYaml('Y') })
  })
})

describe('逾時：只對派送計時', () => {
  it('排隊時間不計：排隊 9.5 s 後派送，再過 9.999 s 仍未逾時', async () => {
    client.requestPreview(1, 'a')
    const p = client.requestDownload('d')
    vi.advanceTimersByTime(9_500)
    worker(0).reply(okOutcome('a'))
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS - 1)
    expect(worker(0).terminated).toBe(false)
    worker(0).reply(okOutcome('d'))
    await expect(p).resolves.toEqual({ outcome: okOutcome('d') })
  })

  it('派送滿 10 s → terminate、回報 worker-timeout{10000}；下一筆才建新 Worker', () => {
    client.requestPreview(1, 'a')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS - 1)
    expect(results).toEqual([])
    vi.advanceTimersByTime(1)
    expect(worker(0).terminated).toBe(true)
    expect(results).toEqual([[1, { kind: 'worker-timeout', timeoutMs: WORKER_TIMEOUT_MS }]])
    expect(workers).toHaveLength(1)
    client.requestPreview(2, 'b')
    expect(workers).toHaveLength(2)
    expect(worker(1).posted.map((r) => r.text)).toEqual(['b'])
  })

  it('preview 逾時 → 排隊中的 download 自動派送到新 Worker', async () => {
    client.requestPreview(1, 'a')
    const p = client.requestDownload('d', 'json')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    expect(workers).toHaveLength(2)
    expect(worker(1).posted).toEqual([{ id: expect.any(Number), kind: 'download', text: 'd', target: 'json' }])
    worker(1).reply(okOutcome('d'), { convert: convJson('{}') })
    await expect(p).resolves.toEqual({ outcome: okOutcome('d'), convert: convJson('{}') })
  })

  it('download 逾時 → 結算為 worker-timeout、不動 preview；排隊中的 preview 派送到新 Worker', async () => {
    const p = client.requestDownload('d', 'json')
    client.requestPreview(1, 'a')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    await expect(p).resolves.toEqual({ outcome: { kind: 'worker-timeout', timeoutMs: WORKER_TIMEOUT_MS } })
    expect(results).toEqual([])
    expect(worker(1).posted.map((r) => r.text)).toEqual(['a'])
    worker(1).reply(okOutcome('a'))
    expect(results).toEqual([[1, okOutcome('a')]])
  })

  it('被取代的 in-flight preview 逾時不回報；最新一筆在新 Worker 上跑', () => {
    client.requestPreview(1, 'a')
    client.requestPreview(2, 'b')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    expect(results).toEqual([])
    expect(worker(1).posted.map((r) => r.text)).toEqual(['b'])
    worker(1).reply(okOutcome('b'))
    expect(results).toEqual([[2, okOutcome('b')]])
  })

  it('已 terminate 的 Worker 遲到的回應一律忽略', () => {
    client.requestPreview(1, 'a')
    const oldId = worker(0).last().id
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    client.requestPreview(2, 'b')
    worker(0).reply(okOutcome('a'), { id: oldId })
    worker(0).reply(okOutcome('late'), { id: worker(1).last().id }) // 舊 Worker 冒用新 id 也不收
    worker(0).emit('error', {})
    expect(results).toEqual([[1, { kind: 'worker-timeout', timeoutMs: WORKER_TIMEOUT_MS }]])
    worker(1).reply(okOutcome('b'))
    expect(seqsOf()).toEqual([1, 2])
  })

  it('id 跨 Worker 單調遞增', () => {
    client.requestPreview(1, 'a')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    client.requestPreview(2, 'b')
    expect(worker(1).last().id).toBeGreaterThan(worker(0).last().id)
  })

  it('未知 id 與形狀不合的訊息忽略（in-flight 仍等待）', () => {
    client.requestPreview(1, 'a')
    const w = worker(0)
    w.reply(okOutcome('x'), { id: 999 })
    w.emit('message', { data: null })
    w.emit('message', { data: { id: w.last().id } })
    w.emit('message', { data: { id: w.last().id, outcome: { kind: 42 } } })
    w.emit('message', { data: { id: w.last().id, failure: 'weird' } })
    expect(results).toEqual([])
    w.reply(okOutcome('a'))
    expect(results).toEqual([[1, okOutcome('a')]])
  })

  it('回應後計時器清掉：之後時間再走也不逾時', () => {
    client.requestPreview(1, 'a')
    worker(0).reply(okOutcome('a'))
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS * 3)
    expect(worker(0).terminated).toBe(false)
    expect(results).toHaveLength(1)
  })
})

describe('以較長時限重試（20 s）', () => {
  it('retryPreviewWithLongerTimeout(新 seq) 以最新預覽文字重派，時限 20 s', () => {
    client.requestPreview(1, 'a')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    expect(client.retryPreviewWithLongerTimeout(2)).toBe(true)
    expect(worker(1).posted.map((r) => [r.kind, r.text])).toEqual([['preview', 'a']])
    vi.advanceTimersByTime(WORKER_RETRY_TIMEOUT_MS - 1)
    expect(seqsOf()).toEqual([1])
    vi.advanceTimersByTime(1)
    expect(results[1]).toEqual([2, { kind: 'worker-timeout', timeoutMs: WORKER_RETRY_TIMEOUT_MS }])
  })

  it('重試在 20 s 內完成 → 回報 outcome', () => {
    client.requestPreview(1, 'a')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    client.retryPreviewWithLongerTimeout(2)
    vi.advanceTimersByTime(15_000)
    worker(1).reply(okOutcome('a'))
    expect(results[1]).toEqual([2, okOutcome('a')])
  })

  it('排在下一格的重試保有自己的 20 s', () => {
    const p = client.requestDownload('d')
    client.requestPreview(1, 'a')
    client.retryPreviewWithLongerTimeout(2)
    worker(0).reply(okOutcome('d'))
    void p
    expect(worker(0).last()).toMatchObject({ kind: 'preview', text: 'a' })
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    expect(worker(0).terminated).toBe(false)
    vi.advanceTimersByTime(WORKER_RETRY_TIMEOUT_MS - WORKER_TIMEOUT_MS)
    expect(results).toEqual([[2, { kind: 'worker-timeout', timeoutMs: WORKER_RETRY_TIMEOUT_MS }]])
  })

  it('沒有預覽過、seq 非遞增或已 dispose → false、不派送', () => {
    expect(client.retryPreviewWithLongerTimeout(1)).toBe(false)
    client.requestPreview(3, 'a')
    expect(client.retryPreviewWithLongerTimeout(3)).toBe(false)
    client.dispose()
    expect(client.retryPreviewWithLongerTimeout(9)).toBe(false)
    expect(worker(0).posted).toHaveLength(1)
  })

  it('requestDownload 也可帶 timeoutMs（下載的「以較長時限重試」）', async () => {
    const p = client.requestDownload('d', 'json', { timeoutMs: WORKER_RETRY_TIMEOUT_MS })
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    expect(worker(0).terminated).toBe(false)
    vi.advanceTimersByTime(WORKER_RETRY_TIMEOUT_MS - WORKER_TIMEOUT_MS)
    await expect(p).resolves.toEqual({ outcome: { kind: 'worker-timeout', timeoutMs: WORKER_RETRY_TIMEOUT_MS } })
  })
})

describe('download 重用最近完成的解析', () => {
  it('文字與最近完成的 preview 相同、不需轉換 → 直接結算，不派送', async () => {
    client.requestPreview(1, 'T')
    worker(0).reply(okOutcome('T'))
    await expect(client.requestDownload('T')).resolves.toEqual({ outcome: okOutcome('T') })
    expect(worker(0).posted).toHaveLength(1)
  })

  it('需要轉換（帶 target）→ 一律派送：convert 結果結算後不常駐快取，同文字同 target 再下載仍派送', async () => {
    client.requestPreview(1, 'T')
    worker(0).reply(okOutcome('T'))
    const p1 = client.requestDownload('T', 'json')
    expect(worker(0).posted).toHaveLength(2)
    worker(0).reply(okOutcome('T'), { convert: convJson('J') })
    await expect(p1).resolves.toEqual({ outcome: okOutcome('T'), convert: convJson('J') })
    const p2 = client.requestDownload('T', 'json')
    expect(worker(0).posted).toHaveLength(3)
    worker(0).reply(okOutcome('T'), { convert: convJson('J2') })
    await expect(p2).resolves.toEqual({ outcome: okOutcome('T'), convert: convJson('J2') })
    const p3 = client.requestDownload('T', 'yaml')
    expect(worker(0).posted).toHaveLength(4)
    worker(0).reply(okOutcome('T'), { convert: convYaml('Y') })
    await expect(p3).resolves.toEqual({ outcome: okOutcome('T'), convert: convYaml('Y') })
    // 不帶 target 的下載仍重用 preview 的結果
    await expect(client.requestDownload('T')).resolves.toEqual({ outcome: okOutcome('T') })
    expect(worker(0).posted).toHaveLength(4)
  })

  it('T3.8：超過預覽上限（不帶 specJson）的 preview 結果照常回報與快取；不帶 target 的下載重用它，帶 target 的仍派送轉換', async () => {
    const { specJson: _omit, ...rest } = okOutcome('T') as Extract<ParseOutcome, { specJson: string }>
    void _omit
    const big: ParseOutcome = { ...rest, previewTooLarge: { units: 16_000_001, maxUnits: 16_000_000 } }
    client.requestPreview(1, 'T')
    worker(0).reply(big)
    expect(results).toEqual([[1, big]])
    await expect(client.requestDownload('T')).resolves.toEqual({ outcome: big })
    expect(worker(0).posted).toHaveLength(1)
    const p = client.requestDownload('T', 'json')
    expect(worker(0).posted).toHaveLength(2)
    expect(worker(0).last()).toMatchObject({ kind: 'download', text: 'T', target: 'json' })
    worker(0).reply(big, { convert: convJson('J') })
    await expect(p).resolves.toEqual({ outcome: big, convert: convJson('J') })
  })

  it('快取只由 preview 寫入：download 完成不取代快取（不另持一份 specJson）', async () => {
    client.requestPreview(1, 'T')
    worker(0).reply(okOutcome('T'))
    const p = client.requestDownload('T2')
    expect(worker(0).last()).toMatchObject({ kind: 'download', text: 'T2' })
    worker(0).reply(okOutcome('T2'))
    await p
    // T2 未進快取 → 再下載 T2 仍派送；T 仍命中 preview 快取
    void client.requestDownload('T2')
    expect(worker(0).posted).toHaveLength(3)
    worker(0).reply(okOutcome('T2'))
    await flush()
    await expect(client.requestDownload('T')).resolves.toEqual({ outcome: okOutcome('T') })
    expect(worker(0).posted).toHaveLength(3)
  })

  it('派送時再檢查：排隊期間同文字的 preview 完成 → download 不派送直接結算', async () => {
    client.requestPreview(1, 'T')
    const p = client.requestDownload('T')
    worker(0).reply(okOutcome('T'))
    await expect(p).resolves.toEqual({ outcome: okOutcome('T') })
    expect(worker(0).posted).toHaveLength(1)
  })

  it('逾時／失敗不寫入快取', async () => {
    client.requestPreview(1, 'T')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    void client.requestDownload('T')
    expect(worker(1).posted).toHaveLength(1)
  })

  it('被取代（不回報）的 preview 完成仍寫入快取', async () => {
    client.requestPreview(1, 'T')
    client.requestPreview(2, 'U')
    worker(0).reply(okOutcome('T'))
    expect(results).toEqual([])
    worker(0).reply(okOutcome('U'))
    await expect(client.requestDownload('U')).resolves.toEqual({ outcome: okOutcome('U') })
    expect(worker(0).posted).toHaveLength(2)
  })
})

describe('worker-failed', () => {
  it('工廠擲錯 → load；下一筆再試建立（不自動重試同一筆）', () => {
    factoryThrows = true
    client.requestPreview(1, 'a')
    expect(results).toEqual([[1, { kind: 'worker-failed', reason: 'load' }]])
    factoryThrows = false
    client.requestPreview(2, 'b')
    expect(workers).toHaveLength(1)
    expect(worker(0).posted.map((r) => r.text)).toEqual(['b'])
  })

  it('工廠擲錯時排隊的 download 也各自結算 load（有限次、不迴圈）', async () => {
    factoryThrows = true
    const p = client.requestDownload('d')
    await expect(p).resolves.toEqual({ outcome: { kind: 'worker-failed', reason: 'load' } })
  })

  it('ready 之前的 error 事件 → load（模組載入失敗）', () => {
    client.requestPreview(1, 'a')
    worker(0).emit('error', {})
    expect(worker(0).terminated).toBe(true)
    expect(results).toEqual([[1, { kind: 'worker-failed', reason: 'load' }]])
  })

  it('ready 之後的 error 事件 → error-event；Worker 重建給下一筆', () => {
    client.requestPreview(1, 'a')
    worker(0).ready()
    worker(0).emit('error', { message: 'x' } as WorkerEventLike)
    expect(results).toEqual([[1, { kind: 'worker-failed', reason: 'error-event' }]])
    expect(worker(0).terminated).toBe(true)
    client.requestPreview(2, 'b')
    expect(worker(1).posted.map((r) => r.text)).toEqual(['b'])
  })

  it('完成過任一回應（未送 ready）後的 error 事件也算 error-event', () => {
    client.requestPreview(1, 'a')
    worker(0).reply(okOutcome('a'))
    client.requestPreview(2, 'b')
    worker(0).emit('error', {})
    expect(results[1]).toEqual([2, { kind: 'worker-failed', reason: 'error-event' }])
  })

  it('messageerror → clone', () => {
    client.requestPreview(1, 'a')
    worker(0).ready()
    worker(0).emit('messageerror', {})
    expect(results).toEqual([[1, { kind: 'worker-failed', reason: 'clone' }]])
    expect(worker(0).terminated).toBe(true)
  })

  it('Worker 送回 clone fallback → clone；error／bad-request → error-event', async () => {
    client.requestPreview(1, 'a')
    worker(0).emit('message', { data: { id: worker(0).last().id, failure: 'clone' } })
    expect(results).toEqual([[1, { kind: 'worker-failed', reason: 'clone' }]])
    const p = client.requestDownload('d')
    worker(1).emit('message', { data: { id: worker(1).last().id, failure: 'error' } })
    await expect(p).resolves.toEqual({ outcome: { kind: 'worker-failed', reason: 'error-event' } })
    client.requestPreview(2, 'b')
    worker(2).emit('message', { data: { id: worker(2).last().id, failure: 'bad-request' } })
    expect(results[1]).toEqual([2, { kind: 'worker-failed', reason: 'error-event' }])
  })

  it('T3.0：文字超過 INPUT_MAX_UNITS 的 bad-request → request-rejected（內容超過上限），不 terminate、同一 Worker 續用、不寫快取', async () => {
    const over = 'a'.repeat(INPUT_MAX_UNITS + 1)
    client.requestPreview(1, 'a')
    worker(0).ready()
    worker(0).reply(okOutcome('a'))
    client.requestPreview(2, over)
    worker(0).emit('message', { data: { id: worker(0).last().id, failure: 'bad-request' } })
    expect(results[1]).toEqual([2, { kind: 'request-rejected' }])
    expect(worker(0).terminated).toBe(false)
    expect(workers).toHaveLength(1)
    // 下載同樣結算為 request-rejected；不重用（快取只存 preview 的 ParseOutcome）
    const p = client.requestDownload(over)
    expect(worker(0).last().text).toBe(over)
    worker(0).emit('message', { data: { id: worker(0).last().id, failure: 'bad-request' } })
    await expect(p).resolves.toEqual({ outcome: { kind: 'request-rejected' } })
    expect(worker(0).terminated).toBe(false)
    // 被拒的那筆沒有覆蓋快取：'a' 仍可直接重用（不派送）
    const postedBefore = worker(0).posted.length
    await expect(client.requestDownload('a')).resolves.toEqual({ outcome: okOutcome('a') })
    expect(worker(0).posted).toHaveLength(postedBefore)
    // 之後的請求仍派到同一個 Worker
    client.requestPreview(3, 'c')
    expect(worker(0).last().text).toBe('c')
    worker(0).reply(okOutcome('c'))
    expect(results[2]).toEqual([3, okOutcome('c')])
    expect(workers).toHaveLength(1)
  })

  it('T3.0：長度未超限的 bad-request（形狀不合＝協定錯誤）維持 worker-failed{error-event}＋terminate', () => {
    const atMax = 'a'.repeat(INPUT_MAX_UNITS)
    client.requestPreview(1, atMax)
    worker(0).emit('message', { data: { id: worker(0).last().id, failure: 'bad-request' } })
    expect(results).toEqual([[1, { kind: 'worker-failed', reason: 'error-event' }]])
    expect(worker(0).terminated).toBe(true)
  })

  it('主頁端 postMessage 擲錯 → clone，並換新 Worker', () => {
    client.requestPreview(1, 'a')
    worker(0).reply(okOutcome('a'))
    worker(0).postThrows = true
    client.requestPreview(2, 'b')
    expect(results[1]).toEqual([2, { kind: 'worker-failed', reason: 'clone' }])
    expect(worker(0).terminated).toBe(true)
  })

  it('失敗的那筆不自動重派；排隊中的另一類自動派送到新 Worker', async () => {
    client.requestPreview(1, 'a')
    const p = client.requestDownload('d')
    worker(0).emit('error', {})
    expect(results).toEqual([[1, { kind: 'worker-failed', reason: 'load' }]])
    expect(worker(1).posted.map((r) => [r.kind, r.text])).toEqual([['download', 'd']])
    worker(1).reply(okOutcome('d'))
    await expect(p).resolves.toEqual({ outcome: okOutcome('d') })
    expect(seqsOf()).toEqual([1])
  })

  it('沒有 in-flight 時的 error 事件：只丟掉該 Worker，下一筆建新的', () => {
    client.requestPreview(1, 'a')
    worker(0).reply(okOutcome('a'))
    worker(0).emit('error', {})
    expect(worker(0).terminated).toBe(true)
    expect(results).toHaveLength(1)
    client.requestPreview(2, 'b')
    expect(worker(1).posted.map((r) => r.text)).toEqual(['b'])
  })

  it('立即結算（工廠擲錯）時回呼擲錯：錯誤拋出，client 仍可用', () => {
    client.dispose()
    client = make((seq) => {
      if (seq === 1) throw new Error('callback')
    })
    factoryThrows = true
    expect(() => client.requestPreview(1, 'a')).toThrow('callback')
    factoryThrows = false
    client.requestPreview(2, 'b')
    worker(0).reply(okOutcome('b'))
    expect(seqsOf()).toEqual([1, 2])
  })

  it('回應路徑回呼擲錯：佇列照常推進', async () => {
    client.dispose()
    client = make((seq) => {
      if (seq === 1) throw new Error('callback')
    })
    client.requestPreview(1, 'a')
    const p = client.requestDownload('d')
    expect(() => worker(0).reply(okOutcome('a'))).toThrow('callback')
    expect(worker(0).last()).toMatchObject({ kind: 'download', text: 'd' })
    worker(0).reply(okOutcome('d'))
    await expect(p).resolves.toEqual({ outcome: okOutcome('d') })
  })

  it('失敗後計時器清掉：不會再補一個 worker-timeout', () => {
    client.requestPreview(1, 'a')
    worker(0).emit('error', {})
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS * 2)
    expect(results).toHaveLength(1)
  })
})

describe('最新 preview seq 恰得一個結果（跨 terminate／重建）', () => {
  it('逾時 → 重建 → error → 重建 → 成功：每個最新 seq 各一次', () => {
    client.requestPreview(1, 'a')
    client.requestPreview(2, 'b')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS) // 1 被取代：不回報；2 派到 #1
    worker(1).ready()
    worker(1).emit('error', {}) // 2 → error-event
    client.requestPreview(3, 'c') // 派到 #2
    worker(0).reply(okOutcome('a')) // 遲到：忽略
    worker(1).reply(okOutcome('b')) // 遲到：忽略
    worker(2).reply(okOutcome('c'))
    expect(results).toEqual([
      [2, { kind: 'worker-failed', reason: 'error-event' }],
      [3, okOutcome('c')],
    ])
  })

  it('download 逾時造成的重建不影響排隊中的最新 preview', () => {
    void client.requestDownload('d')
    client.requestPreview(1, 'a')
    client.requestPreview(2, 'b')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    worker(1).reply(okOutcome('b'))
    expect(results).toEqual([[2, okOutcome('b')]])
  })

  it('回報時 in-flight 已清空：回呼中同步 requestPreview／retry 立即派送', () => {
    client.dispose()
    let fired = false
    client = make((seq) => {
      if (seq === 1 && !fired) {
        fired = true
        client.retryPreviewWithLongerTimeout(2)
      }
    })
    client.requestPreview(1, 'a')
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS)
    expect(worker(1).posted.map((r) => r.text)).toEqual(['a'])
    worker(1).reply(okOutcome('a'))
    expect(results).toEqual([
      [1, { kind: 'worker-timeout', timeoutMs: WORKER_TIMEOUT_MS }],
      [2, okOutcome('a')],
    ])
  })

  it('回呼中同步 requestPreview（成功回應路徑）', () => {
    client.dispose()
    client = make((seq) => {
      if (seq === 1) client.requestPreview(2, 'b')
    })
    client.requestPreview(1, 'a')
    worker(0).reply(okOutcome('a'))
    expect(worker(0).last()).toMatchObject({ kind: 'preview', text: 'b' })
    worker(0).reply(okOutcome('b'))
    expect(seqsOf()).toEqual([1, 2])
  })
})

describe('dispose', () => {
  it('terminate、清計時器、待決下載結算 terminated、之後全部 no-op', async () => {
    client.requestPreview(1, 'a')
    const p1 = client.requestDownload('d1')
    const p2 = client.requestDownload('d2')
    client.dispose()
    expect(worker(0).terminated).toBe(true)
    await expect(p1).resolves.toEqual({ outcome: { kind: 'worker-failed', reason: 'terminated' } })
    await expect(p2).resolves.toEqual({ outcome: { kind: 'worker-failed', reason: 'terminated' } })
    vi.advanceTimersByTime(WORKER_TIMEOUT_MS * 3)
    worker(0).reply(okOutcome('a'), { id: worker(0).posted[0]?.id })
    client.requestPreview(2, 'b')
    await expect(client.requestDownload('d3')).resolves.toEqual({
      outcome: { kind: 'worker-failed', reason: 'terminated' },
    })
    expect(results).toEqual([])
    expect(workers).toHaveLength(1)
    client.dispose() // 冪等
  })

  it('dispose 後連快取命中的下載也不結算為結果（一律 terminated）', async () => {
    client.requestPreview(1, 'T')
    worker(0).reply(okOutcome('T'))
    client.dispose()
    await expect(client.requestDownload('T')).resolves.toEqual({
      outcome: { kind: 'worker-failed', reason: 'terminated' },
    })
  })
})
