// @vitest-environment node
/**
 * T2.4（(internal design doc) r4〈下載矩陣〉、R4、R5、〈檔名〉第 8 步；TASKS.md T2.4）：
 * 下載的純邏輯部分——按鈕矩陣（每一格一個測試）、檔名／MIME、告知、LF／無 BOM。
 * DOM 殼層（`triggerDownload`）與點擊流程（`createDownloadController`）見 `download.dom.test.ts`。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { toLfNoBom as workerToLfNoBom } from './convert.js'
import {
  BIG_INTEGER_NOTICE_PHRASE,
  EMPTY_REASON,
  MIME_TYPES,
  REJECTED_REASON,
  RETRY_HINT_FAILED,
  RETRY_HINT_TERMINATED,
  RETRY_HINT_TIMEOUT,
  buildDownload,
  buttonState,
  buttonStates,
  inferSource,
  toDownloadText,
  type ButtonMode,
} from './download.js'
import type {
  ClientOutcome,
  ConvertResult,
  Diagnostic,
  ParseOutcome,
  RejectedKind,
  RenderableKind,
  SourceFormat,
  UnsafeIntegerSite,
} from './types.js'

const BOM = String.fromCharCode(0xfeff)
const CR = String.fromCharCode(13)

function renderable(
  kind: RenderableKind,
  source: SourceFormat,
  extra: { unsafeIntegers?: UnsafeIntegerSite[]; degraded?: Diagnostic[] } = {},
): ParseOutcome {
  return {
    kind,
    source,
    version: { field: 'openapi', raw: '3.0.0' },
    specJson: '{}',
    unsafeIntegers: extra.unsafeIntegers ?? [],
    unsafeIntegerTotal: (extra.unsafeIntegers ?? []).length,
    degraded: extra.degraded ?? [],
  }
}

function rejected(kind: RejectedKind, source: SourceFormat): ParseOutcome {
  return { kind, source, diagnostics: [{ severity: 'error', message: 'x' }] }
}

const YAML_TEXT = 'openapi: 3.0.0\ninfo:\n  title: t\n'
const JSON_TEXT = '{"openapi":"3.0.0"}'
const textFor = (s: SourceFormat): string => (s === 'json' ? JSON_TEXT : YAML_TEXT)

const SITE: UnsafeIntegerSite = { pointer: '/x', raw: '9223372036854775807', from: 0, to: 19, line: 1, col: 1 }

// ─────────────────────────── 下載矩陣（每格一案） ───────────────────────────

type Cell = [source: SourceFormat, kind: ParseOutcome['kind'], button: SourceFormat, mode: ButtonMode, reason?: RegExp]

const PARSE_CELLS: Cell[] = [
  // YAML 來源
  ['yaml', 'ok', 'yaml', 'original'],
  ['yaml', 'ok', 'json', 'convert'],
  ['yaml', 'object-unknown-version', 'yaml', 'original'],
  ['yaml', 'object-unknown-version', 'json', 'convert'],
  ['yaml', 'syntax-error', 'yaml', 'original'],
  ['yaml', 'syntax-error', 'json', 'disabled', /語法錯誤/],
  ['yaml', 'not-object', 'yaml', 'original'],
  ['yaml', 'not-object', 'json', 'disabled', /頂層不是物件/],
  ['yaml', 'normalize-rejected', 'yaml', 'original'],
  ['yaml', 'normalize-rejected', 'json', 'disabled', /無法表示為 JSON/],
  ['yaml', 'multi-document', 'yaml', 'original'],
  ['yaml', 'multi-document', 'json', 'disabled', /JSON 無法表示多個 YAML 文件/],
  ['yaml', 'empty', 'yaml', 'disabled', /沒有內容/],
  ['yaml', 'empty', 'json', 'disabled', /沒有內容/],
  // JSON 來源
  ['json', 'ok', 'yaml', 'convert'],
  ['json', 'ok', 'json', 'original'],
  ['json', 'object-unknown-version', 'yaml', 'convert'],
  ['json', 'object-unknown-version', 'json', 'original'],
  ['json', 'syntax-error', 'yaml', 'disabled', /語法錯誤/],
  ['json', 'syntax-error', 'json', 'original'],
  ['json', 'not-object', 'yaml', 'disabled', /頂層不是物件/],
  ['json', 'not-object', 'json', 'original'],
  ['json', 'normalize-rejected', 'yaml', 'disabled', /無法表示為 JSON/],
  ['json', 'normalize-rejected', 'json', 'original'],
  // PLAN 未列：JSON 來源不會是 multi-document；型別允許，採「同格式原文、轉換停用（通用原因）」
  ['json', 'multi-document', 'yaml', 'disabled', /無法轉換格式/],
  ['json', 'multi-document', 'json', 'original'],
  ['json', 'empty', 'yaml', 'disabled', /沒有內容/],
  ['json', 'empty', 'json', 'disabled', /沒有內容/],
]

describe('buttonStates — parse 結果 × 來源 × 按鈕', () => {
  it.each(PARSE_CELLS)('%s 來源 %s → 下載 %s 按鈕：%s', (source, kind, button, mode, reason) => {
    const outcome =
      kind === 'ok' || kind === 'object-unknown-version' ? renderable(kind, source) : rejected(kind, source)
    const state = buttonStates(outcome, textFor(source))[button]
    expect(state.mode).toBe(mode)
    expect(state.enabled).toBe(mode !== 'disabled')
    if (reason) expect(state.reason).toMatch(reason)
    else expect(state.reason).toBeUndefined()
  })

  it('JSON 來源 multi-document 的 YAML 按鈕採通用原因，不提「轉換為 JSON」', () => {
    expect(buttonStates(rejected('multi-document', 'json'), JSON_TEXT).yaml.reason).not.toMatch(/轉換為 JSON/)
  })

  it('buttonState 與 buttonStates 的單一按鈕一致', () => {
    const o = rejected('syntax-error', 'yaml')
    expect(buttonState(o, YAML_TEXT, 'json')).toEqual(buttonStates(o, YAML_TEXT).json)
  })
})

type FailCell = [label: string, outcome: ClientOutcome, text: string, button: SourceFormat, mode: ButtonMode, reason?: string]

const TIMEOUT: ClientOutcome = { kind: 'worker-timeout', timeoutMs: 10_000 }
const FAILED_LOAD: ClientOutcome = { kind: 'worker-failed', reason: 'load' }
const FAILED_EVENT: ClientOutcome = { kind: 'worker-failed', reason: 'error-event' }
const FAILED_CLONE: ClientOutcome = { kind: 'worker-failed', reason: 'clone' }
const FAILED_TERMINATED: ClientOutcome = { kind: 'worker-failed', reason: 'terminated' }

const FAIL_CELLS: FailCell[] = [
  ['worker-timeout，首字元非 { [（推定 YAML）', TIMEOUT, YAML_TEXT, 'yaml', 'original'],
  ['worker-timeout，首字元非 { [（推定 YAML）', TIMEOUT, YAML_TEXT, 'json', 'disabled', RETRY_HINT_TIMEOUT],
  ['worker-timeout，首字元 {（推定 JSON）', TIMEOUT, JSON_TEXT, 'yaml', 'disabled', RETRY_HINT_TIMEOUT],
  ['worker-timeout，首字元 {（推定 JSON）', TIMEOUT, JSON_TEXT, 'json', 'original'],
  ['worker-timeout，首字元 [（推定 JSON）', TIMEOUT, '[1]', 'json', 'original'],
  ['worker-timeout，首字元 [（推定 JSON）', TIMEOUT, '[1]', 'yaml', 'disabled', RETRY_HINT_TIMEOUT],
  ['worker-failed{load}，推定 YAML', FAILED_LOAD, YAML_TEXT, 'yaml', 'original'],
  ['worker-failed{load}，推定 YAML', FAILED_LOAD, YAML_TEXT, 'json', 'disabled', RETRY_HINT_FAILED],
  ['worker-failed{error-event}，推定 JSON', FAILED_EVENT, JSON_TEXT, 'json', 'original'],
  ['worker-failed{error-event}，推定 JSON', FAILED_EVENT, JSON_TEXT, 'yaml', 'disabled', RETRY_HINT_FAILED],
  ['worker-failed{clone}，推定 JSON', FAILED_CLONE, JSON_TEXT, 'json', 'original'],
  ['worker-failed{clone}，推定 JSON', FAILED_CLONE, JSON_TEXT, 'yaml', 'disabled', RETRY_HINT_FAILED],
  ['worker-failed{terminated}，推定 YAML', FAILED_TERMINATED, YAML_TEXT, 'yaml', 'original'],
  ['worker-failed{terminated}，推定 YAML', FAILED_TERMINATED, YAML_TEXT, 'json', 'disabled', RETRY_HINT_TERMINATED],
  // 沒有任何結果（剛開頁、首次解析尚未回來）：同格式原文；轉換格暫定可按、點擊當下以新結果定案
  ['尚無結果（null），推定 YAML', null as unknown as ClientOutcome, YAML_TEXT, 'yaml', 'original'],
  ['尚無結果（null），推定 YAML', null as unknown as ClientOutcome, YAML_TEXT, 'json', 'convert'],
  ['尚無結果（null），推定 JSON', null as unknown as ClientOutcome, JSON_TEXT, 'json', 'original'],
  ['尚無結果（null），推定 JSON', null as unknown as ClientOutcome, JSON_TEXT, 'yaml', 'convert'],
  ['尚無結果（null），空白內容', null as unknown as ClientOutcome, ' \n\t', 'yaml', 'disabled', EMPTY_REASON],
  ['尚無結果（null），空白內容', null as unknown as ClientOutcome, ' \n\t', 'json', 'disabled', EMPTY_REASON],
  // 逾時／失敗＋空白內容：比照 `empty` 列兩鈕停用（不下載零內容檔）
  ['worker-timeout，空白內容', TIMEOUT, ' \n', 'yaml', 'disabled', EMPTY_REASON],
  ['worker-timeout，空白內容', TIMEOUT, ' \n', 'json', 'disabled', EMPTY_REASON],
  ['worker-failed{load}，空白內容', FAILED_LOAD, '', 'yaml', 'disabled', EMPTY_REASON],
  ['worker-failed{load}，空白內容', FAILED_LOAD, '', 'json', 'disabled', EMPTY_REASON],
]

describe('buttonStates — 非 parse 結果（以首字元推定來源）', () => {
  it.each(FAIL_CELLS)('%s → 下載 %s 按鈕', (_label, outcome, text, button, mode, reason) => {
    const state = buttonStates(outcome, text)[button]
    expect(state.mode).toBe(mode)
    expect(state.enabled).toBe(mode !== 'disabled')
    if (reason !== undefined) expect(state.reason).toBe(reason)
    else expect(state.reason).toBeUndefined()
  })

  it('重試提示都提到「重試」或重新整理', () => {
    expect(RETRY_HINT_TIMEOUT).toMatch(/重試/)
    expect(RETRY_HINT_FAILED).toMatch(/重試/)
    expect(RETRY_HINT_TERMINATED).toMatch(/重新整理/)
  })
})

describe('inferSource — 首字元推定', () => {
  it.each([
    ['{"a":1}', 'json'],
    ['[1,2]', 'json'],
    ['  \n\t{"a":1}', 'json'],
    [`${BOM}{"a":1}`, 'json'],
    [`${BOM}  [1]`, 'json'],
    ['openapi: 3.0.0', 'yaml'],
    ['# {comment}', 'yaml'],
    ['', 'yaml'],
    ['   ', 'yaml'],
  ] as const)('%j → %s', (text, expected) => {
    expect(inferSource(text)).toBe(expected)
  })
})

// ─────────────────────────── 輸出文字（R4） ───────────────────────────

describe('toDownloadText — LF、無 BOM（R4）', () => {
  const cases = [
    '',
    'a',
    `${BOM}a: 1`,
    `a: 1${CR}\nb: 2${CR}\n`,
    `a: 1${CR}b: 2${CR}`,
    `${BOM}${BOM}x`,
    `x${BOM}y`,
    `a${CR}${CR}\n\nb`,
  ]

  it.each(cases)('與 Worker 端 convert.ts 的 toLfNoBom 一致：%j', (t) => {
    expect(toDownloadText(t)).toBe(workerToLfNoBom(t))
  })

  it('沒有 CR、開頭沒有 BOM；不補結尾換行', () => {
    const out = toDownloadText(`${BOM}a${CR}\nb${CR}c`)
    expect(out).toBe('a\nb\nc')
    expect(out.includes(CR)).toBe(false)
    expect(out.charCodeAt(0)).not.toBe(0xfeff)
  })
})

// ─────────────────────────── buildDownload ───────────────────────────

function okConvert(target: SourceFormat, text: string, unsafeIntegerCount = 0, degraded: Diagnostic[] = []): ConvertResult {
  return { ok: true, target, text, unsafeIntegerCount, degraded }
}

describe('buildDownload — 原文格', () => {
  it('YAML 來源下載 YAML：原文 LF、無 BOM；application/yaml；`.yaml`', () => {
    const text = `${BOM}openapi: 3.0.0${CR}\ninfo: {}${CR}\n`
    const r = buildDownload({ format: 'yaml', outcome: renderable('ok', 'yaml'), text, base: 'pet', yml: false })
    expect(r).toEqual({
      ok: true,
      filename: 'pet.yaml',
      mimeType: 'application/yaml',
      text: 'openapi: 3.0.0\ninfo: {}\n',
      notices: [],
    })
  })

  it('來源檔名為 .yml 且下載 YAML：保留 `.yml`', () => {
    const r = buildDownload({ format: 'yaml', outcome: renderable('ok', 'yaml'), text: YAML_TEXT, base: 'pet', yml: true })
    expect(r.ok && r.filename).toBe('pet.yml')
  })

  it('JSON 來源下載 JSON：application/json；`.json`（`.yml` 旗標不影響 JSON）', () => {
    const r = buildDownload({ format: 'json', outcome: renderable('ok', 'json'), text: JSON_TEXT, base: 'pet', yml: true })
    expect(r).toEqual({ ok: true, filename: 'pet.json', mimeType: 'application/json', text: JSON_TEXT, notices: [] })
  })

  it('半成品（syntax-error）也能存原格式', () => {
    const r = buildDownload({ format: 'yaml', outcome: rejected('syntax-error', 'yaml'), text: 'a: [', base: 'x', yml: false })
    expect(r).toMatchObject({ ok: true, text: 'a: [', filename: 'x.yaml' })
  })

  it('原文格不看 convert（就算附了不相干的 convert 也用點擊當下的原文）', () => {
    const r = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'json', { unsafeIntegers: [SITE] }),
      convert: okConvert('json', 'SHOULD-NOT-BE-USED', 5),
      text: JSON_TEXT,
      base: 'x',
      yml: false,
    })
    expect(r).toMatchObject({ ok: true, text: JSON_TEXT, notices: [] })
  })

  it('原文格不附大整數告知（原文位數原樣保留，非轉換；R5 只對轉換格告知）', () => {
    const r = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'json', { unsafeIntegers: [SITE] }),
      text: '{"x":9223372036854775807}',
      base: 'x',
      yml: false,
    })
    expect(r.ok && r.notices).toEqual([])
  })

  it('worker-timeout：依首字元推定，同格式下載原文', () => {
    const r = buildDownload({ format: 'json', outcome: TIMEOUT, text: ` ${JSON_TEXT}`, base: 'x', yml: false })
    expect(r).toMatchObject({ ok: true, filename: 'x.json', mimeType: 'application/json', text: ` ${JSON_TEXT}` })
  })
})

describe('buildDownload — 轉換格', () => {
  it('YAML→JSON：用 convert.text；application/json；`.json`', () => {
    const r = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'yaml'),
      convert: okConvert('json', '{\n  "openapi": "3.0.0"\n}\n'),
      text: YAML_TEXT,
      base: 'pet',
      yml: true,
    })
    expect(r).toEqual({
      ok: true,
      filename: 'pet.json',
      mimeType: 'application/json',
      text: '{\n  "openapi": "3.0.0"\n}\n',
      notices: [],
    })
  })

  it('JSON→YAML：application/yaml；來源不是 .yml → `.yaml`', () => {
    const r = buildDownload({
      format: 'yaml',
      outcome: renderable('object-unknown-version', 'json'),
      convert: okConvert('yaml', 'openapi: 3.0.0\n'),
      text: JSON_TEXT,
      base: 'pet',
      yml: false,
    })
    expect(r).toMatchObject({ ok: true, filename: 'pet.yaml', mimeType: 'application/yaml', text: 'openapi: 3.0.0\n' })
  })

  it('轉換輸出也保證 LF、無 BOM（防禦）', () => {
    const r = buildDownload({
      format: 'yaml',
      outcome: renderable('ok', 'json'),
      convert: okConvert('yaml', `${BOM}a: 1${CR}\n`),
      text: JSON_TEXT,
      base: 'x',
      yml: false,
    })
    expect(r.ok && r.text).toBe('a: 1\n')
  })

  it('大整數（unsafeIntegerCount > 0）→ R5 告知「部分 JSON 讀者會失真」並帶數量', () => {
    for (const [format, source] of [
      ['json', 'yaml'],
      ['yaml', 'json'],
    ] as const) {
      const r = buildDownload({
        format,
        outcome: renderable('ok', source, { unsafeIntegers: [SITE, SITE] }),
        convert: okConvert(format, 'x', 2),
        text: textFor(source),
        base: 'x',
        yml: false,
      })
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.notices).toHaveLength(1)
      expect(r.notices[0]).toContain(BIG_INTEGER_NOTICE_PHRASE)
      expect(r.notices[0]).toContain('2')
    }
    expect(BIG_INTEGER_NOTICE_PHRASE).toBe('部分 JSON 讀者會失真')
  })

  it('normalize 降級 → 逐項列出（含行號）；超過上限時以「另有 N 處」收尾', () => {
    const degraded: Diagnostic[] = [
      { severity: 'warning', message: '非有限數已轉為 null', line: 3, col: 5 },
      { severity: 'warning', message: '沒有位置的降級' },
    ]
    const r = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'yaml', { degraded }),
      convert: okConvert('json', '{}\n', 0, degraded),
      text: YAML_TEXT,
      base: 'x',
      yml: false,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.notices[0]).toMatch(/2 處/)
    expect(r.notices[1]).toContain('第 3 行')
    expect(r.notices[1]).toContain('非有限數已轉為 null')
    expect(r.notices[2]).toBe('沒有位置的降級')

    const many: Diagnostic[] = Array.from({ length: 25 }, (_, i) => ({ severity: 'warning', message: `d${i}`, line: i + 1 }))
    const r2 = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'yaml', { degraded: many }),
      convert: okConvert('json', '{}\n', 0, many),
      text: YAML_TEXT,
      base: 'x',
      yml: false,
    })
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    // 標題 1 ＋ 前 20 項 ＋ 「另有 5 處」1
    expect(r2.notices).toHaveLength(22)
    expect(r2.notices[21]).toMatch(/另有 5 處/)
  })

  it('normalize 的彙總列（`omitted`）不算一筆、不列出：總數＝一般列＋omitted（修復批 G2）', () => {
    // normalize 對 152 個非有限數送 100 筆＋「另有 52 處…」彙總列
    const capped: Diagnostic[] = [
      ...Array.from({ length: 100 }, (_, i): Diagnostic => ({ severity: 'warning', message: `d${i}`, line: i + 1 })),
      { severity: 'warning', message: '另有 52 處非有限數已改為 null。', omitted: 52 },
    ]
    const r = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'yaml', { degraded: capped }),
      convert: okConvert('json', '{}\n', 0, capped),
      text: YAML_TEXT,
      base: 'x',
      yml: false,
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.notices[0]).toBe('轉換時有 152 處值無法原樣表示，已降級：')
    expect(r.notices).toHaveLength(22)
    expect(r.notices.slice(1, 21)).toEqual(Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行：d${i}`))
    expect(r.notices[21]).toBe('另有 132 處未列出。')
    expect(r.notices.some((n) => n.includes('非有限數已改為 null'))).toBe(false)
  })

  it('大整數與降級同時存在：兩種告知都在，大整數在前', () => {
    const degraded: Diagnostic[] = [{ severity: 'warning', message: 'd', line: 1 }]
    const r = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'yaml', { degraded, unsafeIntegers: [SITE] }),
      convert: okConvert('json', '{}\n', 1, degraded),
      text: YAML_TEXT,
      base: 'x',
      yml: false,
    })
    expect(r.ok && r.notices[0]).toContain(BIG_INTEGER_NOTICE_PHRASE)
    expect(r.ok && r.notices.length).toBe(3)
  })

  it('convert 失敗 → 原樣回傳 Worker 的 reason（不透明顯示文字）', () => {
    const r = buildDownload({
      format: 'json',
      outcome: renderable('ok', 'yaml'),
      convert: { ok: false, target: 'json', reason: '展開後內容過大，無法轉換。' },
      text: YAML_TEXT,
      base: 'x',
      yml: false,
    })
    expect(r).toEqual({ ok: false, reason: '展開後內容過大，無法轉換。' })
  })

  it('轉換格缺 convert 或 target 不符 → 失敗並提示重試', () => {
    const base = { format: 'json' as const, outcome: renderable('ok', 'yaml'), text: YAML_TEXT, base: 'x', yml: false }
    const a = buildDownload(base)
    const b = buildDownload({ ...base, convert: okConvert('yaml', 'wrong') })
    expect(a.ok).toBe(false)
    expect(!a.ok && a.reason).toMatch(/重試/)
    expect(b).toEqual(a)
  })
})

describe('buildDownload — 停用格', () => {
  it('停用格回 { ok:false, reason }（與 buttonStates 的原因相同）', () => {
    const o = rejected('multi-document', 'yaml')
    expect(buildDownload({ format: 'json', outcome: o, text: 'a: 1\n---\nb: 2\n', base: 'x', yml: false })).toEqual({
      ok: false,
      reason: buttonStates(o, '').json.reason,
    })
  })

  it('停用格就算附了 convert ok 也不下載', () => {
    const r = buildDownload({
      format: 'yaml',
      outcome: rejected('syntax-error', 'json'),
      convert: okConvert('yaml', 'x'),
      text: '{',
      base: 'x',
      yml: false,
    })
    expect(r.ok).toBe(false)
  })

  it('empty → 兩種格式都失敗', () => {
    for (const format of ['yaml', 'json'] as const) {
      const r = buildDownload({ format, outcome: rejected('empty', 'yaml'), text: '', base: 'x', yml: false })
      expect(r).toEqual({ ok: false, reason: EMPTY_REASON })
    }
  })

  it('worker-timeout 的轉換格 → 失敗並附重試提示', () => {
    const r = buildDownload({ format: 'yaml', outcome: TIMEOUT, text: JSON_TEXT, base: 'x', yml: false })
    expect(r).toEqual({ ok: false, reason: RETRY_HINT_TIMEOUT })
  })
})

// T3.0b 留下未測的 `failureHint` → `REJECTED_REASON` 分支（T3.6 補）。
describe('request-rejected（Worker 拒收超過上限的內容）', () => {
  const REJ: ClientOutcome = { kind: 'request-rejected' }

  it.each<[label: string, text: string, same: SourceFormat, other: SourceFormat]>([
    ['推定 YAML', YAML_TEXT, 'yaml', 'json'],
    ['推定 JSON（{）', JSON_TEXT, 'json', 'yaml'],
    ['推定 JSON（[）', '[1]', 'json', 'yaml'],
  ])('%s：同格式下載原文；轉換停用並說明「超過上限、可下載原格式」，不提示重試', (_l, text, same, other) => {
    const states = buttonStates(REJ, text)
    expect(states[same]).toEqual({ enabled: true, mode: 'original' })
    expect(states[other]).toEqual({ enabled: false, mode: 'disabled', reason: REJECTED_REASON })
    expect(REJECTED_REASON).not.toMatch(/重試/)
    expect(REJECTED_REASON).toMatch(/超過上限/)
  })

  it('空白內容：兩鈕停用（EMPTY_REASON，比照 empty 列）', () => {
    expect(buttonStates(REJ, ' \n')).toEqual({
      yaml: { enabled: false, mode: 'disabled', reason: EMPTY_REASON },
      json: { enabled: false, mode: 'disabled', reason: EMPTY_REASON },
    })
  })

  it('buildDownload：轉換格回 { ok:false, reason: REJECTED_REASON }；同格式照下載原文（LF）', () => {
    expect(buildDownload({ format: 'json', outcome: REJ, text: YAML_TEXT, base: 'x', yml: false })).toEqual({
      ok: false,
      reason: REJECTED_REASON,
    })
    const r = buildDownload({ format: 'yaml', outcome: REJ, text: `a: 1${CR}\n`, base: 'x', yml: false })
    expect(r).toMatchObject({ ok: true, filename: 'x.yaml', text: 'a: 1\n' })
  })
})

// T3.8（U18）：specJson 超過預覽上限只影響預覽，下載矩陣照可渲染列。
describe('超過預覽上限（previewTooLarge，不帶 specJson）', () => {
  function tooLarge(kind: RenderableKind, source: SourceFormat): ParseOutcome {
    return {
      kind,
      source,
      version: kind === 'ok' ? { field: 'openapi', raw: '3.0.0' } : null,
      previewTooLarge: { units: 16_000_001, maxUnits: 16_000_000 },
      unsafeIntegers: [],
      unsafeIntegerTotal: 0,
      degraded: [],
    }
  }

  it.each<[RenderableKind, SourceFormat, string]>([
    ['ok', 'yaml', YAML_TEXT],
    ['ok', 'json', JSON_TEXT],
    ['object-unknown-version', 'yaml', 'a: 1\n'],
  ])('%s／%s 來源：同格式＝原文、另一格＝轉換，兩鈕皆可用', (kind, source, text) => {
    const other: SourceFormat = source === 'yaml' ? 'json' : 'yaml'
    const states = buttonStates(tooLarge(kind, source), text)
    expect(states[source]).toEqual({ enabled: true, mode: 'original' })
    expect(states[other]).toEqual({ enabled: true, mode: 'convert' })
  })

  it('buildDownload：原文格下載原文；轉換格用 Worker 的 convert 結果', () => {
    const o = tooLarge('ok', 'yaml')
    expect(buildDownload({ format: 'yaml', outcome: o, text: YAML_TEXT, base: 'x', yml: false })).toMatchObject({
      ok: true,
      filename: 'x.yaml',
      text: YAML_TEXT,
    })
    const convert: ConvertResult = { ok: true, target: 'json', text: '{\n  "openapi": "3.0.0"\n}\n', unsafeIntegerCount: 0, degraded: [] }
    expect(buildDownload({ format: 'json', outcome: o, convert, text: YAML_TEXT, base: 'x', yml: false })).toMatchObject({
      ok: true,
      filename: 'x.json',
      text: convert.text,
    })
  })
})

describe('MIME', () => {
  it('只有 application/yaml 與 application/json，絕不是 text/html', () => {
    expect(MIME_TYPES).toEqual({ yaml: 'application/yaml', json: 'application/json' })
    for (const v of Object.values(MIME_TYPES)) expect(v).not.toMatch(/html/i)
  })
})

describe('模組衛生', () => {
  const src = readFileSync(new URL('./download.ts', import.meta.url), 'utf8')

  it('不 import convert.ts／parse.ts／pipeline.ts（不把 yaml 解析器拉進主頁）', () => {
    expect(src).not.toMatch(/from '\.\/(convert|parse|pipeline)\.js'/)
  })

  it('原始碼不含字面 BOM（U+FEFF）', () => {
    expect(src.includes(BOM)).toBe(false)
  })
})
