// @vitest-environment jsdom
/**
 * T2.4（(internal design doc) r4〈下載矩陣〉；TASKS.md T2.4）：下載的 DOM 殼層與點擊流程。
 * - `triggerDownload`：一次呼叫恰一個 `<a download>` 點擊；Blob type＝MIME；延後 `revokeObjectURL`。
 *   jsdom 沒有 `URL.createObjectURL`／`revokeObjectURL`，測試自行定義 stub。錨點的預設動作（導航）
 *   jsdom 未實作，以 capture listener `preventDefault` 並計數。
 * - `createDownloadController`：假 client 驅動——待決時 busy、重入忽略（S2：一次點擊一個檔案）、
 *   點擊當下讀文字、逾時路徑、轉換失敗原因、首字元推定錯誤時的補送。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EMPTY_REASON,
  MIME_TYPES,
  REVOKE_DELAY_MS,
  RETRY_HINT_TIMEOUT,
  createDownloadController,
  triggerDownload,
  type DownloadControllerDeps,
  type DownloadFile,
} from './download.js'
import type { DownloadResult } from './parse-client.js'
import type { ClientOutcome, ConvertResult, ConvertTarget, ParseOutcome, SourceFormat } from './types.js'

const BOM = String.fromCharCode(0xfeff)
const CR = String.fromCharCode(13)

// ───────────────────────────── 共用 stub ─────────────────────────────

interface ClickRecord {
  href: string
  download: string
  connected: boolean
}

let clicks: ClickRecord[]
const onClick = (e: Event): void => {
  const a = e.target
  if (a instanceof HTMLAnchorElement) {
    clicks.push({ href: a.href, download: a.download, connected: a.isConnected })
    e.preventDefault()
  }
}

let blobs: Blob[]
let revoked: string[]
let urlCounter: number
const originalCreate = URL.createObjectURL
const originalRevoke = URL.revokeObjectURL

beforeEach(() => {
  clicks = []
  blobs = []
  revoked = []
  urlCounter = 0
  document.addEventListener('click', onClick, true)
  URL.createObjectURL = vi.fn((b: Blob) => {
    blobs.push(b)
    return `blob:http://localhost/fake-${++urlCounter}`
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = vi.fn((u: string) => {
    revoked.push(u)
  }) as typeof URL.revokeObjectURL
})

afterEach(() => {
  document.removeEventListener('click', onClick, true)
  URL.createObjectURL = originalCreate
  URL.revokeObjectURL = originalRevoke
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function readBlob(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = (): void => resolve(String(r.result))
    r.onerror = (): void => reject(r.error)
    r.readAsText(b)
  })
}

// ───────────────────────────── triggerDownload ─────────────────────────────

describe('triggerDownload', () => {
  const file: DownloadFile = { filename: 'pet.yaml', mimeType: 'application/yaml', text: 'openapi: 3.0.0\n' }

  it('一次呼叫恰一個錨點點擊；download 屬性＝檔名；href＝object URL；點擊時錨點在文件中，之後移除', () => {
    triggerDownload(document, file)
    expect(clicks).toEqual([{ href: 'blob:http://localhost/fake-1', download: 'pet.yaml', connected: true }])
    expect(document.querySelectorAll('a').length).toBe(0)
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('Blob type 為 MIME（不是 text/html），內容為檔案文字', async () => {
    triggerDownload(document, { filename: 'x.json', mimeType: MIME_TYPES.json, text: '{"a":"中文"}\n' })
    expect(blobs).toHaveLength(1)
    expect(blobs[0]!.type).toBe('application/json')
    expect(blobs[0]!.type).not.toMatch(/html/)
    expect(await readBlob(blobs[0]!)).toBe('{"a":"中文"}\n')
  })

  it('revokeObjectURL 不在同一個 task 內呼叫，而是 REVOKE_DELAY_MS 後撤銷同一個 URL', () => {
    vi.useFakeTimers()
    triggerDownload(document, file)
    expect(revoked).toEqual([])
    vi.advanceTimersByTime(REVOKE_DELAY_MS - 1)
    expect(revoked).toEqual([])
    vi.advanceTimersByTime(1)
    expect(revoked).toEqual(['blob:http://localhost/fake-1'])
  })

  it('可注入 URL API 與計時器', () => {
    const scheduled: Array<[() => void, number]> = []
    const api = { createObjectURL: vi.fn(() => 'blob:injected'), revokeObjectURL: vi.fn() }
    triggerDownload(document, file, { url: api, setTimeout: (fn, ms) => scheduled.push([fn, ms]) })
    expect(clicks.map((c) => c.href)).toEqual(['blob:injected'])
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(scheduled.map(([, ms]) => ms)).toEqual([REVOKE_DELAY_MS])
    scheduled[0]![0]()
    expect(api.revokeObjectURL).toHaveBeenCalledWith('blob:injected')
  })

  it('click() 擲錯：錨點仍移除、仍排程撤銷，錯誤往上拋', () => {
    const scheduled: Array<() => void> = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw new Error('boom')
    })
    expect(() => triggerDownload(document, file, { setTimeout: (fn) => scheduled.push(fn) })).toThrow('boom')
    expect(document.querySelectorAll('a').length).toBe(0)
    expect(scheduled).toHaveLength(1)
    scheduled[0]!()
    expect(revoked).toEqual(['blob:http://localhost/fake-1'])
  })

  it('連續呼叫兩次 → 兩個點擊、兩個不同 URL（每次呼叫恰一個檔案）', () => {
    triggerDownload(document, file)
    triggerDownload(document, { ...file, filename: 'b.yaml' })
    expect(clicks.map((c) => c.download)).toEqual(['pet.yaml', 'b.yaml'])
    expect(new Set(clicks.map((c) => c.href)).size).toBe(2)
  })
})

// ───────────────────────────── createDownloadController ─────────────────────────────

function renderable(source: SourceFormat, unsafe = 0): ParseOutcome {
  return {
    kind: 'ok',
    source,
    version: { field: 'openapi', raw: '3.0.0' },
    specJson: '{}',
    unsafeIntegers: Array.from({ length: unsafe }, () => ({
      pointer: '/x',
      raw: '9223372036854775807',
      from: 0,
      to: 19,
      line: 1,
      col: 1,
    })),
    unsafeIntegerTotal: unsafe,
    degraded: [],
  }
}

interface PendingCall {
  text: string
  target: ConvertTarget | undefined
  timeoutMs: number | undefined
  resolve: (r: DownloadResult) => void
}

function fakeClient(): { calls: PendingCall[]; requestDownload: DownloadControllerDeps['client']['requestDownload'] } {
  const calls: PendingCall[] = []
  return {
    calls,
    requestDownload: (text, target, options) =>
      new Promise<DownloadResult>((resolve) => {
        calls.push({ text, target, timeoutMs: options?.timeoutMs, resolve })
      }),
  }
}

function setup(initialText: string, basename = { base: 'pet', yml: false }) {
  const client = fakeClient()
  let text = initialText
  const busy: boolean[] = []
  const notices: string[][] = []
  const errors: string[] = []
  const files: DownloadFile[] = []
  const getText = vi.fn(() => text)
  const controller = createDownloadController({
    client,
    getText,
    getBasename: () => basename,
    onBusyChange: (b) => busy.push(b),
    onNotice: (n) => notices.push(n),
    onError: (m) => errors.push(m),
    trigger: (f) => files.push(f),
  })
  return {
    client,
    controller,
    busy,
    notices,
    errors,
    files,
    getText,
    setText: (t: string): void => {
      text = t
    },
  }
}

/** 讓 controller 內的 await 往下走。 */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const okConvert = (target: ConvertTarget, text: string, unsafeIntegerCount = 0): ConvertResult => ({
  ok: true,
  target,
  text,
  unsafeIntegerCount,
  degraded: [],
})

