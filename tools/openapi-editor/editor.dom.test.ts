// @vitest-environment jsdom
/**
 * T2.2：以真實 `EditorView`（jsdom）驗證 `createEditor`——undo／redo 長度守衛
 * （`dispatchTransactions`，S3 配方）、replaceAll＋undo 還原文字與 basename、檔案拖放、
 * Tab 不被攔截、語言層與 too-long 事件、lint 過期丟棄。
 *
 * jsdom 限制：沒有版面，CM6 的 posAtCoords／量測回傳 0；CM6 原生「文字拖放」需要座標，
 * 因此文字拖放只驗「我們的 handler 不攔、不呼叫 onFileDrop」，原生插入由 S3 瀏覽器實測涵蓋。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EditorSelection } from '@codemirror/state'
import { keymap, runScopeHandlers } from '@codemirror/view'
import { redo, undo } from '@codemirror/commands'
import { language } from '@codemirror/language'
import { forEachDiagnostic, forceLinting } from '@codemirror/lint'
import { createEditor, type CreateEditorOptions, type EditorEvent, type EditorHandle } from './editor.js'
import type { Diagnostic } from './types.js'

let host: HTMLElement
let editors: EditorHandle[] = []
let events: EditorEvent['type'][] = []

function make(opts: Partial<CreateEditorOptions> = {}): EditorHandle {
  const ed = createEditor({ parent: host, onEvent: (e) => events.push(e.type), ...opts })
  editors.push(ed)
  return ed
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  events = []
})

afterEach(() => {
  for (const ed of editors) ed.destroy()
  editors = []
  host.remove()
  vi.useRealTimers()
})

const diagsOf = (ed: EditorHandle) => {
  const out: { from: number; to: number; message: string }[] = []
  forEachDiagnostic(ed.view.state, (d, from, to) => out.push({ from, to, message: d.message }))
  return out
}

describe('建立', () => {
  it('掛載、初始內容、預設 basename 與語言', () => {
    const ed = make({ doc: 'openapi: 3.0.3\n' })
    expect(host.querySelector('.cm-editor')).not.toBeNull()
    expect(ed.getText()).toBe('openapi: 3.0.3\n')
    expect(ed.getLength()).toBe(15)
    expect(ed.getBasename()).toEqual({ base: 'openapi', yml: false })
    expect(ed.getLanguage()).toBe('yaml')
    expect(ed.isLanguageOn()).toBe(true)
    expect(ed.view.contentDOM.getAttribute('aria-label')).toBe('OpenAPI 規格內容')
    expect(host.querySelector('.cm-lineNumbers')).not.toBeNull()
  })

  it('初始大文件：語言層關閉，建立時不發事件', () => {
    const ed = make({ doc: 'x'.repeat(200_001), language: 'json' })
    expect(ed.isLanguageOn()).toBe(false)
    expect(ed.view.state.facet(language)).toBeNull()
    expect(events).toEqual([])
  })
})

describe('replaceAll（單一 transaction、進 undo 歷史、帶 basename）', () => {
  it('取代 → undo 還原文字與 basename → redo', () => {
    const ed = make({ doc: 'start' })
    expect(ed.replaceAll('UPLOAD-A', { basename: 'petstore', yml: true })).toBe(true)
    expect(ed.replaceAll('UPLOAD-B', { basename: 'other' })).toBe(true)
    expect(ed.getText()).toBe('UPLOAD-B')
    expect(ed.view.state.selection.main.head).toBe(0)
    expect(undo(ed.view)).toBe(true)
    expect([ed.getText(), ed.getBasename()]).toEqual(['UPLOAD-A', { base: 'petstore', yml: true }])
    expect(undo(ed.view)).toBe(true)
    expect([ed.getText(), ed.getBasename()]).toEqual(['start', { base: 'openapi', yml: false }])
    expect(redo(ed.view)).toBe(true)
    expect([ed.getText(), ed.getBasename()]).toEqual(['UPLOAD-A', { base: 'petstore', yml: true }])
  })

  it('空文件換成空字串（例：在空編輯區按「清空」）也回傳 true，basename 照設、可 undo', () => {
    const ed = make({ doc: '', basename: { base: 'prev', yml: true } })
    expect(ed.replaceAll('', { basename: 'openapi' })).toBe(true)
    expect(ed.getBasename()).toEqual({ base: 'openapi', yml: false })
    undo(ed.view)
    expect(ed.getBasename()).toEqual({ base: 'prev', yml: true })
  })

  it('不帶 basename 時 basename 不變', () => {
    const ed = make({ doc: 'a', basename: { base: 'keep', yml: false } })
    ed.replaceAll('')
    expect(ed.getText()).toBe('')
    expect(ed.getBasename().base).toBe('keep')
  })

  it('超過上限且增長：回傳 false、不派送、不發 too-long（gate 自行播報）', () => {
    const onDocChange = vi.fn()
    const ed = make({ doc: 'abc', capUnits: 10, onDocChange })
    expect(ed.replaceAll('x'.repeat(11), { basename: 'big' })).toBe(false)
    expect(ed.getText()).toBe('abc')
    expect(ed.getBasename().base).toBe('openapi')
    expect(events).toEqual([])
    expect(onDocChange).not.toHaveBeenCalled()
    expect(ed.replaceAll('x'.repeat(10))).toBe(true)
  })

  it('onDocChange 只帶長度', () => {
    const onDocChange = vi.fn()
    const ed = make({ doc: '', onDocChange })
    ed.replaceAll('hello')
    expect(onDocChange).toHaveBeenCalledTimes(1)
    expect(onDocChange).toHaveBeenCalledWith({ length: 5 })
  })
})

describe('長度封頂：打字／貼上（transactionFilter）', () => {
  it('超限的打字被拒、發一次 too-long；剛好等於上限放行', () => {
    const ed = make({ doc: '12345', capUnits: 10 })
    ed.view.dispatch({ changes: { from: 5, insert: '67890' }, userEvent: 'input.type' })
    expect(ed.getLength()).toBe(10)
    expect(events).toEqual([])
    ed.view.dispatch({ changes: { from: 10, insert: 'x' }, userEvent: 'input.type' })
    expect(ed.getLength()).toBe(10)
    expect(events).toEqual(['too-long'])
    ed.view.dispatch({ changes: { from: 0, insert: 'y'.repeat(40) }, userEvent: 'input.paste' })
    expect(ed.getLength()).toBe(10)
    expect(events).toEqual(['too-long', 'too-long'])
  })

  it('已超限時刪減放行、不發事件', () => {
    const ed = make({ doc: 'x'.repeat(20), capUnits: 10 })
    ed.view.dispatch({ changes: { from: 19, to: 20 }, userEvent: 'delete.backward' })
    expect(ed.getLength()).toBe(19)
    expect(events).toEqual([])
  })

  it('DOM 層貼上事件同樣受封頂', () => {
    const ed = make({ doc: 'abc', capUnits: 10 })
    ed.view.dispatch({ selection: { anchor: 3 } })
    const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
    Object.defineProperty(ev, 'clipboardData', { value: { getData: () => 'z'.repeat(50), types: ['text/plain'] } })
    ed.view.contentDOM.dispatchEvent(ev)
    expect(ed.getText()).toBe('abc')
    expect(events).toEqual(['too-long'])
  })
})

describe('長度封頂：undo／redo（dispatchTransactions 守衛，S3 配方）', () => {
  it('900 字 → 全刪 → 上限 500 → undo 被擋（history 未消耗）→ 上限 1000 → undo 成功', () => {
    let cap = 1000
    const ed = make({ doc: 'a'.repeat(900), capUnits: () => cap })
    ed.view.dispatch({ changes: { from: 0, to: 900 }, userEvent: 'delete' })
    expect(ed.getLength()).toBe(0)
    cap = 500
    undo(ed.view)
    expect(ed.getLength()).toBe(0)
    expect(events).toEqual(['too-long'])
    // keymap 路徑（Ctrl+Z）同樣被擋
    ed.view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))
    expect(ed.getLength()).toBe(0)
    expect(events).toEqual(['too-long', 'too-long'])
    cap = 1000
    expect(undo(ed.view)).toBe(true)
    expect(ed.getLength()).toBe(900)
    expect(redo(ed.view)).toBe(true) // 縮短：放行
    expect(ed.getLength()).toBe(0)
    expect(events).toEqual(['too-long', 'too-long'])
  })

  it('redo 超限被擋', () => {
    let cap = 1000
    const ed = make({ doc: '', capUnits: () => cap })
    ed.view.dispatch({ changes: { from: 0, insert: 'b'.repeat(900) }, userEvent: 'input.paste' })
    expect(undo(ed.view)).toBe(true)
    expect(ed.getLength()).toBe(0)
    cap = 500
    redo(ed.view)
    expect(ed.getLength()).toBe(0)
    expect(events).toEqual(['too-long'])
    cap = 1000
    redo(ed.view)
    expect(ed.getLength()).toBe(900)
  })
})

describe('檔案拖放', () => {
  const dropEvent = (dataTransfer: unknown) => {
    const ev = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer })
    Object.defineProperty(ev, 'clientX', { value: 0 })
    Object.defineProperty(ev, 'clientY', { value: 0 })
    return ev
  }

  it('有檔案：preventDefault、交給 onFileDrop（全部檔案）、doc 不變', () => {
    const onFileDrop = vi.fn()
    const ed = make({ doc: 'keep', onFileDrop })
    const f1 = new File(['a: 1\n'], 'a.yaml')
    const f2 = new File(['{}'], 'b.json')
    const ev = dropEvent({ files: [f1, f2], types: ['Files'], getData: () => '' })
    ed.view.contentDOM.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(onFileDrop).toHaveBeenCalledTimes(1)
    expect(onFileDrop.mock.calls[0]![0]).toEqual([f1, f2])
    expect(ed.getText()).toBe('keep')
  })

  it('沒有 onFileDrop 仍攔截檔案（不讓 CM6 直接插入）', () => {
    const ed = make({ doc: 'keep' })
    const ev = dropEvent({ files: [new File(['zzz'], 'x.yaml')], types: ['Files'], getData: () => '' })
    ed.view.contentDOM.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(ed.getText()).toBe('keep')
  })

  it('文字拖放：不呼叫 onFileDrop（交給 CM6 原生處理）', () => {
    const onFileDrop = vi.fn()
    const ed = make({ doc: 'keep', onFileDrop })
    const ev = dropEvent({ files: [], types: ['text/plain'], getData: (t: string) => (t === 'Text' || t === 'text/plain' ? 'T' : '') })
    try {
      ed.view.contentDOM.dispatchEvent(ev)
    } catch {
      // jsdom 無版面：CM6 原生 drop 的座標計算可能失敗，與本 handler 無關
    }
    expect(onFileDrop).not.toHaveBeenCalled()
  })
})

describe('Tab 不被攔截（無 indentWithTab）', () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })

  it('keymap 內沒有 Tab／Shift-Tab 綁定', () => {
    const ed = make()
    const keys = ed.view.state.facet(keymap).flat().map((b) => b.key)
    expect(keys.length).toBeGreaterThan(10)
    expect(keys).not.toContain('Tab')
    expect(keys).not.toContain('Shift-Tab')
  })

  it('Tab／Shift+Tab 不被處理、不改 doc；對照：Ctrl+A 會被處理', () => {
    const ed = make({ doc: 'key: value\n' })
    expect(runScopeHandlers(ed.view, key({ key: 'Tab' }), 'editor')).toBe(false)
    expect(runScopeHandlers(ed.view, key({ key: 'Tab', shiftKey: true }), 'editor')).toBe(false)
    const tab = key({ key: 'Tab', keyCode: 9 } as KeyboardEventInit)
    ed.view.contentDOM.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
    expect(ed.getText()).toBe('key: value\n')
    // 正向對照：同樣的合成事件，已綁定的按鍵確實會被 keymap 處理
    const selAll = key({ key: 'a', ctrlKey: true })
    ed.view.contentDOM.dispatchEvent(selAll)
    expect(selAll.defaultPrevented).toBe(true)
    expect(ed.view.state.selection.main.to - ed.view.state.selection.main.from).toBe(11)
  })
})

describe('語言層事件（U12／R13）', () => {
  it('200,001 → language-off 一次；190,000 仍關不發；180,000 → language-on', () => {
    const ed = make({ doc: 'x'.repeat(200_000), language: 'json' })
    expect(ed.view.state.facet(language)?.name).toBe('json')
    ed.view.dispatch({ changes: { from: 200_000, insert: 'y' }, userEvent: 'input.type' })
    expect(ed.isLanguageOn()).toBe(false)
    expect(ed.view.state.facet(language)).toBeNull()
    expect(events).toEqual(['language-off'])
    ed.view.dispatch({ changes: { from: 200_001, insert: 'z' }, userEvent: 'input.type' })
    expect(events).toEqual(['language-off'])
    ed.view.dispatch({ changes: { from: 0, to: 10_002 } })
    expect(ed.getLength()).toBe(190_000)
    expect(events).toEqual(['language-off'])
    ed.view.dispatch({ changes: { from: 0, to: 10_000 } })
    expect(ed.getLength()).toBe(180_000)
    expect(ed.isLanguageOn()).toBe(true)
    expect(ed.view.state.facet(language)?.name).toBe('json')
    expect(events).toEqual(['language-off', 'language-on'])
  })

  it('replaceAll 與 undo 跨越門檻也發事件', () => {
    const ed = make({ doc: 'small' })
    ed.replaceAll('x'.repeat(250_000))
    expect(events).toEqual(['language-off'])
    undo(ed.view)
    expect(ed.getText()).toBe('small')
    expect(events).toEqual(['language-off', 'language-on'])
  })

  it('setLanguage：開啟中立即切換；關閉中只記模式、恢復時套用', () => {
    const ed = make({ doc: 'a: 1\n' })
    expect(ed.view.state.facet(language)?.name).toBe('yaml')
    ed.setLanguage('json')
    expect(ed.getLanguage()).toBe('json')
    expect(ed.view.state.facet(language)?.name).toBe('json')
    ed.replaceAll('x'.repeat(200_001))
    ed.setLanguage('yaml')
    expect(ed.view.state.facet(language)).toBeNull()
    ed.replaceAll('{}')
    expect(ed.view.state.facet(language)?.name).toBe('yaml')
    expect(events).toEqual(['language-off', 'language-on'])
  })

  it('可注入門檻', () => {
    const ed = make({ doc: 'abc', languageThresholds: { offAbove: 5, onAtOrBelow: 2 } })
    ed.view.dispatch({ changes: { from: 3, insert: 'def' } })
    ed.view.dispatch({ changes: { from: 0, to: 3 } })
    ed.view.dispatch({ changes: { from: 0, to: 1 } })
    expect(events).toEqual(['language-off', 'language-on'])
  })
})

describe('lint', () => {
  it('lint 收到 doc.toString()，診斷以 UTF-16 offset 套用', async () => {
    const seen: string[] = []
    const ed = make({
      doc: 'a: 1\na: 2\n',
      lintDelay: 0,
      lint: (text) => {
        seen.push(text)
        return [
          { severity: 'error', message: 'dup', from: 5, to: 6, line: 2, col: 1 },
          { severity: 'error', message: 'no-pos' },
        ]
      },
    })
    forceLinting(ed.view)
    await vi.waitFor(() => expect(diagsOf(ed)).toEqual([{ from: 5, to: 6, message: 'dup' }]))
    expect(seen.at(-1)).toBe('a: 1\na: 2\n')
  })

  it('派送後 doc 已變更：結果丟棄；之後的新結果照常套用', async () => {
    const releases: ((d: Diagnostic[]) => void)[] = []
    const texts: string[] = []
    const ed = make({
      doc: 'abc',
      lintDelay: 0,
      lint: (text) => {
        texts.push(text)
        return new Promise<Diagnostic[]>((r) => releases.push(r))
      },
    })
    forceLinting(ed.view)
    await vi.waitFor(() => expect(releases.length).toBe(1))
    ed.view.dispatch({ changes: { from: 0, insert: 'X' } })
    releases[0]!([{ severity: 'error', message: 'stale', from: 0, to: 1 }])
    await new Promise((r) => setTimeout(r, 30))
    expect(diagsOf(ed)).toEqual([])
    // doc 變更後 linter 重新排程：新一輪拿到新文字，結果可套用
    forceLinting(ed.view)
    await vi.waitFor(() => expect(releases.length).toBe(2))
    expect(texts).toEqual(['abc', 'Xabc'])
    releases[1]!([{ severity: 'error', message: 'fresh', from: 0, to: 1 }])
    await vi.waitFor(() => expect(diagsOf(ed)).toEqual([{ from: 0, to: 1, message: 'fresh' }]))
  })

  it('lint 擲錯視為無診斷（不留舊標記、不擲出）', async () => {
    let calls = 0
    const ed = make({
      doc: 'abc',
      lintDelay: 0,
      lint: () => {
        calls++
        throw new Error('boom')
      },
    })
    ed.setDiagnostics([{ severity: 'error', message: 'old', from: 0, to: 1 }], ed.getDocRef())
    forceLinting(ed.view)
    await vi.waitFor(() => expect(calls).toBe(1))
    await vi.waitFor(() => expect(diagsOf(ed)).toEqual([]))
  })

  it('推送式 setDiagnostics：docRef 相同才套用', () => {
    const ed = make({ doc: 'abc\ndef' })
    const ref = ed.getDocRef()
    expect(ed.setDiagnostics([{ severity: 'warning', message: 'w', from: 4, to: 7 }], ref)).toBe(true)
    expect(diagsOf(ed)).toEqual([{ from: 4, to: 7, message: 'w' }])
    ed.view.dispatch({ changes: { from: 0, insert: 'Z' } })
    // 既有標記隨變更位移
    expect(diagsOf(ed)).toEqual([{ from: 5, to: 8, message: 'w' }])
    expect(ed.setDiagnostics([{ severity: 'error', message: 'stale', from: 0, to: 1 }], ref)).toBe(false)
    expect(diagsOf(ed)).toEqual([{ from: 5, to: 8, message: 'w' }])
  })

  it('語言層切換不影響既有 lint 標記位置', () => {
    const ed = make({ doc: 'x'.repeat(200_000) + '\nbad\n', languageThresholds: { offAbove: 200_010, onAtOrBelow: 180_000 } })
    const ref = ed.getDocRef()
    ed.setDiagnostics([{ severity: 'error', message: 'bad', from: 200_001, to: 200_004 }], ref)
    ed.view.dispatch({ changes: { from: 0, insert: 'y'.repeat(20) } })
    expect(ed.isLanguageOn()).toBe(false)
    expect(diagsOf(ed)).toEqual([{ from: 200_021, to: 200_024, message: 'bad' }])
    expect(ed.view.state.doc.sliceString(200_021, 200_024)).toBe('bad')
    ed.view.dispatch({ changes: { from: 0, to: 30_000 } })
    expect(ed.isLanguageOn()).toBe(true)
    expect(diagsOf(ed)).toEqual([{ from: 170_021, to: 170_024, message: 'bad' }])
    expect(ed.view.state.doc.sliceString(170_021, 170_024)).toBe('bad')
  })
})

describe('雜項', () => {
  it('focus／destroy 不擲錯；選取 API 正常', () => {
    const ed = make({ doc: 'abc' })
    ed.view.dispatch({ selection: EditorSelection.single(1) })
    expect(() => ed.focus()).not.toThrow()
  })
})
