// @vitest-environment node
/**
 * T2.3（(internal design doc) T2.3；PLAN.md r4〈輸入閘口（gate.ts）〉、
 * R4、〈主頁狀態模型〉`too-long` 列、〈檔名〉）：檔案來源閘口的純邏輯測試。
 *
 * - `__fixtures__/input/` 每個檔都走一次閘口，對照下方 `FIXTURE_OUTCOMES` 表
 *   （目錄清單須與表鍵一致，新增 fixture 未登記即轉紅）。
 * - 10 MB 邊界以假 `size` 驗證（不實際配置 10 MB），並斷言超限時不讀檔。
 * - 4,000,000 units 邊界在**正規化之後**計算：CRLF→LF 可讓檔案落回上限內；
 *   surrogate pair 計 2 units。
 * - 讀檔世代號：只有最新一次讀取可套用，較舊者回 `stale`。
 *
 * 不使用 `\u` 跳脫（Write 工具會把它寫成實際字元）：NUL、BOM 與 astral 字元
 * 一律以 `String.fromCharCode`／`String.fromCodePoint`／數字位元組陣列構造。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { STATE_STRINGS } from './state.js'
import { INPUT_MAX_UNITS } from './types.js'
import {
  FILE_MAX_BYTES,
  GATE_MESSAGES,
  createGate,
  decodeBytes,
  fitsFileSize,
  fitsLength,
  gateBytes,
  gateDraftText,
  ignoredFilesMessage,
  normalizeNewlines,
  normalizeText,
  type GateFile,
  type GateResult,
} from './gate.js'

const INPUT_DIR = resolve(import.meta.dirname, '__fixtures__', 'input')

const NUL = String.fromCharCode(0)
const BOM = String.fromCharCode(0xfeff)
const BOOKS = String.fromCodePoint(0x1f4da)

function fixture(name: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(join(INPUT_DIR, name)))
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

/** lf.yaml 的文字（無 BOM、LF），所有 UTF-8 YAML 變體正規化後都應等於它。 */
const LF_TEXT = new TextDecoder('utf-8', { fatal: true }).decode(fixture('lf.yaml'))

/** 結構型假檔：可控 `size` 與 `arrayBuffer`，不需真的配置大檔。 */
function fakeFile(
  name: string,
  bytes: Uint8Array,
  opts: { size?: number; arrayBuffer?: () => Promise<ArrayBuffer> } = {},
): GateFile & { arrayBuffer: ReturnType<typeof vi.fn> } {
  const read =
    opts.arrayBuffer ??
    (async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer)
  return { name, size: opts.size ?? bytes.byteLength, arrayBuffer: vi.fn(read) }
}

interface Deferred {
  promise: Promise<ArrayBuffer>
  resolve: (bytes: Uint8Array) => void
  reject: (err: unknown) => void
}

function deferred(): Deferred {
  let resolveFn!: (v: ArrayBuffer) => void
  let rejectFn!: (e: unknown) => void
  const promise = new Promise<ArrayBuffer>((res, rej) => {
    resolveFn = res
    rejectFn = rej
  })
  return {
    promise,
    resolve: (bytes) => resolveFn(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer),
    reject: rejectFn,
  }
}

