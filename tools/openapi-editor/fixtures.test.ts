// @vitest-environment node
/**
 * T1.10（(internal design doc) T1.10；PLAN.md r4〈輸入閘口（gate.ts）〉）：
 * `__fixtures__/` 位元組守門——「Windows checkout 下位元組不變」的自動化保證。
 *
 * - `__fixtures__/input/`：檔案來源閘口（T2.3 gate.ts）的 byte-exact 輸入，
 *   `.gitattributes` 標 `-text`（不做任何 EOL 轉換）。本檔 `EXPECTED` 表為預言機：
 *   目錄清單須與表鍵完全一致，每個檔逐 byte 相等，另逐項斷言位元組簽章
 *   （BOM、CRLF／CR 計數、UTF-16 BOM、fatal UTF-8 解碼成敗、surrogate pair）。
 *   寫檔器為私有 spike 腳本（不隨發佈），與本表逐字鏡像；兩者漂移時本檔轉紅。
 * - `__fixtures__/` 其餘文字 fixture（`text eol=lf`）不得含 `\r`。
 *
 * 對抗輸入（深巢狀、alias bomb、大整數）與 BOM／CRLF 字串層位置案例已在
 * parse／normalize／convert 測試中以 inline 產生，不另落檔。
 * publish `GENERIC_PATTERNS` 掃描在 scripts/publish-public-openapi-fixtures.test.ts
 * （私有，不隨發佈；公開匯出中不存在 scripts/publish-public-lib.mjs）。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const FIXTURES_DIR = resolve(import.meta.dirname, '__fixtures__')
const INPUT_DIR = join(FIXTURES_DIR, 'input')

// ---- 預言機：內容（原創小規格，非 OAI Petstore）----

const BASE_YAML = [
  'openapi: 3.0.3',
  'info:',
  '  title: Lantern Shelf API',
  '  description: 燈籠書架 demo',
  '  version: 0.1.0',
  'paths:',
  '  /shelves/{shelfId}:',
  '    get:',
  '      summary: Read one shelf',
  '      parameters:',
  '        - name: shelfId',
  '          in: path',
  '          required: true',
  '          schema:',
  '            type: string',
  '      responses:',
  "        '200':",
  '          description: OK',
  '',
].join('\n')

const BASE_JSON = [
  '{',
  '  "openapi": "3.1.0",',
  '  "info": { "title": "Lantern Shelf API", "version": "0.1.0" },',
  '  "paths": {}',
  '}',
  '',
].join('\n')

const ASCII_MINI = 'openapi: 3.0.3\npaths: {}\n'

const LATIN1_YAML = 'openapi: 3.0.3\ninfo:\n  title: Café Shelf API\n  version: 0.1.0\npaths: {}\n'

const NON_BMP_YAML = [
  'openapi: 3.1.0',
  'info:',
  '  title: Lantern Shelf API \u{1F4DA}',
  '  version: 0.1.0',
  'paths:',
  '  /torches:',
  '    get:',
  '      summary: List torches \u{1F526} and shelves',
  '      responses:',
  "        '200':",
  '          description: OK',
  '',
].join('\n')

const BOM8 = Buffer.from([0xef, 0xbb, 0xbf])
const crlf = (s: string): string => s.replace(/\n/g, '\r\n')
const utf8 = (s: string): Buffer => Buffer.from(s, 'utf8')
const utf16be = (s: string): Buffer => Buffer.from(s, 'utf16le').swap16()

const EXPECTED: Record<string, Buffer> = {
  'lf.yaml': utf8(BASE_YAML),
  'bom.yaml': Buffer.concat([BOM8, utf8(BASE_YAML)]),
  'crlf.yaml': utf8(crlf(BASE_YAML)),
  'bom-crlf.yaml': Buffer.concat([BOM8, utf8(crlf(BASE_YAML))]),
  'cr.yaml': utf8(BASE_YAML.replace(/\n/g, '\r')),
  'crlf.json': utf8(crlf(BASE_JSON)),
  'non-bmp.yaml': utf8(NON_BMP_YAML),
  'latin1.yaml': Buffer.from(LATIN1_YAML, 'latin1'),
  'utf16le-bom.yaml': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(BASE_YAML, 'utf16le')]),
  'utf16be-bom.yaml': Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(BASE_YAML)]),
  'utf16le-nobom.yaml': Buffer.from(ASCII_MINI, 'utf16le'),
}

// ---- helpers ----

function input(name: string): Buffer {
  return readFileSync(join(INPUT_DIR, name))
}

function count(bytes: Buffer, seq: readonly number[]): number {
  const needle = Buffer.from(seq)
  let n = 0
  for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + needle.length)) n++
  return n
}

const CR = 0x0d
const LF = 0x0a

/** 不帶 BOM 剝除的 fatal UTF-8 解碼（`ignoreBOM: true` 讓 BOM 以 U+FEFF 留在結果中）。 */
function fatalUtf8(bytes: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

/** gate.ts 契約（PLAN〈輸入閘口〉）：去 BOM、CRLF／單獨 CR → LF。 */
function gateNormalize(text: string): string {
  const noBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return noBom.replace(/\r\n?/g, '\n')
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)],
  )
}

// ---- tests ----

describe('__fixtures__/input：目錄清單與逐 byte 預言機', () => {
  it('目錄清單恰為 EXPECTED 表鍵（無多無少）', () => {
    expect(readdirSync(INPUT_DIR).sort()).toEqual(Object.keys(EXPECTED).sort())
  })

  it.each(Object.keys(EXPECTED))('%s 與預言機逐 byte 相等', (name) => {
    const onDisk = input(name)
    expect(onDisk.length).toBe(EXPECTED[name].length)
    expect(onDisk.equals(EXPECTED[name])).toBe(true)
  })
})

