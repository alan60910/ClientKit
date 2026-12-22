/**
 * openapi-editor 解析 Worker 殼（sprint 19 T1.9；PLAN r4 R3、R11、模組表 `parse.worker.ts`）。
 *
 * 由 main.ts 以 `new Worker(new URL('./parse.worker.ts', import.meta.url), { type: 'module' })`
 * 建立（Vite 會把它與 pipeline 打包成獨立 chunk）。殼保持薄：
 * - 安裝時先送 `{ ready: true }`（parse-client 據此把 `error` 事件分成 load／error-event）。
 * - 每則請求交給 `handleRequest`（純函式，node 測試）：preview → `analyze`；download 帶
 *   `target` → `analyzeAndConvert`，否則 `analyze`。規格一律在 outcome 內以 JSON 字串回傳（R11）。
 * - `postMessage` 包 try/catch：送不出去（DataCloneError 等）改送 `{ id, failure: 'clone' }`；
 *   連 fallback 都送不出就放棄（client 以逾時收尾）。處理函式擲錯 → `{ id, failure: 'error' }`。
 *
 * 型別：專案 tsconfig 的 lib 是 DOM（不含 WebWorker，兩者並用會重複宣告），所以這裡不用
 * `/// <reference lib="webworker" />`，改以本檔的 `WorkerScopeLike` 描述用到的最小介面。
 * 自動安裝以 `'WorkerGlobalScope' in globalThis` 守衛：在 node／jsdom 匯入本檔（測試）不會安裝。
 */
import { analyze, analyzeAndConvert, capPreview } from './pipeline.js'
import { INPUT_MAX_UNITS, PREVIEW_MAX_UNITS } from './types.js'
import type { ConvertTarget, WorkerFailureResponse, WorkerMessage, WorkerReady, WorkerRequest, WorkerResponse } from './types.js'

/** Worker 全域範圍中本殼用到的部分（真環境為 DedicatedWorkerGlobalScope）。 */
export interface WorkerScopeLike {
  onmessage: ((event: { data: unknown }) => void) | null
  postMessage(message: unknown): void
}

const KINDS: ReadonlySet<unknown> = new Set<WorkerRequest['kind']>(['preview', 'download'])
const TARGETS: ReadonlySet<unknown> = new Set<ConvertTarget>(['yaml', 'json'])

/** 取出可用的請求 id（有限數字）；沒有則 null。 */
function requestId(data: unknown): number | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  const id = (data as { id?: unknown }).id
  return typeof id === 'number' && Number.isFinite(id) ? id : null
}

/**
 * 處理一則請求（純函式）。沒有可用 `id` → null（無從回覆，丟棄）；有 id 但形狀不合，或
 * `text` 超過 `INPUT_MAX_UNITS`（4M 防線在 Worker 端自守，不只靠主頁呼叫端；修復批 F7）→
 * `{ id, failure: 'bad-request' }`。preview 帶 `target` 時忽略 target。
 * （T3.8，U18）每則回應的 outcome 都經 `capPreview`：specJson 超過 `previewMaxUnits` 就不回傳
 * 該字串（改帶 `previewTooLarge`）；轉換在此之前完成，不受影響。`previewMaxUnits` 只給測試注入。
 */
export function handleRequest(
  data: unknown,
  previewMaxUnits: number = PREVIEW_MAX_UNITS,
): WorkerResponse | WorkerFailureResponse | null {
  const id = requestId(data)
  if (id === null) return null
  const { kind, text, target } = data as { kind?: unknown; text?: unknown; target?: unknown }
  if (
    !KINDS.has(kind) ||
    typeof text !== 'string' ||
    text.length > INPUT_MAX_UNITS ||
    (target !== undefined && !TARGETS.has(target))
  ) {
    return { id, failure: 'bad-request' }
  }
  if (kind === 'download' && target !== undefined) {
    const { outcome, convert } = analyzeAndConvert(text, target as ConvertTarget)
    return { id, outcome: capPreview(outcome, previewMaxUnits), convert }
  }
  return { id, outcome: capPreview(analyze(text), previewMaxUnits) }
}

function safePost(scope: WorkerScopeLike, message: WorkerMessage): boolean {
  try {
    scope.postMessage(message)
    return true
  } catch {
    return false
  }
}

/** 安裝 onmessage 並送 ready。`handle` 可注入（測試處理函式擲錯的路徑）。 */
export function installWorker(scope: WorkerScopeLike, handle: (data: unknown) => WorkerMessage | null = handleRequest): void {
  scope.onmessage = (event) => {
    const data = event.data
    let res: WorkerMessage | null
    try {
      res = handle(data)
    } catch {
      const id = requestId(data)
      res = id === null ? null : { id, failure: 'error' }
    }
    if (res === null) return
    if (safePost(scope, res)) return
    // 只有帶結果的回應才改送 clone fallback（小物件的 failure 回應送不出去就放棄）。
    if ('outcome' in res) safePost(scope, { id: res.id, failure: 'clone' })
  }
  const ready: WorkerReady = { ready: true }
  safePost(scope, ready)
}

if ('WorkerGlobalScope' in globalThis) {
  installWorker(globalThis as unknown as WorkerScopeLike)
}
