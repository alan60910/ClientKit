/**
 * openapi-editor 主頁端解析 client（sprint 19 T1.9）。
 *
 * 來源：(internal design doc)（r4）R3（逾時 10 s／重試 20 s、逾時即 terminate 重建、
 * 只對實際派送計時）、R11（規格只以 JSON 字串跨界，已在 `ParseOutcome.specJson`）、模組表
 * `parse-client.ts`、〈主頁狀態模型〉非 parse 結果表、〈下載矩陣〉（下載＝點擊當下重新解析）。
 *
 * 純模組：不 import DOM；Worker 以工廠注入（`WorkerLike`），計時器可注入（測試用假計時器）。
 * app.ts 的接法（`now` 為可注入的單調時鐘）：
 *   createParseClient({
 *     createWorker: () => new Worker(new URL('./parse.worker.ts', import.meta.url), { type: 'module' }),
 *     onPreviewResult: (seq, outcome) => dispatch({ type: 'parse-result', seq, outcome, now: now() }),
 *   })
 *
 * ── 規則 ──
 * 1. 一個 Worker、同時只有一筆 in-flight。Worker 延遲建立：第一次派送時才建；逾時／失敗後
 *    丟掉，下一次派送再建（因此「被波及的另一類請求」就是排隊者，在新 Worker 上自動派送）。
 * 2. preview：latest-wins，單格「下一筆」。新請求取代排隊者；被取代的 seq 永遠不回報。
 *    in-flight 的 preview 若回應時已不是最新 seq，也不回報（結果仍寫入重用快取）。
 *    `seq` 由呼叫端配發、必須嚴格遞增；非遞增的 `requestPreview` 直接忽略。
 *    保證：**最新的 seq 恰得一個結果**（outcome、worker-timeout、worker-failed 或 request-rejected），
 *    跨 terminate／重建亦然；唯一例外是 `dispose()`。
 * 3. download：不參與 latest-wins、不經 `onPreviewResult`、不被 preview 取消。多筆依點擊順序
 *    FIFO，各自結算（一次點擊＝一個 promise＝一個結果）。注意 S2：同分頁沒有新手勢的第二次
 *    程式下載可能不落地——兩個下載同時待決時會在最後一次點擊後接連結算，所以 UI 應在
 *    promise 結算前停用下載按鈕，不讓兩筆同時待決。兩類都在排隊時**先派 download**
 *    （使用者正在等這次點擊；持續打字不會讓下載餓死）。
 * 4. 重用：不帶 target 的 download，文字與「最近完成的 **preview** 解析」相同 → 不派送、
 *    直接以該 outcome 結算。請求時與輪到派送時各檢查一次。帶 target 的 download 一律派送。
 *    快取只有一格、**只由 preview 的完成寫入**（含被取代而不回報者），逾時與失敗不寫。
 *    download 的結果（outcome 與可能上億字元的 convert 文字）結算後即交給呼叫端，本模組
 *    不保留任何參照（修復批 F7）；preview 快取的 outcome 與交給主頁的是同一個物件，不另佔記憶體。
 * 5. 逾時：只對派送中的那筆計時（預設 `WORKER_TIMEOUT_MS`；請求可帶 `timeoutMs`）。到點 →
 *    `terminate()`、丟掉 Worker、該筆結算 `{kind:'worker-timeout', timeoutMs}`、派送下一筆。
 *    「以較長時限重試」：`retryPreviewWithLongerTimeout(newSeq)` 以最新預覽文字、
 *    `WORKER_RETRY_TIMEOUT_MS` 重派。**必須用新 seq**——state.ts 對同一 seq 的第二個結果
 *    一律丟棄，所以 app.ts 要先送 `parse-scheduled{newSeq}` 再呼叫。下載的重試：
 *    `requestDownload(text, target, { timeoutMs: WORKER_RETRY_TIMEOUT_MS })`。
 * 6. 失敗（一律丟掉並 terminate 該 Worker，in-flight 那筆結算為 worker-failed，**不自動重試
 *    同一筆**——避免同一份內容反覆打掛 Worker；排隊者照常在新 Worker 上派送，每筆最多消耗
 *    一次，所以永久壞掉的 Worker 也不會形成迴圈）：
 *    - 工廠擲錯 → `load`；該 Worker 尚未送來任何訊息（含 `ready`）就出現 `error` 事件 → `load`
 *      （module 載入／求值失敗）；之後的 `error` 事件 → `error-event`。
 *    - `messageerror`、Worker 回 `{failure:'clone'}`、主頁端 `postMessage` 擲錯 → `clone`。
 *    - Worker 回 `{failure:'error'}`，或 `{failure:'bad-request'}` 而請求文字未超過上限（形狀
 *      不合＝協定錯誤）→ `error-event`。
 *    沒有 in-flight 時的 `error`／`messageerror` 只丟掉該 Worker。
 *    例外（T3.0）：`bad-request` 且該筆 `text.length > INPUT_MAX_UNITS`（Worker 端的 4M 自守）
 *    → 該筆結算 `{kind:'request-rejected'}`；Worker 沒壞，**不** terminate、照常派送下一筆，
 *    也不寫重用快取。
 * 7. 已丟掉的 Worker（含 terminate 者）送來的任何訊息、未知 id、形狀不合的訊息一律忽略
 *    （in-flight 那筆繼續等，最後由逾時收尾）。id 跨 Worker 單調遞增。
 * 8. 回報前先清掉 in-flight：`onPreviewResult` 內可同步呼叫 `requestPreview`／retry。
 *    回呼擲錯不會卡住佇列：先推進佇列，再把（第一個）錯誤拋給觸發者。
 * 9. `dispose()`：清計時器、terminate、丟掉排隊的 preview；待決與之後的下載一律結算為
 *    `worker-failed{terminated}`（promise 永不 reject、永不懸置）；之後不再回報任何 preview。
 */
