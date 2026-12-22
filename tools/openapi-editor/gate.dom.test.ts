// @vitest-environment jsdom
/**
 * T2.3（(internal design doc) T2.3；PLAN.md r4〈輸入閘口（gate.ts）〉）：
 * 閘口在 jsdom 下對真實 `<input type="file">` change 事件與 jsdom `File` 的行為。
 *
 * jsdom 沒有 `DataTransfer`，無法以標準方式設定 `input.files`：本檔以
 * `Object.defineProperty(input, 'files', …)` 掛上 `File` 陣列後派送 `change`。
 * 呼叫端（T2.5 main.ts 的職責）以一個簡單物件模擬：成功才以單一步驟取代
 * 內容＋basename；被拒只播報、內容與 basename 不動；stale 什麼都不做。
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FILE_MAX_BYTES, GATE_MESSAGES, createGate, ignoredFilesMessage, type Gate, type GateResult } from './gate.js'

const INPUT_DIR = resolve(import.meta.dirname, '__fixtures__', 'input')

function fixtureFile(name: string, asName = name): File {
  return new File([new Uint8Array(readFileSync(join(INPUT_DIR, name)))], asName)
}

/** 模擬 main.ts：單一套用點，失敗時不碰內容與 basename。 */
interface FakeCaller {
  text: string
  base: string
  yml: boolean
  applied: number
  announcements: string[]
  results: GateResult[]
}

let input: HTMLInputElement
let gate: Gate
let caller: FakeCaller
let pending: Promise<void>[]

function setFiles(el: HTMLInputElement, files: File[]): void {
  Object.defineProperty(el, 'files', { configurable: true, value: files })
}

function choose(files: File[]): Promise<void> {
  setFiles(input, files)
  input.dispatchEvent(new Event('change', { bubbles: true }))
  return pending[pending.length - 1]!
}

beforeEach(() => {
  document.body.innerHTML = '<input type="file" id="upload" multiple accept=".yaml,.yml,.json">'
  input = document.getElementById('upload') as HTMLInputElement
  gate = createGate()
  caller = { text: 'original: true\n', base: 'original', yml: false, applied: 0, announcements: [], results: [] }
  pending = []
  input.addEventListener('change', () => {
    pending.push(
      gate.readFiles(input.files).then((r) => {
        caller.results.push(r)
        if (r.status === 'ok') {
          caller.text = r.text
          caller.base = r.base
          caller.yml = r.yml
          caller.applied++
        } else if (r.status === 'rejected') {
          caller.announcements.push(r.message)
        }
        if (r.status !== 'stale' && r.status !== 'no-file' && r.ignoredFiles > 0) {
          caller.announcements.push(ignoredFilesMessage(r.ignoredFiles))
        }
      }),
    )
  })
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('gate × <input type="file">（jsdom）', () => {
  it('jsdom File 可經 arrayBuffer 解碼：bom-crlf.yaml 正規化後取代內容與 basename', async () => {
    await choose([fixtureFile('bom-crlf.yaml', 'C:\\fakepath\\shelf.yml')])
    expect(caller.applied).toBe(1)
    expect(caller.text).toBe(readFileSync(join(INPUT_DIR, 'lf.yaml'), 'utf8'))
    expect(caller.base).toBe('shelf')
    expect(caller.yml).toBe(true)
    const r = caller.results[0]!
    expect(r.status === 'ok' && r.flags).toEqual({ hadBom: true, hadCrlf: true })
    expect(caller.announcements).toEqual([])
  })

  it('多檔：只取第一個並提示其餘被略過', async () => {
    const second = new File(['b: 2\n'], 'second.yaml')
    const spy = vi.spyOn(second, 'arrayBuffer')
    await choose([new File(['a: 1\n'], 'first.yaml'), second])
    expect(caller.text).toBe('a: 1\n')
    expect(caller.base).toBe('first')
    expect(spy).not.toHaveBeenCalled()
    expect(caller.announcements).toEqual([ignoredFilesMessage(1)])
  })

  it('超過 10 MB：不讀檔、內容與 basename 不動、播報 too-large', async () => {
    const big = new File(['a: 1\n'], 'big.yaml')
    Object.defineProperty(big, 'size', { configurable: true, value: FILE_MAX_BYTES + 1 })
    const spy = vi.spyOn(big, 'arrayBuffer')
    await choose([big])
    expect(spy).not.toHaveBeenCalled()
    expect(caller.applied).toBe(0)
    expect(caller.text).toBe('original: true\n')
    expect(caller.base).toBe('original')
    expect(caller.announcements).toEqual([GATE_MESSAGES.tooLarge])
  })

  it('UTF-16 檔：被拒並顯示友善訊息、內容不動', async () => {
    await choose([fixtureFile('utf16le-nobom.yaml')])
    expect(caller.applied).toBe(0)
    expect(caller.text).toBe('original: true\n')
    expect(caller.announcements).toEqual([GATE_MESSAGES.utf16])
  })

  it('世代競態：兩次選檔，較舊者較晚完成 → 被丟棄，內容為較新者', async () => {
    const older = new File(['older: 1\n'], 'older.yaml')
    let release!: () => void
    const gateOpen = new Promise<void>((r) => (release = r))
    const realRead = older.arrayBuffer.bind(older)
    vi.spyOn(older, 'arrayBuffer').mockImplementation(async () => {
      await gateOpen
      return realRead()
    })

    setFiles(input, [older])
    input.dispatchEvent(new Event('change'))
    const pOlder = pending[0]!
    await choose([new File(['newer: 1\n'], 'newer.yaml')])
    expect(caller.text).toBe('newer: 1\n')
    expect(caller.base).toBe('newer')

    release()
    await pOlder
    expect(caller.results.map((r) => r.status)).toEqual(['ok', 'stale'])
    expect(caller.applied).toBe(1)
    expect(caller.text).toBe('newer: 1\n')
    expect(caller.base).toBe('newer')
    expect(caller.announcements).toEqual([])
  })

  it('取消選檔（files 為空）→ no-file，什麼都不做', async () => {
    await choose([])
    expect(caller.results).toEqual([{ status: 'no-file' }])
    expect(caller.applied).toBe(0)
    expect(caller.announcements).toEqual([])
  })
})