const YAML_TEXT = `openapi: 3.0.0${CR}\ninfo: {}\n`
const JSON_TEXT = '{"openapi":"3.0.0"}'

describe('createDownloadController — busy 與重入', () => {
  it('待決時 busy＝true（兩鈕停用），結算後 false；isBusy 同步', async () => {
    const t = setup(YAML_TEXT)
    const p = t.controller.download('yaml')
    expect(t.busy).toEqual([true])
    expect(t.controller.isBusy()).toBe(true)
    t.client.calls[0]!.resolve({ outcome: renderable('yaml') })
    expect(await p).toBe('downloaded')
    expect(t.busy).toEqual([true, false])
    expect(t.controller.isBusy()).toBe(false)
  })

  it('待決中再點（同鈕或另一鈕）→ ignored：不讀文字、不送請求、不排隊；最後只產生一個檔案', async () => {
    const t = setup(YAML_TEXT)
    const p1 = t.controller.download('yaml')
    expect(await t.controller.download('json')).toBe('ignored')
    expect(await t.controller.download('yaml')).toBe('ignored')
    expect(t.getText).toHaveBeenCalledTimes(1)
    expect(t.client.calls).toHaveLength(1)
    t.client.calls[0]!.resolve({ outcome: renderable('yaml') })
    expect(await p1).toBe('downloaded')
    await flush()
    expect(t.files).toHaveLength(1)
    expect(t.client.calls).toHaveLength(1)
    expect(t.busy).toEqual([true, false])
  })

  it('結算後可再下載；每次點擊都讀當下文字', async () => {
    const t = setup('a: 1\n')
    const p1 = t.controller.download('yaml')
    t.client.calls[0]!.resolve({ outcome: renderable('yaml') })
    await p1
    t.setText('b: 2\n')
    const p2 = t.controller.download('yaml')
    expect(t.client.calls[1]!.text).toBe('b: 2\n')
    t.client.calls[1]!.resolve({ outcome: renderable('yaml') })
    await p2
    expect(t.files.map((f) => f.text)).toEqual(['a: 1\n', 'b: 2\n'])
  })
})