import {
  INPUT_MAX_UNITS,
  WORKER_RETRY_TIMEOUT_MS,
  WORKER_TIMEOUT_MS,
  type ClientOutcome,
  type ConvertResult,
  type ConvertTarget,
  type ParseKind,
  type ParseOutcome,
  type WorkerFailure,
  type WorkerRequest,
} from './types.js'

/** Worker 事件中本模組會讀的部分（`MessageEvent.data`；error 事件不讀內容）。 */
export interface WorkerEventLike {
  readonly data?: unknown
}

/** 瀏覽器 `Worker` 的最小子集（`Worker` 可直接指派給它）。 */
export interface WorkerLike {
  postMessage(message: WorkerRequest): void
  terminate(): void
  addEventListener(type: 'message' | 'error' | 'messageerror', listener: (event: WorkerEventLike) => void): void
}

export interface ParseClientDeps {
  /** 建立新 Worker；擲錯視為 `worker-failed{load}`。 */
  createWorker: () => WorkerLike
  /** 最新 preview seq 的結果（恰一次）。 */
  onPreviewResult: (seq: number, outcome: ClientOutcome) => void
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
}

export interface RequestOptions {
  /** 派送後的時限（ms）；預設 `WORKER_TIMEOUT_MS`。 */
  timeoutMs?: number
}

export interface DownloadResult {
  outcome: ClientOutcome
  /** 請求帶 `target` 且解析完成時才有（停用格為 `{ ok: false, reason }`）。 */
  convert?: ConvertResult
}

export interface ParseClient {
  requestPreview(seq: number, text: string, options?: RequestOptions): void
  /** 以最新預覽文字、20 s 時限重派；`seq` 須為新配發者。沒有可重試的內容時回 false。 */
  retryPreviewWithLongerTimeout(seq: number): boolean
  requestDownload(text: string, target?: ConvertTarget, options?: RequestOptions): Promise<DownloadResult>
  dispose(): void
}

interface PreviewJob {
  readonly kind: 'preview'
  readonly seq: number
  readonly text: string
  readonly timeoutMs: number
}

interface DownloadJob {
  readonly kind: 'download'
  readonly text: string
  readonly target: ConvertTarget | undefined
  readonly timeoutMs: number
  readonly resolve: (r: DownloadResult) => void
}

