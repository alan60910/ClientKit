// @vitest-environment node
/**
 * T2.2（PLAN r4〈輸入閘口〉、U12／U13／R13、〈檔名〉undo 範圍、模組表 `editor.ts`）：
 * `EditorState` 層與純函式。需要真實 `EditorView` 的部分（undo／redo 守衛實際攔下、事件、
 * 拖放、Tab）在 `editor.dom.test.ts`。
 */
import { describe, expect, it } from 'vitest'
import { EditorSelection, EditorState, Text, type TransactionSpec } from '@codemirror/state'
import { isolateHistory, redo, undo } from '@codemirror/commands'
import { language } from '@codemirror/language'
import {
  DEFAULT_LANGUAGE_THRESHOLDS,
  basenameField,
  capRejected,
  createEditorState,
  droppedFiles,
  exceedsCap,
  initialLanguageOn,
  isStaleDoc,
  languageModeField,
  languageOnField,
  nextLanguageOn,
  setBasename,
  setLanguageMode,
  toCmDiagnostics,
  transactionExceedsCap,
  transactionsWithinCap,
} from './editor.js'
import { INPUT_MAX_UNITS, LANGUAGE_OFF_ABOVE, LANGUAGE_ON_AT_OR_BELOW } from './types.js'

const rejectedLengths = (tr: { effects: readonly { is: (t: typeof capRejected) => boolean; value: unknown }[] }) =>
  tr.effects.filter((e) => e.is(capRejected)).map((e) => e.value)

/** 以 history 指令跑一次 undo／redo，回傳它產生的 transaction（不經 filter）。 */
function runHistory(cmd: typeof undo, state: EditorState) {
  let captured: ReturnType<EditorState['update']> | null = null
  const ok = cmd({ state, dispatch: (tr) => (captured = tr) })
  return { ok, tr: captured as ReturnType<EditorState['update']> | null }
}

describe('exceedsCap（結果 ≤ 上限或不增長一律放行）', () => {
  it.each([
    [10, 5, 10, false], // 剛好等於上限
    [11, 5, 10, true], // 上限 +1 且增長
    [11, 11, 10, false], // 已超限、長度不變
    [11, 12, 10, false], // 已超限、縮短
    [13, 12, 10, true], // 已超限再增長
    [0, 0, 0, false],
  ])('new %i / old %i / cap %i → %s', (n, o, c, want) => {
    expect(exceedsCap(n, o, c)).toBe(want)
  })
})

describe('transactionFilter 長度封頂（EditorState 層）', () => {
  const at = (doc: string, cap: number) => createEditorState({ doc, capUnits: cap })

  it('打字：結果剛好等於上限放行', () => {
    const s = at('12345', 10)
    const tr = s.update({ changes: { from: 5, insert: '67890' }, userEvent: 'input.type' })
    expect(tr.docChanged).toBe(true)
    expect(tr.newDoc.length).toBe(10)
    expect(rejectedLengths(tr)).toEqual([])
  })

  it('打字：上限 +1 被拒，換成只帶 capRejected 的空 transaction', () => {
    const s = at('1234567890', 10)
    const tr = s.update({ changes: { from: 10, insert: 'x' }, selection: { anchor: 11 }, userEvent: 'input.type' })
    expect(tr.docChanged).toBe(false)
    expect(tr.state.doc.toString()).toBe('1234567890')
    expect(tr.state.selection.main.head).toBe(s.selection.main.head)
    expect(rejectedLengths(tr)).toEqual([11])
  })

  it('貼上：結果超過上限整筆被拒（不截斷）', () => {
    const s = at('abc', 10)
    const tr = s.update({ changes: { from: 3, insert: 'x'.repeat(50) }, userEvent: 'input.paste' })
    expect(tr.docChanged).toBe(false)
    expect(rejectedLengths(tr)).toEqual([53])
  })

  it('貼上：以選取範圍替換，以結果長度判斷而非插入量', () => {
    const s = at('x'.repeat(10), 10)
    const tr = s.update({ changes: { from: 0, to: 10, insert: 'y'.repeat(10) }, userEvent: 'input.paste' })
    expect(tr.docChanged).toBe(true)
    expect(rejectedLengths(tr)).toEqual([])
  })

  it('已超限的文件：刪減、等長替換放行；再增長被拒', () => {
    const s = at('x'.repeat(15), 10)
    const del = s.update({ changes: { from: 14, to: 15 }, userEvent: 'delete.backward' })
    expect(del.docChanged).toBe(true)
    expect(del.newDoc.length).toBe(14)
    const same = s.update({ changes: { from: 0, to: 1, insert: 'y' }, userEvent: 'input.type' })
    expect(same.docChanged).toBe(true)
    const grow = s.update({ changes: { from: 15, insert: 'z' }, userEvent: 'input.type' })
    expect(grow.docChanged).toBe(false)
    expect(rejectedLengths(grow)).toEqual([16])
  })

  it('不改 doc 的 transaction（選取、effect）照常通過', () => {
    const s = at('x'.repeat(15), 10)
    const tr = s.update({ selection: { anchor: 3 } })
    expect(tr.state.selection.main.head).toBe(3)
    expect(rejectedLengths(tr)).toEqual([])
  })

  it('預設上限為 INPUT_MAX_UNITS（4,000,000）：剛好放行、+1 被拒', () => {
    expect(INPUT_MAX_UNITS).toBe(4_000_000)
    const s = createEditorState({ doc: 'x'.repeat(INPUT_MAX_UNITS - 1) })
    expect(s.update({ changes: { from: 0, insert: 'a' } }).docChanged).toBe(true)
    const ok = s.update({ changes: { from: 0, insert: 'a' } }).state
    const tr = ok.update({ changes: { from: 0, insert: 'b' }, userEvent: 'input.paste' })
    expect(tr.docChanged).toBe(false)
    expect(rejectedLengths(tr)).toEqual([INPUT_MAX_UNITS + 1])
  })
})