describe('createDownloadController — 點擊當下的快照', () => {
  it('文字與 basename 都在第一個 await 之前快照：待決期間換檔名，下載仍用點擊當下的名字', async () => {
    const client = fakeClient()
    let basename = { base: 'before', yml: true }
    const getBasename = vi.fn(() => basename)
    const files: DownloadFile[] = []
    const c = createDownloadController({
      client,
      getText: () => YAML_TEXT,
      getBasename,
      onBusyChange: () => {},
      onNotice: () => {},
      onError: () => {},
      trigger: (f) => files.push(f),
    })
    const p = c.download('yaml')
    expect(getBasename).toHaveBeenCalledTimes(1)
    basename = { base: 'after', yml: false }
    client.calls[0]!.resolve({ outcome: renderable('yaml') })
    expect(await p).toBe('downloaded')
    expect(files.map((f) => f.filename)).toEqual(['before.yml'])
    expect(getBasename).toHaveBeenCalledTimes(1)
  })
})

describe('createDownloadController — 矩陣套用於點擊當下的新結果', () => {
  it('YAML 原文：不帶 target；檔名 .yaml、application/yaml；LF', async () => {
    const t = setup(YAML_TEXT)
    const p = t.controller.download('yaml')
    expect(t.client.calls[0]).toMatchObject({ text: YAML_TEXT, target: undefined, timeoutMs: undefined })
    t.client.calls[0]!.resolve({ outcome: renderable('yaml') })
    expect(await p).toBe('downloaded')
    expect(t.files).toEqual([{ filename: 'pet.yaml', mimeType: 'application/yaml', text: 'openapi: 3.0.0\ninfo: {}\n' }])
    expect(t.errors).toEqual([])
    expect(t.notices).toEqual([])
  })

  it('.yml 來源下載 YAML 保留 .yml；下載 JSON 一律 .json', async () => {
    const t = setup('a: 1\n', { base: 'spec', yml: true })
    const p1 = t.controller.download('yaml')
    t.client.calls[0]!.resolve({ outcome: renderable('yaml') })
    await p1
    const p2 = t.controller.download('json')
    t.client.calls[1]!.resolve({ outcome: renderable('yaml'), convert: okConvert('json', '{"a":1}\n') })
    await p2
    expect(t.files.map((f) => f.filename)).toEqual(['spec.yml', 'spec.json'])
  })

  it('YAML→JSON 轉換：帶 target json；用 convert.text；大整數告知在 trigger 之後', async () => {
    const order: string[] = []
    const client = fakeClient()
    const c = createDownloadController({
      client,
      getText: () => 'x: 9223372036854775807\n',
      getBasename: () => ({ base: 'pet', yml: false }),
      onBusyChange: () => {},
      onNotice: (n) => order.push(`notice:${n.length}`),
      onError: (m) => order.push(`error:${m}`),
      trigger: (f) => order.push(`trigger:${f.filename}:${f.mimeType}:${f.text}`),
    })
    const p = c.download('json')
    expect(client.calls[0]!.target).toBe('json')
    client.calls[0]!.resolve({ outcome: renderable('yaml', 1), convert: okConvert('json', '{"x":9223372036854775807}\n', 1) })
    expect(await p).toBe('downloaded')
    expect(order).toEqual(['trigger:pet.json:application/json:{"x":9223372036854775807}\n', 'notice:1'])
  })

  it('轉換失敗 → onError(Worker 的 reason)，不 trigger', async () => {
    const t = setup(YAML_TEXT)
    const p = t.controller.download('json')
    t.client.calls[0]!.resolve({
      outcome: renderable('yaml'),
      convert: { ok: false, target: 'json', reason: '展開後內容過大，無法轉換。' },
    })
    expect(await p).toBe('failed')
    expect(t.errors).toEqual(['展開後內容過大，無法轉換。'])
    expect(t.files).toEqual([])
    expect(t.busy).toEqual([true, false])
  })

  it('新結果與舊按鈕狀態不同（例：打字後變成語法錯誤）→ 依新結果停用：onError，不 trigger', async () => {
    const t = setup('a: [\n')
    const p = t.controller.download('json')
    t.client.calls[0]!.resolve({
      outcome: { kind: 'syntax-error', source: 'yaml', diagnostics: [] },
      convert: { ok: false, target: 'json', reason: 'worker reason' },
    })
    expect(await p).toBe('failed')
    expect(t.errors).toHaveLength(1)
    expect(t.errors[0]).toMatch(/語法錯誤/)
    expect(t.files).toEqual([])
  })

  it('empty → onError(沒有內容)', async () => {
    const t = setup('   ')
    const p = t.controller.download('yaml')
    t.client.calls[0]!.resolve({ outcome: { kind: 'empty', source: 'yaml', diagnostics: [] } })
    expect(await p).toBe('failed')
    expect(t.errors).toEqual([EMPTY_REASON])
  })
})

