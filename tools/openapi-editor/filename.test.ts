// @vitest-environment node
/**
 * T1.4（(internal design doc)〈檔名（`filename.ts`）〉固定管線
 * 八步；TASKS.md T1.4）：每步至少一個邊界案例，另以「全 fixture 不變式」
 * 與「草稿名 round-trip」兩組性質測試兜底——單點期望值只釘個案，不變式
 * 才擋得住步驟之間的交互（例如第 6 步去尾空白後重新造出保留名）。
 *
 * 不可見字元一律以 `\u` 跳脫書寫，不放字面（避免原始碼本身被 bidi 字元
 * 誤導閱讀）。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BASENAME,
  MAX_BASENAME_UNITS,
  downloadFilename,
  draftName,
  sanitizeBasename,
} from './filename.js'

/**
 * 原始碼守門（sprint 19 修復批 F7；Trojan Source 類）：openapi-editor 的所有 `.ts` 原始碼不得含
 * 這些字元的**實際字元**（跳脫序列不受影響）。以 code point 數值列舉，本檔自身也不放字面。
 */
const FORBIDDEN_CODE_POINTS: readonly number[] = [
  0x200e, 0x200f, 0x061c, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x2028, 0x2029,
  0xfeff,
]

describe('原始碼不含隱形／方向控制字元的實際字元', () => {
  const dir = import.meta.dirname
  const files = readdirSync(dir).filter((n) => n.endsWith('.ts'))

  it('掃描範圍涵蓋本目錄全部 .ts（含 filename.ts 與本測試檔）', () => {
    expect(files).toContain('filename.ts')
    expect(files).toContain('filename.test.ts')
  })

  it.each(files)('%s', (name) => {
    const text = readFileSync(join(dir, name), 'utf-8')
    const hits: string[] = []
    const lines = text.split('\n')
    lines.forEach((line, i) => {
      for (let j = 0; j < line.length; j++) {
        const c = line.charCodeAt(j)
        if (FORBIDDEN_CODE_POINTS.includes(c)) {
          hits.push(`${i + 1}:${j + 1} U+${c.toString(16).toUpperCase().padStart(4, '0')}`)
        }
      }
    })
    expect(hits).toEqual([])
  })
})

type Case = [raw: unknown, base: string, yml: boolean]

const STEP1_PATH: Case[] = [
  ['dir/sub/api.yaml', 'api', false],
  ['D:\\work\\api.json', 'api', false],
  ['a/b\\c.yml', 'c', true],
  ['a\\b/c.yaml', 'c', false],
  ['dir/', DEFAULT_BASENAME, false],
  ['/', DEFAULT_BASENAME, false],
  ['\\\\server\\share\\spec', 'spec', false],
]

const STEP2_EXT: Case[] = [
  ['a.YAML', 'a', false],
  ['a.YML', 'a', true],
  ['a.Json', 'a', false],
  ['a.yaml.yaml', 'a.yaml', false],
  ['a.yml.yaml', 'a.yml', false],
  ['a.yaml.yml', 'a.yaml', true],
  ['.yaml', DEFAULT_BASENAME, false],
  ['.yml', DEFAULT_BASENAME, true],
  ['.json', DEFAULT_BASENAME, false],
  ['a.txt', 'a.txt', false],
  ['a.yamlx', 'a.yamlx', false],
  ['ayaml', 'ayaml', false],
  // 第 2 步只看原字串結尾；第 6 步去尾點後露出的 `.yaml` 不再剝。
  ['a.yaml.', 'a.yaml', false],
  // 第 2 步在第 3 步之前：被方向標記隔開的副檔名不會被認出。
  ['a.y\u200Eaml', 'a.yaml', false],
  ['api.yaml\u200E', 'api.yaml', false],
]

const STEP3_STRIP: Case[] = [
  ['a\u202Ab\u202Bc\u202Cd\u202De\u202Ef', 'abcdef', false],
  ['a\u2066b\u2067c\u2068d\u2069e', 'abcde', false],
  ['a\u200Eb\u200Fc\u061Cd', 'abcd', false],
  ['a\u0000b\tc\nd\re\u001Ff', 'abcdef', false],
  ['a\u007Fb\u0080c\u0085d\u009Fe', 'abcde', false],
  ['a<b>c:d"e|f?g*h.yaml', 'abcdefgh', false],
  ['evil\u202Elmy.json', 'evillmy', false],
]