function expectOk(r: GateResult): Extract<GateResult, { status: 'ok' }> {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(r)}`)
  return r
}

function expectRejected(r: GateResult): Extract<GateResult, { status: 'rejected' }> {
  if (r.status !== 'rejected') throw new Error(`expected rejected, got ${JSON.stringify(r).slice(0, 200)}`)
  return r
}

// ---------------------------------------------------------------------------

type FixtureOutcome =
  | { ok: true; text: 'lf' | 'json' | 'own'; hadBom: boolean; hadCrlf: boolean }
  | { ok: false; reason: 'not-utf8' | 'utf16' }

const FIXTURE_OUTCOMES: Record<string, FixtureOutcome> = {
  'lf.yaml': { ok: true, text: 'lf', hadBom: false, hadCrlf: false },
  'bom.yaml': { ok: true, text: 'lf', hadBom: true, hadCrlf: false },
  'crlf.yaml': { ok: true, text: 'lf', hadBom: false, hadCrlf: true },
  'bom-crlf.yaml': { ok: true, text: 'lf', hadBom: true, hadCrlf: true },
  'cr.yaml': { ok: true, text: 'lf', hadBom: false, hadCrlf: true },
  'crlf.json': { ok: true, text: 'json', hadBom: false, hadCrlf: true },
  'non-bmp.yaml': { ok: true, text: 'own', hadBom: false, hadCrlf: false }, // 內容另行斷言
  'latin1.yaml': { ok: false, reason: 'not-utf8' },
  'utf16le-bom.yaml': { ok: false, reason: 'utf16' },
  'utf16be-bom.yaml': { ok: false, reason: 'utf16' },
  'utf16le-nobom.yaml': { ok: false, reason: 'utf16' },
}

describe('__fixtures__/input 全數經閘口', () => {
  it('目錄清單恰為 FIXTURE_OUTCOMES 表鍵', () => {
    expect(readdirSync(INPUT_DIR).sort()).toEqual(Object.keys(FIXTURE_OUTCOMES).sort())
  })

  it.each(Object.keys(FIXTURE_OUTCOMES))('%s', async (name) => {
    const expected = FIXTURE_OUTCOMES[name]!
    const bytes = fixture(name)
    const before = Uint8Array.from(bytes)
    const r = await createGate().readFiles([new File([bytes], name)])
    expect(bytes).toEqual(before) // 閘口不改動輸入

    if (!expected.ok) {
      const rej = expectRejected(r)
      expect(rej.reason).toBe(expected.reason)
      expect(rej.message).toBe(expected.reason === 'utf16' ? GATE_MESSAGES.utf16 : GATE_MESSAGES.notUtf8)
      expect(rej.ignoredFiles).toBe(0)
      return
    }

    const ok = expectOk(r)
    expect(ok.origin).toBe('file')
    expect(ok.flags).toEqual({ hadBom: expected.hadBom, hadCrlf: expected.hadCrlf })
    expect(ok.text.includes('\r')).toBe(false)
    expect(ok.text.charCodeAt(0)).not.toBe(0xfeff)
    expect(ok.ignoredFiles).toBe(0)
    expect(ok.base).toBe(name.replace(/\.(yaml|json)$/, ''))
    expect(ok.yml).toBe(false)
    if (expected.text === 'own') {
      expect(ok.text).toContain(BOOKS)
      expect(ok.text.length - [...ok.text].length).toBe(2)
    } else if (expected.text === 'lf') {
      expect(ok.text).toBe(LF_TEXT)
    } else {
      expect(JSON.parse(ok.text)).toMatchObject({ openapi: '3.1.0' })
      expect(ok.text.endsWith('}\n')).toBe(true)
    }
  })

  it('UTF-16 三檔的訊息為同一則友善訊息，提示另存為 UTF-8', () => {
    expect(GATE_MESSAGES.utf16).toContain('UTF-16')
    expect(GATE_MESSAGES.utf16).toContain('UTF-8')
    expect(GATE_MESSAGES.notUtf8).toContain('UTF-8')
    expect(GATE_MESSAGES.utf16).not.toBe(GATE_MESSAGES.notUtf8)
  })
})

describe('decodeBytes', () => {
  it('fatal UTF-8：成功時保留 BOM 字元（由 normalizeText 統一剝除）', () => {
    const r = decodeBytes(fixture('bom.yaml'))
    expect(r).toEqual({ ok: true, text: BOM + LF_TEXT })
  })

  it('FF FE／FE FF 開頭 → utf16（即使其後內容不足以判斷）', () => {
    expect(decodeBytes(new Uint8Array([0xff, 0xfe]))).toEqual({ ok: false, reason: 'utf16' })
    expect(decodeBytes(new Uint8Array([0xfe, 0xff, 0x00, 0x61]))).toEqual({ ok: false, reason: 'utf16' })
  })

  it('解碼成功但含 U+0000（無 BOM 的 ASCII UTF-16）→ utf16', () => {
    expect(decodeBytes(new Uint8Array([0x61, 0x00, 0x62, 0x00]))).toEqual({ ok: false, reason: 'utf16' })
  })

  it('解碼失敗且含 0x00 位元組（無 BOM、含非 ASCII 的 UTF-16LE）→ utf16', () => {
    // "é\n" 的 UTF-16LE：E9 00 0A 00——E9 後接 00 不是續位元組，fatal 失敗
    expect(decodeBytes(new Uint8Array([0xe9, 0x00, 0x0a, 0x00]))).toEqual({ ok: false, reason: 'utf16' })
  })

  it('解碼失敗且無 0x00 → not-utf8', () => {
    expect(decodeBytes(new Uint8Array([0x61, 0xe9, 0x20]))).toEqual({ ok: false, reason: 'not-utf8' })
  })

  it('空位元組 → 空字串', () => {
    expect(decodeBytes(new Uint8Array(0))).toEqual({ ok: true, text: '' })
  })
})

describe('normalizeNewlines／normalizeText', () => {
  it('CRLF 與單獨 CR 皆轉 LF；LF 不動', () => {
    expect(normalizeNewlines('a\r\nb\rc\nd\r\r\n')).toBe('a\nb\nc\nd\n\n')
    expect(normalizeNewlines('')).toBe('')
  })

  it('剝除一個前導 BOM 並回報 hadBom；非前導的 U+FEFF 保留', () => {
    expect(normalizeText(BOM + 'a' + BOM)).toEqual({ text: 'a' + BOM, flags: { hadBom: true, hadCrlf: false } })
    expect(normalizeText(BOM + BOM + 'a')).toEqual({ text: BOM + 'a', flags: { hadBom: true, hadCrlf: false } })
  })

  it('hadCrlf：CRLF 或單獨 CR 任一出現即為 true（下載一律 LF，皆須告知）', () => {
    expect(normalizeText('a\r\nb').flags.hadCrlf).toBe(true)
    expect(normalizeText('a\rb').flags.hadCrlf).toBe(true)
    expect(normalizeText('a\nb').flags).toEqual({ hadBom: false, hadCrlf: false })
  })
})

describe('檔案大小上限（10 MB，讀檔前檢查）', () => {
  it('FILE_MAX_BYTES＝10 × 1024 × 1024；fitsFileSize 邊界', () => {
    expect(FILE_MAX_BYTES).toBe(10 * 1024 * 1024)
    expect(fitsFileSize(FILE_MAX_BYTES)).toBe(true)
    expect(fitsFileSize(FILE_MAX_BYTES + 1)).toBe(false)
    expect(fitsFileSize(0)).toBe(true)
  })

  it('訊息單一來源：tooLarge 的「10 MB」由 FILE_MAX_BYTES 衍生（字串不變）；tooLong 即 STATE_STRINGS.tooLong', () => {
    expect(GATE_MESSAGES.tooLarge).toBe('檔案超過 10 MB 上限，未載入。')
    expect(GATE_MESSAGES.tooLong).toBe(STATE_STRINGS.tooLong)
    const src = readFileSync(resolve(import.meta.dirname, 'gate.ts'), 'utf-8')
    expect(src).not.toContain("'檔案超過 10 MB")
    expect(src).not.toContain("tooLong: '")
  })

  it('size＝10 MB 通過並讀檔', async () => {
    const f = fakeFile('ok.yaml', utf8('a: 1\n'), { size: FILE_MAX_BYTES })
    const ok = expectOk(await createGate().readFiles([f]))
    expect(ok.text).toBe('a: 1\n')
    expect(f.arrayBuffer).toHaveBeenCalledTimes(1)
  })

  it('size＝10 MB＋1 → too-large，且完全不讀檔', async () => {
    const f = fakeFile('big.yaml', utf8('a: 1\n'), { size: FILE_MAX_BYTES + 1 })
    const rej = expectRejected(await createGate().readFiles([f]))
    expect(rej.reason).toBe('too-large')
    expect(rej.message).toBe(GATE_MESSAGES.tooLarge)
    expect(f.arrayBuffer).not.toHaveBeenCalled()
  })
})

describe('結果長度上限（INPUT_MAX_UNITS，正規化後計）', () => {
  it('INPUT_MAX_UNITS＝4,000,000；fitsLength 邊界', () => {
    expect(INPUT_MAX_UNITS).toBe(4_000_000)
    expect(fitsLength('a'.repeat(INPUT_MAX_UNITS))).toBe(true)
    expect(fitsLength('a'.repeat(INPUT_MAX_UNITS + 1))).toBe(false)
  })

  it('恰 4,000,000 units 通過；4,000,001 → too-long（閘口自行回報）', () => {
    const ok = expectOk(gateBytes(utf8('a'.repeat(4_000_000)), 'x.yaml'))
    expect(ok.text.length).toBe(4_000_000)
    const rej = expectRejected(gateBytes(utf8('a'.repeat(4_000_001)), 'x.yaml'))
    expect(rej.reason).toBe('too-long')
    expect(rej.message).toBe(GATE_MESSAGES.tooLong)
    expect(GATE_MESSAGES.tooLong).toBe('內容超過上限，變更未套用')
  })

  it('CRLF→LF 讓原始 4,000,001 units 落回 4,000,000 → 通過', () => {
    const ok = expectOk(gateBytes(utf8('a'.repeat(3_999_999) + '\r\n'), 'x.yaml'))
    expect(ok.text.length).toBe(4_000_000)
    expect(ok.flags.hadCrlf).toBe(true)
  })

  it('正規化後仍 4,000,001 → too-long', () => {
    expect(expectRejected(gateBytes(utf8('a'.repeat(4_000_000) + '\r\n'), 'x.yaml')).reason).toBe('too-long')
  })

  it('BOM 剝除後不計入長度', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('a'.repeat(10))])
    const ok = expectOk(gateBytes(bytes, 'x.yaml'))
    expect(ok.text.length).toBe(10)
    const big = expectOk(gateBytes(utf8(BOM + 'a'.repeat(4_000_000)), 'x.yaml'))
    expect(big.text.length).toBe(4_000_000)
    expect(big.flags.hadBom).toBe(true)
  })

  it('surrogate pair 計 2 units：2,000,000 個 astral 字元恰好通過，多 1 unit 即 too-long', () => {
    const astral = BOOKS.repeat(2_000_000)
    const ok = expectOk(gateBytes(utf8(astral), 'x.yaml'))
    expect(ok.text.length).toBe(4_000_000)
    expect(expectRejected(gateBytes(utf8(astral + 'a'), 'x.yaml')).reason).toBe('too-long')
  })
})

describe('gateBytes：檢查順序與 basename', () => {
  it('basename 經 sanitizeBasename：去路徑、剝副檔名、記錄 .yml', () => {
    const ok = expectOk(gateBytes(utf8('a: 1\n'), 'C:\\fakepath\\my spec.YML'))
    expect(ok.base).toBe('my spec')
    expect(ok.yml).toBe(true)
  })

  it('空檔案通過（交給 parse 判為 empty）', () => {
    const ok = expectOk(gateBytes(new Uint8Array(0), 'empty.yaml'))
    expect(ok.text).toBe('')
  })

  it('含 NUL 的 UTF-8 文字 → utf16 友善訊息', () => {
    const rej = expectRejected(gateBytes(utf8('a: 1' + NUL + '\n'), 'x.yaml'))
    expect(rej.reason).toBe('utf16')
  })
})

describe('還原草稿路徑（字串來源）', () => {
  it('正規化換行、剝 BOM、basename 由儲存名淨化', () => {
    const ok = expectOk(gateDraftText(BOM + 'a\r\nb\rc', 'spec.yml'))
    expect(ok).toEqual({
      status: 'ok',
      origin: 'draft',
      text: 'a\nb\nc',
      base: 'spec',
      yml: true,
      flags: { hadBom: true, hadCrlf: true },
      ignoredFiles: 0,
    })
  })

  it('儲存名非字串 → 預設 basename', () => {
    const ok = expectOk(gateDraftText('a', 42))
    expect(ok.base).toBe('openapi')
    expect(ok.yml).toBe(false)
  })

  it('長度上限同檔案路徑：4,000,001 → too-long；CRLF 收斂後恰 4,000,000 → 通過', () => {
    expect(expectRejected(gateDraftText('a'.repeat(4_000_001), 'x.yaml')).reason).toBe('too-long')
    expect(expectOk(gateDraftText('a'.repeat(3_999_999) + '\r\n', 'x.yaml')).text.length).toBe(4_000_000)
  })

  it('草稿含 U+0000 不拒絕（NUL 啟發式只用於位元組來源）', () => {
    expect(expectOk(gateDraftText('a' + NUL, 'x.yaml')).text).toBe('a' + NUL)
  })

  it('gate.readDraft 等同 gateDraftText', () => {
    expect(createGate().readDraft('a\r\n', 'd.yaml')).toEqual(gateDraftText('a\r\n', 'd.yaml'))
  })
})

describe('多檔：只取第一個', () => {
  it('成功時 ignoredFiles＝其餘數量、basename 取第一個', async () => {
    const files = [fakeFile('first.yaml', utf8('a: 1\n')), fakeFile('second.yaml', utf8('b: 2\n')), fakeFile('third.yml', utf8('c'))]
    const ok = expectOk(await createGate().readFiles(files))
    expect(ok.text).toBe('a: 1\n')
    expect(ok.base).toBe('first')
    expect(ok.ignoredFiles).toBe(2)
    expect(files[1]!.arrayBuffer).not.toHaveBeenCalled()
    expect(files[2]!.arrayBuffer).not.toHaveBeenCalled()
  })

  it('第一個被拒時也回報 ignoredFiles', async () => {
    const files = [fakeFile('big.yaml', utf8('a'), { size: FILE_MAX_BYTES + 1 }), fakeFile('ok.yaml', utf8('b'))]
    const rej = expectRejected(await createGate().readFiles(files))
    expect(rej.reason).toBe('too-large')
    expect(rej.ignoredFiles).toBe(1)
  })

  it('空清單／null → no-file（不帶訊息）', async () => {
    expect(await createGate().readFiles([])).toEqual({ status: 'no-file' })
    expect(await createGate().readFiles(null)).toEqual({ status: 'no-file' })
  })

  it('ignoredFilesMessage 帶出略過數量', () => {
    expect(ignoredFilesMessage(3)).toContain('3')
    expect(ignoredFilesMessage(1)).not.toBe(ignoredFilesMessage(2))
  })
})

describe('讀檔失敗', () => {
  it('arrayBuffer 拒絕 → read-failed（不擲錯）', async () => {
    const f = fakeFile('x.yaml', utf8(''), { arrayBuffer: () => Promise.reject(new Error('NotReadableError')) })
    const rej = expectRejected(await createGate().readFiles([f]))
    expect(rej.reason).toBe('read-failed')
    expect(rej.message).toBe(GATE_MESSAGES.readFailed)
  })
})

describe('讀檔世代號（只有最新一次讀取可套用）', () => {
  it('較舊的讀取較晚完成 → stale；較新者正常套用', async () => {
    const gate = createGate()
    const slow = deferred()
    const pA = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => slow.promise })])
    const rB = await gate.readFiles([fakeFile('b.yaml', utf8('b: 1\n'))])
    expect(expectOk(rB).base).toBe('b')
    slow.resolve(utf8('a: 1\n'))
    expect(await pA).toEqual({ status: 'stale' })
  })

  it('依序讀取（前一次已完成才開始下一次）：兩次皆 ok', async () => {
    const gate = createGate()
    expect((await gate.readFiles([fakeFile('a.yaml', utf8('a'))])).status).toBe('ok')
    expect((await gate.readFiles([fakeFile('b.yaml', utf8('b'))])).status).toBe('ok')
  })

  it('重疊讀取、較舊者先完成：較舊者仍為 stale（較新者已開始即取代），較新者 ok', async () => {
    const gate = createGate()
    const sA = deferred()
    const sB = deferred()
    const pA = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => sA.promise })])
    const pB = gate.readFiles([fakeFile('b.yaml', utf8(''), { arrayBuffer: () => sB.promise })])
    sA.resolve(utf8('a'))
    expect(await pA).toEqual({ status: 'stale' })
    sB.resolve(utf8('b'))
    expect(expectOk(await pB).text).toBe('b')
  })

  it('被取代的讀取即使內容會被拒，也回 stale（不播報舊錯誤）', async () => {
    const gate = createGate()
    const slow = deferred()
    const pA = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => slow.promise })])
    await gate.readFiles([fakeFile('b.yaml', utf8('b'))])
    slow.resolve(fixture('latin1.yaml'))
    expect(await pA).toEqual({ status: 'stale' })
  })

  it('被取代的讀取即使 arrayBuffer 拒絕，也回 stale', async () => {
    const gate = createGate()
    const slow = deferred()
    const pA = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => slow.promise })])
    gate.invalidate()
    slow.reject(new Error('boom'))
    expect(await pA).toEqual({ status: 'stale' })
  })

  it('較新的上傳即使因 too-large 被拒，也使較舊的讀取失效', async () => {
    const gate = createGate()
    const slow = deferred()
    const pA = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => slow.promise })])
    expect(expectRejected(await gate.readFiles([fakeFile('big.yaml', utf8(''), { size: FILE_MAX_BYTES + 1 })])).reason).toBe(
      'too-large',
    )
    slow.resolve(utf8('a'))
    expect(await pA).toEqual({ status: 'stale' })
  })

  it('readDraft 與 invalidate() 也推進世代', async () => {
    const gate = createGate()
    const s1 = deferred()
    const p1 = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => s1.promise })])
    gate.readDraft('draft', 'd.yaml')
    s1.resolve(utf8('a'))
    expect(await p1).toEqual({ status: 'stale' })

    const s2 = deferred()
    const p2 = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => s2.promise })])
    gate.invalidate()
    s2.resolve(utf8('a'))
    expect(await p2).toEqual({ status: 'stale' })
  })

  it('空清單（取消選檔）不推進世代：進行中的讀取照常套用', async () => {
    const gate = createGate()
    const slow = deferred()
    const pA = gate.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => slow.promise })])
    expect(await gate.readFiles([])).toEqual({ status: 'no-file' })
    slow.resolve(utf8('a: 1\n'))
    expect(expectOk(await pA).text).toBe('a: 1\n')
  })

  it('各 gate 實例的世代號互相獨立', async () => {
    const g1 = createGate()
    const g2 = createGate()
    const slow = deferred()
    const p = g1.readFiles([fakeFile('a.yaml', utf8(''), { arrayBuffer: () => slow.promise })])
    await g2.readFiles([fakeFile('b.yaml', utf8('b'))])
    slow.resolve(utf8('a'))
    expect((await p).status).toBe('ok')
  })
})