describe('undo／redo 繞過 filter（S3 §2.3）→ transactionsWithinCap 守衛判定', () => {
  it('S3 配方：900 字 → 全刪 → 上限調為 500 → undo 的 transaction 超限且未被 filter 擋', () => {
    let cap = 1000
    let s = createEditorState({ doc: 'a'.repeat(900), capUnits: () => cap })
    s = s.update({ changes: { from: 0, to: 900 }, userEvent: 'delete' }).state
    expect(s.doc.length).toBe(0)
    cap = 500
    const { ok, tr } = runHistory(undo, s)
    expect(ok).toBe(true)
    // history 以 filter:false 派送：filter 沒有攔，doc 會回到 900
    expect(tr!.newDoc.length).toBe(900)
    expect(rejectedLengths(tr!)).toEqual([])
    expect(transactionExceedsCap(tr!, cap)).toBe(true)
    expect(transactionsWithinCap([tr!], cap)).toBe(false)
    // 放寬上限後同一個 undo 可通過
    cap = 1000
    expect(transactionsWithinCap([tr!], cap)).toBe(true)
  })

  it('redo 同樣受守衛判定；縮短的 undo／redo 一律放行', () => {
    let cap = 1000
    let s = createEditorState({ doc: '', capUnits: () => cap })
    s = s.update({ changes: { from: 0, insert: 'b'.repeat(900) }, userEvent: 'input.paste' }).state
    const u = runHistory(undo, s)
    expect(transactionsWithinCap([u.tr!], cap)).toBe(true) // 縮短
    s = u.tr!.state
    cap = 500
    const r = runHistory(redo, s)
    expect(r.tr!.newDoc.length).toBe(900)
    expect(transactionsWithinCap([r.tr!], cap)).toBe(false)
  })

  it('批次中任一違規即整批不通過', () => {
    const s = createEditorState({ doc: 'abc', capUnits: 5 })
    const a = s.update({ changes: { from: 3, insert: 'd' }, filter: false })
    const b = a.state.update({ changes: { from: 4, insert: 'ef' }, filter: false })
    expect(transactionsWithinCap([a], 5)).toBe(true)
    expect(transactionsWithinCap([a, b], 5)).toBe(false)
  })
})