const STEP4_RESERVED: Case[] = [
  ['CON', 'CON_', false],
  ['con.yaml', 'con_', false],
  ['CON.backup', 'CON_.backup', false],
  ['CON.backup.yml', 'CON_.backup', true],
  ['com1', 'com1_', false],
  ['Lpt9.x.y', 'Lpt9_.x.y', false],
  ['COM0', 'COM0_', false],
  ['LPT0.json', 'LPT0_', false],
  ['PRN', 'PRN_', false],
  ['aux', 'aux_', false],
  ['NuL', 'NuL_', false],
  ['COM\u00B9', 'COM\u00B9_', false],
  ['lpt\u00B2.a', 'lpt\u00B2_.a', false],
  ['COM\u00B3', 'COM\u00B3_', false],
  ['CONIN$', 'CONIN$_', false],
  ['conout$.yaml', 'conout$_', false],
  // 主幹結尾空白：比對時去尾空白，底線插在保留字正後方。
  ['NUL ', 'NUL_', false],
  ['CON .backup', 'CON_ .backup', false],
  ['com1 .yaml', 'com1_', false],
  ['CON .', 'CON_', false],
  // 第 3 步造出的保留名由第 4 步接住。
  ['CON:', 'CON_', false],
  ['C<O>N', 'CON_', false],
  ['C\u202EON', 'CON_', false],
  // 不命中。
  ['CONSOLE', 'CONSOLE', false],
  ['COM10', 'COM10', false],
  ['xCON', 'xCON', false],
  ['CON_', 'CON_', false],
  ['backup.CON', 'backup.CON', false],
]

const A = 'a'
const EMOJI = '\u{1F600}' // 兩個 UTF-16 code unit
const STEP5_TRUNCATE: Case[] = [
  [A.repeat(150), A.repeat(100), false],
  [A.repeat(100), A.repeat(100), false],
  [A.repeat(100) + '.yaml', A.repeat(100), false],
  // 代理對跨在第 100 個 unit 邊界：整對捨棄。
  [A.repeat(99) + EMOJI + 'b', A.repeat(99), false],
  // 代理對剛好落在 99–100：完整保留。
  [A.repeat(98) + EMOJI + 'b', A.repeat(98) + EMOJI, false],
  // 截斷後露出結尾點／空白，第 6 步去掉。
  [A.repeat(99) + '.' + 'x'.repeat(20), A.repeat(99), false],
  [A.repeat(98) + ' .' + 'x'.repeat(20), A.repeat(98), false],
  // 截斷切進主幹後，第 6 步去尾空白重新露出保留名——由收尾防護接住。
  ['CON' + ' '.repeat(97) + 'x', 'CON_', false],
]

const STEP6_TRAILING: Case[] = [
  ['a. . .', 'a', false],
  ['a\u3000', 'a', false],
  ['a\u00A0', 'a', false],
  ['a...', 'a', false],
  ['a...yaml', 'a', false],
  ['a.b. .yml', 'a.b', true],
  ['  a  ', '  a', false],
]

const STEP7_EMPTY: Case[] = [
  ['', DEFAULT_BASENAME, false],
  ['   ', DEFAULT_BASENAME, false],
  ['...', DEFAULT_BASENAME, false],
  ['. . .yaml', DEFAULT_BASENAME, false],
  ['<>:"|?*', DEFAULT_BASENAME, false],
  ['\u202E\u200E\u2066', DEFAULT_BASENAME, false],
  ['  .yml', DEFAULT_BASENAME, true],
]

/** storage 讀回的怪值（非字串一律退預設）。 */
const WEIRD: Case[] = [
  [null, DEFAULT_BASENAME, false],
  [undefined, DEFAULT_BASENAME, false],
  [123, DEFAULT_BASENAME, false],
  [true, DEFAULT_BASENAME, false],
  [{}, DEFAULT_BASENAME, false],
  [['a.yml'], DEFAULT_BASENAME, false],
  [{ toString: () => 'evil.yml' }, DEFAULT_BASENAME, false],
  [Symbol('x'), DEFAULT_BASENAME, false],
  ['x'.repeat(1_000_000), 'x'.repeat(100), false],
  ['<'.repeat(10_000), DEFAULT_BASENAME, false],
  ['\u0000'.repeat(500) + '.json', DEFAULT_BASENAME, false],
]