type Job = PreviewJob | DownloadJob

interface InFlight {
  readonly id: number
  readonly job: Job
  readonly timer: unknown
}

/** 最近完成的 preview 解析（只有一格）。 */
interface CacheEntry {
  readonly text: string
  readonly outcome: ParseOutcome
}

const PARSE_KINDS: ReadonlySet<unknown> = new Set<ParseKind>([
  'ok',
  'object-unknown-version',
  'syntax-error',
  'empty',
  'not-object',
  'multi-document',
  'normalize-rejected',
])
const TARGETS: ReadonlySet<unknown> = new Set<ConvertTarget>(['yaml', 'json'])

const failed = (reason: Extract<WorkerFailure, { kind: 'worker-failed' }>['reason']): WorkerFailure => ({
  kind: 'worker-failed',
  reason,
})

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isOutcome(v: unknown): v is ParseOutcome {
  return isRecord(v) && PARSE_KINDS.has(v.kind) && typeof v.source === 'string'
}

function isConvert(v: unknown): v is ConvertResult {
  return isRecord(v) && typeof v.ok === 'boolean' && TARGETS.has(v.target)
}

function timeoutOf(options: RequestOptions | undefined): number {
  const t = options?.timeoutMs
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : WORKER_TIMEOUT_MS
}

