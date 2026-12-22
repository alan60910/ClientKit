/**
 * openapi-editor 的 jsdom 測試共用輔助（T3.0 自 `*.dom.test.ts` 抽出；只給測試 import，
 * 不進產品 bundle）。本檔不註冊任何 vitest hook，由各測試檔自行決定何時呼叫。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.dirname(fileURLToPath(import.meta.url))

/** 真實 `index.html` 原文。 */
export const RAW_HTML = readFileSync(path.resolve(DIR, 'index.html'), 'utf-8')

const BODY_MATCH = /<body[^>]*>([\s\S]*)<\/body>/.exec(RAW_HTML)
if (BODY_MATCH === null) throw new Error('index.html 缺少 <body>')
/** `index.html` 的 `<body>` 內容（測試以 `document.body.innerHTML = BODY_HTML` 建頁）。 */
export const BODY_HTML: string = BODY_MATCH[1]!

/** 讓出數個 macrotask（Worker 假回應、microtask 鏈、CM6 rAF 都跑完）。 */
export async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setTimeout(r, 0))
}

/** 手動時鐘：注入 `boot` 的 `setTimeout`／`clearTimeout`／`now`；`advance` 依到點順序觸發。 */
export function manualClock() {
  let t = 0
  let nextId = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: (): number => t,
    setTimeout: (fn: () => void, ms: number): unknown => {
      const id = ++nextId
      timers.set(id, { at: t + ms, fn })
      return id
    },
    clearTimeout: (h: unknown): void => {
      timers.delete(h as number)
    },
    async advance(ms: number): Promise<void> {
      const end = t + ms
      for (;;) {
        let pick: [number, { at: number; fn: () => void }] | null = null
        for (const entry of timers) {
          if (entry[1].at > end) continue
          if (pick === null || entry[1].at < pick[1].at) pick = entry
        }
        if (pick === null) break
        timers.delete(pick[0])
        t = pick[1].at
        pick[1].fn()
        await flush()
      }
      t = end
      await flush()
    },
  }
}

export type ManualClock = ReturnType<typeof manualClock>

/**
 * jsdom 沒有版面：CM6 的 measure（rAF）會呼叫 Range#getClientRects。等真實 macrotask
 * （`flush`）時 rAF 會觸發；補上空實作（不影響任何斷言的語意）。於 `beforeAll` 呼叫。
 */
export function stubRangeLayout(): void {
  const proto = Range.prototype as unknown as Record<string, unknown>
  if (typeof proto.getClientRects !== 'function') proto.getClientRects = () => []
  if (typeof proto.getBoundingClientRect !== 'function') {
    proto.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 })
  }
}