describe('語言層遲滯（R13）', () => {
  it('門檻常數', () => {
    expect(LANGUAGE_OFF_ABOVE).toBe(200_000)
    expect(LANGUAGE_ON_AT_OR_BELOW).toBe(180_000)
    expect(DEFAULT_LANGUAGE_THRESHOLDS).toEqual({ offAbove: 200_000, onAtOrBelow: 180_000 })
  })

  it.each([
    [true, 200_000, true],
    [true, 200_001, false],
    [false, 200_001, false],
    [false, 200_000, false],
    [false, 190_000, false],
    [false, 180_001, false],
    [false, 180_000, true],
    [true, 180_000, true],
    [true, 0, true],
  ])('nextLanguageOn(prevOn=%s, %i) → %s', (prev, len, want) => {
    expect(nextLanguageOn(prev, len)).toBe(want)
  })

  it('初始狀態：> 200,000 直接關閉', () => {
    expect(initialLanguageOn(200_000)).toBe(true)
    expect(initialLanguageOn(200_001)).toBe(false)
    expect(initialLanguageOn(190_000)).toBe(true)
  })

  const langName = (s: EditorState) => s.facet(language)?.name ?? null

  it('初始大文件：語言層關閉、無語言擴充', () => {
    const s = createEditorState({ doc: 'x'.repeat(200_001), language: 'json' })
    expect(s.field(languageOnField)).toBe(false)
    expect(langName(s)).toBeNull()
    const small = createEditorState({ doc: '{}', language: 'json' })
    expect(small.field(languageOnField)).toBe(true)
    expect(langName(small)).toBe('json')
  })

  it.each(['yaml', 'json'] as const)('%s：200,001 關 → 190,000 仍關 → 180,001 仍關 → 180,000 開', (lang) => {
    let s = createEditorState({ doc: 'x'.repeat(200_000), language: lang })
    expect(s.field(languageOnField)).toBe(true)
    expect(langName(s)).toBe(lang)
    const step = (spec: TransactionSpec) => (s = s.update(spec).state)
    step({ changes: { from: 0, insert: 'y' } })
    expect(s.doc.length).toBe(200_001)
    expect(s.field(languageOnField)).toBe(false)
    expect(langName(s)).toBeNull()
    step({ changes: { from: 0, to: 10_001 } })
    expect(s.doc.length).toBe(190_000)
    expect(s.field(languageOnField)).toBe(false)
    step({ changes: { from: 0, to: 9_999 } })
    expect(s.doc.length).toBe(180_001)
    expect(s.field(languageOnField)).toBe(false)
    step({ changes: { from: 0, to: 1 } })
    expect(s.doc.length).toBe(180_000)
    expect(s.field(languageOnField)).toBe(true)
    expect(langName(s)).toBe(lang)
  })

  it('undo（filter:false）也會觸發切換（transactionExtender 一律套用）', () => {
    let s = createEditorState({ doc: 'x'.repeat(150_000), language: 'yaml' })
    s = s.update({ changes: { from: 0, insert: 'p'.repeat(60_000) }, userEvent: 'input.paste' }).state
    expect(s.field(languageOnField)).toBe(false)
    const u = runHistory(undo, s)
    expect(u.tr!.state.doc.length).toBe(150_000)
    expect(u.tr!.state.field(languageOnField)).toBe(true)
    expect(langName(u.tr!.state)).toBe('yaml')
    const r = runHistory(redo, u.tr!.state)
    expect(r.tr!.state.field(languageOnField)).toBe(false)
  })

  it('關閉期間改模式：恢復時套用新模式', () => {
    let s = createEditorState({ doc: 'x'.repeat(200_001), language: 'yaml' })
    s = s.update({ effects: setLanguageMode.of('json') }).state
    expect(s.field(languageModeField)).toBe('json')
    expect(langName(s)).toBeNull()
    s = s.update({ changes: { from: 0, to: 30_000 } }).state
    expect(s.field(languageOnField)).toBe(true)
    expect(langName(s)).toBe('json')
  })

  it('可注入門檻', () => {
    let s = createEditorState({ doc: 'abc', languageThresholds: { offAbove: 5, onAtOrBelow: 2 } })
    s = s.update({ changes: { from: 0, insert: 'xyz' } }).state
    expect(s.field(languageOnField)).toBe(false)
    s = s.update({ changes: { from: 0, to: 3 } }).state
    expect(s.field(languageOnField)).toBe(false)
    s = s.update({ changes: { from: 0, to: 1 } }).state
    expect(s.field(languageOnField)).toBe(true)
  })
})