describe('__fixtures__/input：位元組簽章', () => {
  it('lf.yaml：無 BOM、無 CR、fatal UTF-8 可解碼且含非 ASCII（多位元組 UTF-8）', () => {
    const b = input('lf.yaml')
    expect([...b.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf])
    expect(b.includes(CR)).toBe(false)
    expect(count(b, [LF])).toBe(18)
    expect(fatalUtf8(b)).toContain('燈籠書架')
  })

  it('bom.yaml：開頭 EF BB BF、其後與 lf.yaml 相同、無 CR', () => {
    const b = input('bom.yaml')
    expect([...b.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(b.subarray(3).equals(input('lf.yaml'))).toBe(true)
    expect(b.includes(CR)).toBe(false)
    expect(fatalUtf8(b).charCodeAt(0)).toBe(0xfeff)
  })

  it.each(['crlf.yaml', 'bom-crlf.yaml', 'crlf.json'])('%s：CRLF > 0，且每個 LF 前皆為 CR（無 LF-only 行、無單獨 CR）', (name) => {
    const b = input(name)
    const crlfCount = count(b, [CR, LF])
    expect(crlfCount).toBeGreaterThan(0)
    expect(count(b, [LF])).toBe(crlfCount)
    expect(count(b, [CR])).toBe(crlfCount)
  })

  it('crlf.yaml 無 BOM；bom-crlf.yaml 有 BOM 且其後與 crlf.yaml 相同', () => {
    expect(input('crlf.yaml')[0]).not.toBe(0xef)
    const b = input('bom-crlf.yaml')
    expect([...b.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(b.subarray(3).equals(input('crlf.yaml'))).toBe(true)
  })

  it('cr.yaml：單獨 CR 換行、完全沒有 LF', () => {
    const b = input('cr.yaml')
    expect(b.includes(LF)).toBe(false)
    expect(count(b, [CR])).toBe(18)
  })

  it('UTF-8 變體經閘口正規化（去 BOM、CRLF／CR → LF）後皆等於 lf.yaml', () => {
    const base = fatalUtf8(input('lf.yaml'))
    expect(base).toBe(BASE_YAML)
    for (const name of ['bom.yaml', 'crlf.yaml', 'bom-crlf.yaml', 'cr.yaml']) {
      expect(gateNormalize(fatalUtf8(input(name))), name).toBe(base)
    }
    expect(gateNormalize(fatalUtf8(input('crlf.json')))).toBe(BASE_JSON)
    expect(JSON.parse(fatalUtf8(input('crlf.json')))).toMatchObject({ openapi: '3.1.0' })
  })

  it('non-bmp.yaml：含 4-byte UTF-8（U+1F4DA＝F0 9F 93 9A／U+1F526＝F0 9F 94 A6）、解碼後為 surrogate pair', () => {
    const b = input('non-bmp.yaml')
    expect(count(b, [0xf0, 0x9f, 0x93, 0x9a])).toBe(1)
    expect(count(b, [0xf0, 0x9f, 0x94, 0xa6])).toBe(1)
    expect(b.includes(CR)).toBe(false)
    const text = fatalUtf8(b)
    expect(text).toContain('📚')
    expect(text).toContain('🔦')
    expect(text.length - [...text].length).toBe(2) // 兩個字元各多佔 1 個 UTF-16 unit
  })

  it('latin1.yaml：含 0xE9 後接非續位元組（0x20），fatal UTF-8 解碼失敗', () => {
    const b = input('latin1.yaml')
    const at = b.indexOf(0xe9)
    expect(at).toBeGreaterThan(0)
    expect(b[at + 1]).toBe(0x20)
    expect(() => fatalUtf8(b)).toThrow(TypeError)
  })

  it('utf16le-bom.yaml：開頭 FF FE，fatal UTF-8 失敗，以 utf-16le 解碼等於 lf.yaml 內容', () => {
    const b = input('utf16le-bom.yaml')
    expect([...b.subarray(0, 2)]).toEqual([0xff, 0xfe])
    expect(() => fatalUtf8(b)).toThrow(TypeError)
    expect(new TextDecoder('utf-16le').decode(b)).toBe(BASE_YAML)
  })

  it('utf16be-bom.yaml：開頭 FE FF，fatal UTF-8 失敗，以 utf-16be 解碼等於 lf.yaml 內容', () => {
    const b = input('utf16be-bom.yaml')
    expect([...b.subarray(0, 2)]).toEqual([0xfe, 0xff])
    expect(() => fatalUtf8(b)).toThrow(TypeError)
    expect(new TextDecoder('utf-16be').decode(b)).toBe(BASE_YAML)
  })

  it('utf16le-nobom.yaml：無 BOM 純 ASCII 的 UTF-16LE「能」通過 fatal UTF-8 解碼（結果含 U+0000）——fatal 解碼擋不住此類', () => {
    const b = input('utf16le-nobom.yaml')
    expect(b[0]).not.toBe(0xff)
    expect(b[1]).toBe(0x00)
    const text = fatalUtf8(b)
    expect(text).toContain('\u0000')
    expect(text.replace(/\u0000/g, '')).toBe(ASCII_MINI)
  })
})

describe('__fixtures__ 其餘文字 fixture（text eol=lf）', () => {
  it('input/ 以外的檔案皆不含 \\r，且至少涵蓋 golden/swagger-oracle.json', () => {
    const others = walk(FIXTURES_DIR)
      .map((p) => relative(FIXTURES_DIR, p).replace(/\\/g, '/'))
      .filter((p) => !p.startsWith('input/'))
    expect(others).toContain('golden/swagger-oracle.json')
    for (const p of others) {
      expect(readFileSync(join(FIXTURES_DIR, p)).includes(CR), p).toBe(false)
    }
  })
})