describe('createDownloadController — 首字元推定錯誤時的補送', () => {
  const FLOW = '{openapi: 3.0.0, info: {title: t}}'

  it('`{` 開頭的 YAML flow mapping 下載 JSON：推定同格式不帶 target → 新結果是 YAML 來源 → 以同一份快照補送一次帶 target 的請求，只產生一個檔案', async () => {
    const t = setup(FLOW)
    const p = t.controller.download('json')
    expect(t.client.calls[0]!.target).toBeUndefined()
    t.setText('changed after click')
    t.client.calls[0]!.resolve({ outcome: renderable('yaml') })
    await flush()
    expect(t.client.calls).toHaveLength(2)
    expect(t.client.calls[1]).toMatchObject({ text: FLOW, target: 'json' })
    expect(t.busy).toEqual([true])
    t.client.calls[1]!.resolve({ outcome: renderable('yaml'), convert: okConvert('json', '{\n  "openapi": "3.0.0"\n}\n') })
    expect(await p).toBe('downloaded')
    expect(t.files).toEqual([{ filename: 'pet.json', mimeType: 'application/json', text: '{\n  "openapi": "3.0.0"\n}\n' }])
    expect(t.busy).toEqual([true, false])
    expect(t.getText).toHaveBeenCalledTimes(1)
  })

  it('同上但下載 YAML：推定為轉換而帶 target yaml → 新結果是 YAML 來源（原文格）→ 用快照原文，不用 convert.text、不補送', async () => {
    const t = setup(FLOW)
    const p = t.controller.download('yaml')
    expect(t.client.calls[0]!.target).toBe('yaml')
    t.client.calls[0]!.resolve({ outcome: renderable('yaml'), convert: okConvert('yaml', 'NOT THIS') })
    expect(await p).toBe('downloaded')
    expect(t.client.calls).toHaveLength(1)
    expect(t.files.map((f) => f.text)).toEqual([FLOW])
  })

  it('補送的請求逾時 → 重試提示、不 trigger（第一筆已知是 YAML 來源，不退回首字元推定把 flow mapping 當 JSON 原文下載）；下一次以 20 s 重試', async () => {
    const t = setup(FLOW)
    const p = t.controller.download('json')
    t.client.calls[0]!.resolve({ outcome: renderable('yaml') })
    await flush()
    t.client.calls[1]!.resolve({ outcome: { kind: 'worker-timeout', timeoutMs: 10_000 } })
    expect(await p).toBe('failed')
    expect(t.files).toEqual([])
    expect(t.errors).toEqual([RETRY_HINT_TIMEOUT])
    expect(t.busy).toEqual([true, false])
    void t.controller.download('json')
    expect(t.client.calls[2]).toMatchObject({ timeoutMs: 20_000 })
  })
})