describe('basename StateField＋invertedEffects', () => {
  const upload = (s: EditorState, text: string, base: string, yml = false) =>
    s.update({
      changes: { from: 0, to: s.doc.length, insert: text },
      effects: setBasename.of({ base, yml }),
      annotations: isolateHistory.of('full'),
      userEvent: 'input.upload',
    }).state

  it('預設 openapi；可給初值', () => {
    expect(createEditorState().field(basenameField)).toEqual({ base: 'openapi', yml: false })
    expect(createEditorState({ basename: { base: 'x', yml: true } }).field(basenameField)).toEqual({ base: 'x', yml: true })
  })

  it('upload A → upload B → undo／undo／redo／redo 隨文件還原 basename', () => {
    let s = createEditorState({ doc: 'start' })
    s = upload(s, 'UPLOAD-A', 'petstore', true)
    s = upload(s, 'UPLOAD-B', 'other')
    expect(s.field(basenameField)).toEqual({ base: 'other', yml: false })
    const seq: [string, string, boolean][] = []
    for (const cmd of [undo, undo, redo, redo]) {
      s = runHistory(cmd, s).tr!.state
      const b = s.field(basenameField)
      seq.push([s.doc.toString(), b.base, b.yml])
    }
    expect(seq).toEqual([
      ['UPLOAD-A', 'petstore', true],
      ['start', 'openapi', false],
      ['UPLOAD-A', 'petstore', true],
      ['UPLOAD-B', 'other', false],
    ])
  })

  it('upload 與緊接的打字不合併（isolateHistory full）', () => {
    let s = createEditorState({ doc: '' })
    s = upload(s, 'A', 'a')
    s = s.update({ changes: { from: 1, insert: 'b' }, userEvent: 'input.type', selection: EditorSelection.cursor(2) }).state
    s = runHistory(undo, s).tr!.state
    expect(s.doc.toString()).toBe('A')
    expect(s.field(basenameField).base).toBe('a')
  })
})

describe('lint 位置與過期判定', () => {
  it('isStaleDoc 以參照比對', () => {
    const s = EditorState.create({ doc: 'a' })
    const same = s.update({ selection: { anchor: 1 } }).state
    const changed = s.update({ changes: { from: 0, insert: 'b' } }).state
    expect(isStaleDoc(s.doc, same.doc)).toBe(false)
    expect(isStaleDoc(s.doc, changed.doc)).toBe(true)
    // 內容相同但為新的 Text：仍視為過期（保守）
    const rewritten = s.update({ changes: { from: 0, to: 1, insert: 'a' } }).state
    expect(isStaleDoc(s.doc, rewritten.doc)).toBe(true)
  })

  it('toCmDiagnostics：略過無位置、夾在 doc 範圍、零寬擴成一字元', () => {
    const doc = Text.of(['ab', 'cd']) // 長 5
    const out = toCmDiagnostics(
      [
        { severity: 'error', message: 'no-pos' },
        { severity: 'error', message: 'normal', from: 3, to: 5, line: 2, col: 1 },
        { severity: 'warning', message: 'point', from: 1 },
        { severity: 'error', message: 'beyond', from: 9, to: 12 },
        { severity: 'error', message: 'neg', from: -3, to: 1 },
        { severity: 'error', message: 'inverted', from: 4, to: 2 },
        { severity: 'error', message: 'nan', from: Number.NaN },
      ],
      doc,
    )
    expect(out).toEqual([
      { from: 3, to: 5, severity: 'error', message: 'normal' },
      { from: 1, to: 2, severity: 'warning', message: 'point' },
      { from: 5, to: 5, severity: 'error', message: 'beyond' },
      { from: 0, to: 1, severity: 'error', message: 'neg' },
      { from: 4, to: 5, severity: 'error', message: 'inverted' },
    ])
  })

  it('toCmDiagnostics：零寬落在高代理時涵蓋整個代理對（UTF-16 offset）', () => {
    const emoji = String.fromCharCode(0xd83d, 0xde00)
    const doc = Text.of(['k: ' + emoji + 'x'])
    expect(doc.length).toBe(6)
    expect(toCmDiagnostics([{ severity: 'error', message: 'e', from: 3 }], doc)).toEqual([
      { from: 3, to: 5, severity: 'error', message: 'e' },
    ])
    expect(toCmDiagnostics([{ severity: 'error', message: 'e', from: 5, to: 6 }], doc)[0]).toMatchObject({ from: 5, to: 6 })
  })
})

describe('droppedFiles（拖放判定）', () => {
  const file = { name: 'a.yaml' } as unknown as File
  it('有檔案 → 回傳陣列（攔截）', () => {
    expect(droppedFiles({ dataTransfer: { files: [file] } })).toEqual([file])
  })
  it('無檔案／無 dataTransfer → null（交給 CM6）', () => {
    expect(droppedFiles({ dataTransfer: { files: [] } })).toBeNull()
    expect(droppedFiles({ dataTransfer: null })).toBeNull()
    expect(droppedFiles({})).toBeNull()
  })
})