export function createParseClient(deps: ParseClientDeps): ParseClient {
  const setTimer = deps.setTimeout ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimeout ?? ((h: unknown): void => clearTimeout(h as Parameters<typeof clearTimeout>[0]))

  let disposed = false
  let worker: WorkerLike | null = null
  /** 目前 Worker 是否送來過任何訊息（含 ready）：區分 load 與 error-event。 */
  let heard = false
  let nextId = 0
  let inflight: InFlight | null = null
  let previewSlot: PreviewJob | null = null
  const downloads: DownloadJob[] = []
  let latestSeq: number | null = null
  let lastPreviewText: string | null = null
  let cache: CacheEntry | null = null

  function dropWorker(): void {
    const w = worker
    worker = null
    heard = false
    if (w) {
      try {
        w.terminate()
      } catch {
        // 已失效的 Worker：忽略
      }
    }
  }

  function reuse(job: DownloadJob): DownloadResult | null {
    if (job.target !== undefined || cache === null || cache.text !== job.text) return null
    return { outcome: cache.outcome }
  }

  function deliver(job: Job, outcome: ClientOutcome, convert?: ConvertResult): void {
    if (job.kind === 'download') {
      job.resolve(convert === undefined ? { outcome } : { outcome, convert })
      return
    }
    if (!disposed && job.seq === latestSeq) deps.onPreviewResult(job.seq, outcome)
  }

  /** 結算 in-flight（先清掉它再回報，回報後派送下一筆）。 */
  function settle(outcome: ClientOutcome, convert?: ConvertResult): void {
    const cur = inflight
    if (cur === null) return
    inflight = null
    clearTimer(cur.timer)
    try {
      deliver(cur.job, outcome, convert)
    } finally {
      pump()
    }
  }

  function takeNext(): Job | null {
    if (downloads.length > 0) return downloads.shift() ?? null
    const p = previewSlot
    previewSlot = null
    return p
  }

  function pump(): void {
    // 立即結算（工廠／postMessage 擲錯）時回呼若擲錯：先把佇列推進完，最後再拋出第一個錯誤。
    const errors: unknown[] = []
    const deliverNow = (job: Job, outcome: ClientOutcome): void => {
      try {
        deliver(job, outcome)
      } catch (error) {
        errors.push(error)
      }
    }
    drain(deliverNow)
    if (errors.length > 0) throw errors[0]
  }

  function drain(deliverNow: (job: Job, outcome: ClientOutcome) => void): void {
    while (!disposed && inflight === null) {
      const job = takeNext()
      if (job === null) return
      if (job.kind === 'download') {
        const hit = reuse(job)
        if (hit !== null) {
          job.resolve(hit)
          continue
        }
      }
      if (worker === null) {
        let w: WorkerLike
        try {
          w = deps.createWorker()
        } catch {
          deliverNow(job, failed('load'))
          continue
        }
        bind(w)
        worker = w
        heard = false
      }
      const id = ++nextId
      const req: WorkerRequest =
        job.kind === 'download' && job.target !== undefined
          ? { id, kind: job.kind, text: job.text, target: job.target }
          : { id, kind: job.kind, text: job.text }
      try {
        worker.postMessage(req)
      } catch {
        dropWorker()
        deliverNow(job, failed('clone'))
        continue
      }
      const timer = setTimer(() => onTimeout(id), job.timeoutMs)
      inflight = { id, job, timer }
    }
  }

  function onTimeout(id: number): void {
    if (disposed || inflight === null || inflight.id !== id) return
    const { timeoutMs } = inflight.job
    dropWorker()
    settle({ kind: 'worker-timeout', timeoutMs })
  }

  function onFailure(reason: 'load' | 'error-event' | 'clone'): void {
    dropWorker()
    if (inflight !== null) settle(failed(reason))
    else pump()
  }

  function onMessage(data: unknown): void {
    heard = true
    if (!isRecord(data) || inflight === null || data.id !== inflight.id) return
    const job = inflight.job
    if ('failure' in data) {
      if (data.failure === 'clone') onFailure('clone')
      else if (data.failure === 'bad-request' && job.text.length > INPUT_MAX_UNITS) {
        // Worker 自守的長度防線（不是故障）：Worker 照常可用，不 terminate、不寫快取（T3.0）。
        settle({ kind: 'request-rejected' })
      } else if (data.failure === 'error' || data.failure === 'bad-request') onFailure('error-event')
      return
    }
    if (!isOutcome(data.outcome)) return
    const convert = job.kind === 'download' && job.target !== undefined && isConvert(data.convert) ? data.convert : undefined
    if (job.kind === 'preview') cache = { text: job.text, outcome: data.outcome }
    settle(data.outcome, job.kind === 'download' && job.target !== undefined ? convert : undefined)
  }

  function bind(w: WorkerLike): void {
    // 每個 Worker 實例各自的 handler：已丟掉的實例（w !== worker）一律忽略。
    w.addEventListener('message', (e) => {
      if (!disposed && w === worker) onMessage(e.data)
    })
    w.addEventListener('error', () => {
      if (!disposed && w === worker) onFailure(heard ? 'error-event' : 'load')
    })
    w.addEventListener('messageerror', () => {
      if (!disposed && w === worker) onFailure('clone')
    })
  }

  function requestPreview(seq: number, text: string, options?: RequestOptions): void {
    if (disposed || (latestSeq !== null && seq <= latestSeq)) return
    latestSeq = seq
    lastPreviewText = text
    previewSlot = { kind: 'preview', seq, text, timeoutMs: timeoutOf(options) }
    pump()
  }

  return {
    requestPreview,

    retryPreviewWithLongerTimeout(seq: number): boolean {
      if (disposed || lastPreviewText === null || (latestSeq !== null && seq <= latestSeq)) return false
      requestPreview(seq, lastPreviewText, { timeoutMs: WORKER_RETRY_TIMEOUT_MS })
      return true
    },

    requestDownload(text: string, target?: ConvertTarget, options?: RequestOptions): Promise<DownloadResult> {
      if (disposed) return Promise.resolve({ outcome: failed('terminated') })
      return new Promise<DownloadResult>((resolve) => {
        const job: DownloadJob = { kind: 'download', text, target, timeoutMs: timeoutOf(options), resolve }
        const hit = reuse(job)
        if (hit !== null) {
          resolve(hit)
          return
        }
        downloads.push(job)
        pump()
      })
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      const cur = inflight
      inflight = null
      if (cur !== null) clearTimer(cur.timer)
      dropWorker()
      previewSlot = null
      const pending: DownloadJob[] = []
      if (cur !== null && cur.job.kind === 'download') pending.push(cur.job)
      pending.push(...downloads.splice(0))
      for (const job of pending) job.resolve({ outcome: failed('terminated') })
    },
  }
}