describe('createDownloadController — 逾時／失敗', () => {
  it('逾時、同格式：下載原文（以首字元推定來源）', async () => {
    const t = setup(` ${BOM}{"a":1}`)
    const p = t.controller.download('json')
    t.client.calls[0]!.resolve({ outcome: { kind: 'worker-timeout', timeoutMs: 10_000 } })
    expect(await p).toBe('downloaded')
    expect(t.files).toEqual([{ filename: 'pet.json', mimeType: 'application/json', text: ` ${BOM}{"a":1}` }])
  })

  it('逾時、轉換格：onError(重試提示)，不 trigger；下一次點擊以 20 s 時限重試，取得結果後恢復預設', async () => {
    const t = setup(JSON_TEXT)
    const p1 = t.controller.download('yaml')
    expect(t.client.calls[0]).toMatchObject({ target: 'yaml', timeoutMs: undefined })
    t.client.calls[0]!.resolve({ outcome: { kind: 'worker-timeout', timeoutMs: 10_000 } })
    expect(await p1).toBe('failed')
    expect(t.errors).toEqual([RETRY_HINT_TIMEOUT])
    expect(t.files).toEqual([])

    const p2 = t.controller.download('yaml')
    expect(t.client.calls[1]).toMatchObject({ target: 'yaml', timeoutMs: 20_000 })
    t.client.calls[1]!.resolve({ outcome: renderable('json'), convert: okConvert('yaml', 'openapi: 3.0.0\n') })
    expect(await p2).toBe('downloaded')

    const p3 = t.controller.download('json')
    expect(t.client.calls[2]).toMatchObject({ target: undefined, timeoutMs: undefined })
    t.client.calls[2]!.resolve({ outcome: renderable('json') })
    await p3
    expect(t.files.map((f) => f.filename)).toEqual(['pet.yaml', 'pet.json'])
  })

  it('空白內容＋逾時 → onError(沒有內容)，不 trigger', async () => {
    const t = setup('  \n')
    const p = t.controller.download('yaml')
    t.client.calls[0]!.resolve({ outcome: { kind: 'worker-timeout', timeoutMs: 10_000 } })
    expect(await p).toBe('failed')
    expect(t.errors).toEqual([EMPTY_REASON])
    expect(t.files).toEqual([])
  })

  it('worker-failed（含 terminated）→ 轉換格 onError、同格式照樣下載', async () => {
    for (const reason of ['load', 'error-event', 'clone', 'terminated'] as const) {
      const t = setup(YAML_TEXT)
      const outcome: ClientOutcome = { kind: 'worker-failed', reason }
      const p1 = t.controller.download('json')
      t.client.calls[0]!.resolve({ outcome })
      expect(await p1).toBe('failed')
      expect(t.errors).toHaveLength(1)
      const p2 = t.controller.download('yaml')
      t.client.calls[1]!.resolve({ outcome })
      expect(await p2).toBe('downloaded')
      expect(t.files).toHaveLength(1)
    }
  })
})