const GROUPS: Array<[string, Case[]]> = [
  ['1 去路徑', STEP1_PATH],
  ['2 剝一層副檔名', STEP2_EXT],
  ['3 去控制／bidi／方向標記／Windows 非法字元', STEP3_STRIP],
  ['4 Windows 保留名', STEP4_RESERVED],
  ['5 截斷 100', STEP5_TRUNCATE],
  ['6 去結尾點與空白', STEP6_TRAILING],
  ['7 空值退 openapi', STEP7_EMPTY],
  ['storage 讀回怪值', WEIRD],
]

const ALL: Case[] = GROUPS.flatMap(([, cases]) => cases)

const label = (raw: unknown): string => {
  if (typeof raw !== 'string') return typeof raw
  const shown = raw.length > 40 ? `${raw.slice(0, 20)}…(${raw.length})` : raw
  return JSON.stringify(shown)
}

describe('sanitizeBasename 逐步邊界', () => {
  for (const [name, cases] of GROUPS) {
    describe(`步驟 ${name}`, () => {
      it.each(cases.map((c) => [label(c[0]), ...c] as const))('%s', (_l, raw, base, yml) => {
        expect(sanitizeBasename(raw)).toEqual({ base, yml })
      })
    })
  }
})

const FORBIDDEN = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069<>:"/\\|?*]/
const RESERVED = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9\u00B9\u00B2\u00B3])$/i

describe('sanitizeBasename 不變式（全 fixture）', () => {
  it.each(ALL.map((c) => [label(c[0]), c[0]] as const))('%s', (_l, raw) => {
    const { base, yml } = sanitizeBasename(raw)
    expect(typeof yml).toBe('boolean')
    expect(base.length).toBeGreaterThan(0)
    expect(base.length).toBeLessThanOrEqual(MAX_BASENAME_UNITS)
    expect(base).not.toMatch(FORBIDDEN)
    expect(base).not.toMatch(/[.\s]$/)
    expect(base.split('.')[0]!.replace(/\s+$/, '')).not.toMatch(RESERVED)
    // 無孤立代理（含截斷切半）
    expect(base).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
  })
})

describe('draftName round-trip：sanitizeBasename(draftName(b, y)) ＝ { b, y }', () => {
  const pairs = ALL.flatMap((c) => {
    const { base } = sanitizeBasename(c[0])
    return [
      [label(c[0]), base, false],
      [label(c[0]), base, true],
    ] as const
  })
  it.each(pairs)('%s → %j yml=%s', (_l, base, yml) => {
    expect(sanitizeBasename(draftName(base, yml))).toEqual({ base, yml })
  })

  it('draftName 字面：yml → .yml，否則 .yaml', () => {
    expect(draftName('api', true)).toBe('api.yml')
    expect(draftName('api', false)).toBe('api.yaml')
    expect(draftName('a.yaml', false)).toBe('a.yaml.yaml')
  })
})

describe('步驟 8 downloadFilename：副檔名只由下載格式決定', () => {
  it.each([
    ['api', 'yaml', false, 'api.yaml'],
    ['api', 'yaml', true, 'api.yml'],
    ['api', 'json', false, 'api.json'],
    ['api', 'json', true, 'api.json'],
    ['a.yaml', 'json', false, 'a.yaml.json'],
    [DEFAULT_BASENAME, 'yaml', false, 'openapi.yaml'],
  ] as const)('(%j, %s, yml=%s) → %j', (base, format, yml, expected) => {
    expect(downloadFilename(base, format, yml)).toBe(expected)
  })

  it('端到端：來源 .YML 下載 YAML 保留 .yml、下載 JSON 換成 .json', () => {
    const { base, yml } = sanitizeBasename('C:\\specs\\Pet Store.YML')
    expect(downloadFilename(base, 'yaml', yml)).toBe('Pet Store.yml')
    expect(downloadFilename(base, 'json', yml)).toBe('Pet Store.json')
  })

  it('端到端：來源 .json 下載 YAML 得 .yaml', () => {
    const { base, yml } = sanitizeBasename('api.json')
    expect(downloadFilename(base, 'yaml', yml)).toBe('api.yaml')
  })

  it('端到端：非字串退預設', () => {
    const { base, yml } = sanitizeBasename(undefined)
    expect(downloadFilename(base, 'json', yml)).toBe('openapi.json')
  })
})

describe('常數', () => {
  it('預設 basename 與長度上限', () => {
    expect(DEFAULT_BASENAME).toBe('openapi')
    expect(MAX_BASENAME_UNITS).toBe(100)
  })
})