describe('createDownloadController — 例外', () => {
  it('trigger 擲錯 → onError(下載失敗：…)，busy 釋放，之後仍可下載', async () => {
    const client = fakeClient()
    const errors: string[] = []
    const busy: boolean[] = []
    let fail = true
    const c = createDownloadController({
      client,
      getText: () => 'a: 1\n',
      getBasename: () => ({ base: 'x', yml: false }),
      onBusyChange: (b) => busy.push(b),
      onNotice: () => {},
      onError: (m) => errors.push(m),
      trigger: () => {
        if (fail) throw new Error('blocked')
      },
    })
    const p = c.download('yaml')
    client.calls[0]!.resolve({ outcome: renderable('yaml') })
    expect(await p).toBe('failed')
    expect(errors).toEqual(['下載失敗：blocked'])
    expect(busy).toEqual([true, false])
    expect(c.isBusy()).toBe(false)
    fail = false
    const p2 = c.download('yaml')
    client.calls[1]!.resolve({ outcome: renderable('yaml') })
    expect(await p2).toBe('downloaded')
  })

  it('getText 擲錯 → onError，busy 釋放，沒有送請求', async () => {
    const client = fakeClient()
    const errors: string[] = []
    const busy: boolean[] = []
    const c = createDownloadController({
      client,
      getText: () => {
        throw new Error('no view')
      },
      getBasename: () => ({ base: 'x', yml: false }),
      onBusyChange: (b) => busy.push(b),
      onNotice: () => {},
      onError: (m) => errors.push(m),
      trigger: () => {},
    })
    expect(await c.download('yaml')).toBe('failed')
    expect(errors).toEqual(['下載失敗：no view'])
    expect(busy).toEqual([true, false])
    expect(client.calls).toHaveLength(0)
  })
})

describe('整合：controller ＋ triggerDownload', () => {
  it('一次點擊恰一個 `<a download>` 點擊；重入的點擊不產生第二個', async () => {
    const client = fakeClient()
    const c = createDownloadController({
      client,
      getText: () => `${BOM}a: 1${CR}\n`,
      getBasename: () => ({ base: 'pet', yml: true }),
      onBusyChange: () => {},
      onNotice: () => {},
      onError: () => {},
      trigger: (f) => triggerDownload(document, f, { setTimeout: () => undefined }),
    })
    const p = c.download('yaml')
    void c.download('yaml')
    void c.download('json')
    client.calls[0]!.resolve({ outcome: renderable('yaml') })
    await p
    await flush()
    expect(clicks).toEqual([{ href: 'blob:http://localhost/fake-1', download: 'pet.yml', connected: true }])
    expect(blobs).toHaveLength(1)
    expect(blobs[0]!.type).toBe('application/yaml')
    expect(await readBlob(blobs[0]!)).toBe('a: 1\n')
  })
})
