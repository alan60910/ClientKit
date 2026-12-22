/**
 * T2.2（(internal design doc) r4：D3、G1、U12／U13／R13、〈輸入閘口〉、
 * 〈檔名〉undo 範圍、模組表 `editor.ts`、〈M2〉；TASKS.md T2.2）：CodeMirror 6 組裝。
 *
 * ── 組成（D3：最小組合，不用 basicSetup，**不掛 `indentWithTab`**）──
 * lineNumbers、highlightSpecialChars、drawSelection、history＋historyKeymap、
 * defaultKeymap、search＋searchKeymap、lint（lintGutter＋lintKeymap；有 `lint` 回呼才掛
 * `linter`）、語言層 Compartment（`yaml()`／`json()`＋`syntaxHighlighting`）、長度封頂、
 * basename StateField、檔案拖放攔截、aria-label。Tab／Shift+Tab 不被攔截（焦點照常移出）。
 * 未掛 fold UI（foldGutter／foldKeymap）：G1 不要求，維持最小組合。
 *
 * ── 公開 API ──
 * `createEditor(options): EditorHandle`
 *   options（皆可省略，除 `parent`）：
 *   - `parent`：掛載點。
 *   - `doc`：初始內容（不經 transaction，因此**不受封頂**；還原草稿須由呼叫端先檢查長度）。
 *   - `language`：`'yaml' | 'json'`，預設 `'yaml'`。
 *   - `basename`：初始 `{ base, yml }`，預設 `{ base: 'openapi', yml: false }`。
 *   - `lint(text)`：回傳 `Diagnostic[]`（或其 Promise）。`text` 一律是
 *     `view.state.doc.toString()`（S3：BOM／CRLF 對齊的前提）；結果以派送時的 doc 參照比對，
 *     不符即丟棄（`@codemirror/lint` 本身也會丟棄）。無 `from` 的 Diagnostic 不畫標記
 *     （只進錯誤清單，由 main.ts 處理）。回呼擲錯／reject 視為「沒有診斷」。
 *   - `lintDelay`：linter 延遲 ms，預設 750（CM6 預設）。
 *   - `onFileDrop(files)`：拖放到編輯區且 `dataTransfer.files` 非空時呼叫（`File[]`，全部
 *     交出，多檔只取第一個由 gate 決定）；此時 `preventDefault` 並阻止 CM6 預設插入。
 *     文字拖放不呼叫，交給 CM6 原生處理（仍受長度封頂）。
 *   - `onEvent(e)`：`{type:'too-long'}`（每個被拒的 transaction／批次一次）、
 *     `{type:'language-off'}`（每次轉入關閉一次）、`{type:'language-on'}`（轉回開啟；
 *     PLAN：恢復不播報，由狀態機決定）。**建立時不發事件**：初始文件已 > 200,000 時語言層
 *     直接以關閉狀態建立，呼叫端以 `isLanguageOn()` 判斷是否要播報。
 *   - 注意：`onEvent`／`onDocChange` 在 CM6 view update **進行中**同步呼叫（undo 守衛的 `too-long`
 *     除外），回呼內不得同步呼叫 `replaceAll`／`setLanguage`／`setDiagnostics`／`view.dispatch`
 *     （CM6 禁止巢狀 update，會擲錯）；需要時以 `queueMicrotask` 延後。
 *   - `onDocChange({ length })`：每次 doc 實際改變後呼叫。**刻意不帶全文**（4,000,000 units
 *     每鍵 `toString()` 太貴）；main.ts 在 debounce 到期時再呼叫 `getText()`。
 *   - `capUnits`：長度上限，預設 `INPUT_MAX_UNITS`；可給函式（測試以此在編輯中途調降上限）。
 *   - `languageThresholds`：`{ offAbove, onAtOrBelow }`，預設 200,000／180,000（可注入供測試）。
 *   - `ariaLabel`：編輯區 `aria-label`。
 *
 *   `EditorHandle`：
 *   - `view`：底層 `EditorView`。
 *   - `getText()`／`getLength()`／`getDocRef()`（目前 doc 的 `Text` 參照，供推送式診斷比對）。
 *   - `replaceAll(text, { basename?, yml?, userEvent? })`：**單一 transaction** 取代全文（進 undo
 *     歷史、`isolateHistory: 'full'` 不與前後打字合併；帶 basename 時同一 transaction 附
 *     `setBasename`，undo 一併還原上一個 basename）。超過上限（且增長）時**不派送、不發
 *     `too-long`、回傳 false**——檔案來源由 gate 自行檢查並播報（PLAN〈輸入閘口〉），避免重播。
 *     成功回傳 true。游標移到開頭。
 *   - `getBasename()`：`{ base, yml }`。
 *   - `getLanguage()`／`setLanguage(lang)`：語言層關閉時只記下模式，恢復時套用。
 *   - `isLanguageOn()`。
 *   - `setDiagnostics(diags, docRef)`：推送式診斷（例如重用預覽解析結果）；`docRef` 須為取
 *     文字當下的 `getDocRef()`，不符即丟棄並回傳 false。
 *   - `focus()`、`destroy()`。
 *
 * ── 長度封頂（U13，PLAN〈輸入閘口〉r4）──
 * 規則（`exceedsCap`）：結果長度 > 上限 **且** 結果長於變更前才拒絕；「≤ 上限或不增長」一律
 * 放行（剛好等於上限可過；已超限的文件仍可刪減）。
 * - 打字／貼上／文字拖放：`EditorState.transactionFilter`。被拒時把該 transaction 換成只帶
 *   `capRejected` effect 的空 transaction，updateListener 見到才發 `too-long`——事件只來自
 *   實際套用的 transaction，filter 本身無副作用（node 可測）。
 * - undo／redo：`@codemirror/commands` history 以 `filter:false` 派送，繞過 filter（S3 §2.3），
 *   故以 `EditorView` 建構選項 `dispatchTransactions` 再擋一次：批次中任一 transaction 違規即
 *   整批丟棄並發一次 `too-long`；history 不被消耗（放寬後可再 undo）。
 *
 * ── 語言層（U12／R13）──
 * `languageOnField` 記錄開關；`EditorState.transactionExtender`（`filter:false` 也會套用）在每個
 * doc 變更的 transaction 以 `nextLanguageOn(prev, newLength)` 判定，有轉換就在**同一個**
 * transaction 附上 `Compartment.reconfigure`：> 200,000 拿掉語言擴充＋`syntaxHighlighting`，
 * 降到 ≤ 180,000 才恢復（遲滯）。YAML 與 JSON 同門檻（兩種模式皆經實測）。
 * lint 標記存在 `@codemirror/lint` 自己的 StateField，不依賴語言層。
 */
import {
  Compartment,
  EditorState,
  StateEffect,
  StateField,
  type Extension,
  type Text,
  type Transaction,
} from '@codemirror/state'
import { EditorView, drawSelection, highlightSpecialChars, keymap, lineNumbers } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, invertedEffects, isolateHistory } from '@codemirror/commands'
import { syntaxHighlighting } from '@codemirror/language'
import { classHighlighter } from '@lezer/highlight'
import { yaml } from '@codemirror/lang-yaml'
import { json } from '@codemirror/lang-json'
import {
  linter,
  lintGutter,
  lintKeymap,
  setDiagnostics as cmSetDiagnostics,
  type Diagnostic as CmDiagnostic,
} from '@codemirror/lint'
import { search, searchKeymap } from '@codemirror/search'
import { DEFAULT_BASENAME } from './filename.js'
import { INPUT_MAX_UNITS, LANGUAGE_OFF_ABOVE, LANGUAGE_ON_AT_OR_BELOW, type Diagnostic } from './types.js'

export type EditorLanguage = 'yaml' | 'json'

export type EditorEvent = { type: 'too-long' } | { type: 'language-off' } | { type: 'language-on' }

/** basename 與來源是否為 `.yml`（同 `filename.ts` `SanitizedBasename`）。 */
export interface Basename {
  base: string
  yml: boolean
}

export interface LanguageThresholds {
  /** 長度 **超過** 此值時關閉語言層。 */
  offAbove: number
  /** 已關閉時，長度 **≤** 此值才恢復。 */
  onAtOrBelow: number
}

export const DEFAULT_LANGUAGE_THRESHOLDS: LanguageThresholds = {
  offAbove: LANGUAGE_OFF_ABOVE,
  onAtOrBelow: LANGUAGE_ON_AT_OR_BELOW,
}

export type LintFn = (text: string) => readonly Diagnostic[] | Promise<readonly Diagnostic[]>

// ───────────────────────── 純邏輯 ─────────────────────────

/** 長度封頂規則：結果 > 上限且比變更前長才拒絕。 */
export function exceedsCap(newLength: number, oldLength: number, cap: number): boolean {
  return newLength > cap && newLength > oldLength
}

/** transaction 是否違反長度封頂（沒有改 doc 的一律不違反）。 */
export function transactionExceedsCap(tr: Transaction, cap: number): boolean {
  return tr.docChanged && exceedsCap(tr.newDoc.length, tr.startState.doc.length, cap)
}

/** `dispatchTransactions` 守衛：整批都不違規才可套用。 */
export function transactionsWithinCap(trs: readonly Transaction[], cap: number): boolean {
  return !trs.some((tr) => transactionExceedsCap(tr, cap))
}

/** R13 遲滯：開啟中 → 長度 ≤ offAbove 才維持開；關閉中 → 長度 ≤ onAtOrBelow 才恢復。 */
export function nextLanguageOn(
  prevOn: boolean,
  length: number,
  thresholds: LanguageThresholds = DEFAULT_LANGUAGE_THRESHOLDS,
): boolean {
  return prevOn ? length <= thresholds.offAbove : length <= thresholds.onAtOrBelow
}

/** 初始狀態：沒有「前一狀態」，視同開啟中套用一次（> offAbove 即關閉）。 */
export function initialLanguageOn(
  length: number,
  thresholds: LanguageThresholds = DEFAULT_LANGUAGE_THRESHOLDS,
): boolean {
  return nextLanguageOn(true, length, thresholds)
}

/** lint 結果是否已過期：派送時的 doc 參照與目前不同即過期。 */
export function isStaleDoc(dispatched: Text, current: Text): boolean {
  return dispatched !== current
}

/**
 * 共用 Diagnostic（UTF-16 offset）→ CM6 Diagnostic。沒有有限 `from` 的略過；位置夾在
 * `[0, doc.length]`；`to` 缺省或 < `from` 時視為零寬，零寬且不在文末時擴成一個字元
 * （落在高代理時擴成整個代理對），讓標記看得見。
 */
export function toCmDiagnostics(diags: readonly Diagnostic[], doc: Text): CmDiagnostic[] {
  const len = doc.length
  const out: CmDiagnostic[] = []
  for (const d of diags) {
    if (typeof d.from !== 'number' || !Number.isFinite(d.from)) continue
    const from = clamp(Math.trunc(d.from), 0, len)
    let to = typeof d.to === 'number' && Number.isFinite(d.to) ? clamp(Math.trunc(d.to), from, len) : from
    if (to === from && from < len) {
      const code = doc.sliceString(from, from + 1).charCodeAt(0)
      to = code >= 0xd800 && code <= 0xdbff && from + 2 <= len ? from + 2 : from + 1
    }
    out.push({ from, to, severity: d.severity, message: d.message })
  }
  return out
}

function clamp(n: number, lo: number, hi: number): number {
  return n < lo ? lo : n > hi ? hi : n
}

/** 拖放判定：`dataTransfer.files` 非空 → 回傳檔案陣列（攔截）；否則 null（交給 CM6）。 */
export function droppedFiles(event: { dataTransfer?: { files?: ArrayLike<File> | null } | null }): File[] | null {
  const files = event.dataTransfer?.files
  if (!files || files.length === 0) return null
  return Array.from(files)
}

// ───────────────────────── 狀態層 ─────────────────────────

export const setBasename = StateEffect.define<Basename>()

export const basenameField = StateField.define<Basename>({
  create: () => ({ base: DEFAULT_BASENAME, yml: false }),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setBasename)) value = e.value
    return value
  },
})

/** undo／redo 一併還原 basename（PLAN〈檔名〉undo 範圍；S3 §5）。 */
const basenameHistory = invertedEffects.of((tr) => {
  const out: StateEffect<Basename>[] = []
  for (const e of tr.effects) if (e.is(setBasename)) out.push(setBasename.of(tr.startState.field(basenameField)))
  return out
})

export const setLanguageMode = StateEffect.define<EditorLanguage>()

export const languageModeField = StateField.define<EditorLanguage>({
  create: () => 'yaml',
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setLanguageMode)) value = e.value
    return value
  },
})

const setLanguageOn = StateEffect.define<boolean>()

export const languageOnField = StateField.define<boolean>({
  create: () => true,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setLanguageOn)) value = e.value
    return value
  },
})

/** 被 transactionFilter 拒絕的 transaction 改帶此 effect（值＝被拒的結果長度）。 */
export const capRejected = StateEffect.define<number>()

/**
 * 語法高亮用 `classHighlighter`：token 帶穩定 class（`tok-propertyName`、`tok-string`…），
 * 配色由 style.css 以 `--oae-tok-*` 變數依淺色／深色主題給值（不用 defaultHighlightStyle
 * 的產生 class，否則深色主題無法覆寫）。
 */
function languageSupport(lang: EditorLanguage): Extension {
  return [lang === 'json' ? json() : yaml(), syntaxHighlighting(classHighlighter)]
}

export interface EditorStateConfig {
  doc?: string
  language?: EditorLanguage
  basename?: Basename
  capUnits?: number | (() => number)
  languageThresholds?: LanguageThresholds
}

interface Core {
  extension: Extension
  compartment: Compartment
  cap: () => number
}

function buildCore(config: EditorStateConfig, initialLength: number): Core {
  const capOpt = config.capUnits ?? INPUT_MAX_UNITS
  const cap = typeof capOpt === 'function' ? capOpt : () => capOpt
  const thresholds = config.languageThresholds ?? DEFAULT_LANGUAGE_THRESHOLDS
  const language = config.language ?? 'yaml'
  const basename = config.basename ?? { base: DEFAULT_BASENAME, yml: false }
  const initialOn = initialLanguageOn(initialLength, thresholds)
  const compartment = new Compartment()

  const extension: Extension = [
    history(),
    basenameField.init(() => basename),
    basenameHistory,
    languageModeField.init(() => language),
    languageOnField.init(() => initialOn),
    compartment.of(initialOn ? languageSupport(language) : []),
    EditorState.transactionFilter.of((tr) =>
      transactionExceedsCap(tr, cap()) ? { effects: capRejected.of(tr.newDoc.length) } : tr,
    ),
    EditorState.transactionExtender.of((tr) => {
      if (!tr.docChanged) return null
      const prev = tr.startState.field(languageOnField)
      const next = nextLanguageOn(prev, tr.newDoc.length, thresholds)
      if (next === prev) return null
      let mode = tr.startState.field(languageModeField)
      for (const e of tr.effects) if (e.is(setLanguageMode)) mode = e.value
      return { effects: [setLanguageOn.of(next), compartment.reconfigure(next ? languageSupport(mode) : [])] }
    }),
  ]
  return { extension, compartment, cap }
}

/**
 * 狀態層組裝（不含 DOM 相關擴充）：history、basename、語言層、封頂 filter、語言 extender。
 * node 測試與 `createEditor` 共用同一份規則。
 */
export function createEditorState(config: EditorStateConfig = {}, extra: Extension = []): EditorState {
  const doc = config.doc ?? ''
  const core = buildCore(config, doc.length)
  return EditorState.create({ doc, extensions: [core.extension, extra] })
}

// ───────────────────────── View 層 ─────────────────────────

export interface CreateEditorOptions extends EditorStateConfig {
  parent: Element | DocumentFragment
  lint?: LintFn
  lintDelay?: number
  onFileDrop?: (files: File[]) => void
  onEvent?: (event: EditorEvent) => void
  onDocChange?: (info: { length: number }) => void
  ariaLabel?: string
}

export interface ReplaceAllOptions {
  /** 新的 basename（`filename.ts` `sanitizeBasename` 的 `base`）；省略則 basename 不變。 */
  basename?: string
  /** 來源是否為 `.yml`；只在給了 `basename` 時使用，預設 false。 */
  yml?: boolean
  /** 預設 `input.upload`。 */
  userEvent?: string
}

export interface EditorHandle {
  readonly view: EditorView
  getText(): string
  getLength(): number
  getDocRef(): Text
  replaceAll(text: string, options?: ReplaceAllOptions): boolean
  getBasename(): Basename
  getLanguage(): EditorLanguage
  setLanguage(lang: EditorLanguage): void
  isLanguageOn(): boolean
  setDiagnostics(diags: readonly Diagnostic[], docRef: Text): boolean
  focus(): void
  destroy(): void
}

export function createEditor(options: CreateEditorOptions): EditorHandle {
  const doc = options.doc ?? ''
  const core = buildCore(options, doc.length)
  const emit = (event: EditorEvent): void => options.onEvent?.(event)

  const lintFn = options.lint
  const lintExtension: Extension = lintFn
    ? linter(
        async (view) => {
          const dispatched = view.state.doc
          let diags: readonly Diagnostic[]
          try {
            diags = await lintFn(dispatched.toString())
          } catch {
            diags = []
          }
          // 過期結果丟棄（@codemirror/lint 也會以 doc 參照比對後丟棄，此為明示的同一規則）
          if (isStaleDoc(dispatched, view.state.doc)) return []
          return toCmDiagnostics(diags, dispatched)
        },
        { delay: options.lintDelay ?? 750 },
      )
    : []

  const extensions: Extension = [
    core.extension,
    lineNumbers(),
    highlightSpecialChars(),
    drawSelection(),
    search({ top: true }),
    lintGutter(),
    lintExtension,
    keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...lintKeymap]),
    EditorView.contentAttributes.of({ 'aria-label': options.ariaLabel ?? 'OpenAPI 規格內容' }),
    EditorView.domEventHandlers({
      drop(event) {
        const files = droppedFiles(event)
        if (!files) return false
        event.preventDefault()
        options.onFileDrop?.(files)
        return true
      },
    }),
    EditorView.updateListener.of((update) => {
      for (const tr of update.transactions)
        for (const e of tr.effects) if (e.is(capRejected)) emit({ type: 'too-long' })
      const wasOn = update.startState.field(languageOnField)
      const isOn = update.state.field(languageOnField)
      if (wasOn !== isOn) emit({ type: isOn ? 'language-on' : 'language-off' })
      if (update.docChanged) options.onDocChange?.({ length: update.state.doc.length })
    }),
  ]

  const view = new EditorView({
    parent: options.parent,
    state: EditorState.create({ doc, extensions }),
    dispatchTransactions(trs, v) {
      if (!transactionsWithinCap(trs, core.cap())) {
        emit({ type: 'too-long' })
        return
      }
      v.update(trs)
    },
  })

  return {
    view,
    getText: () => view.state.doc.toString(),
    getLength: () => view.state.doc.length,
    getDocRef: () => view.state.doc,
    replaceAll(text, opts = {}) {
      const before = view.state.doc
      if (exceedsCap(text.length, before.length, core.cap())) return false
      view.dispatch({
        changes: { from: 0, to: before.length, insert: text },
        selection: { anchor: 0 },
        scrollIntoView: true,
        effects: opts.basename !== undefined ? setBasename.of({ base: opts.basename, yml: opts.yml ?? false }) : [],
        annotations: isolateHistory.of('full'),
        userEvent: opts.userEvent ?? 'input.upload',
      })
      // 是否接受已由上方同一條規則決定（filter 用的是同一個述詞）；空文件換空字串也算成功
      return true
    },
    getBasename: () => view.state.field(basenameField),
    getLanguage: () => view.state.field(languageModeField),
    setLanguage(lang) {
      const state = view.state
      if (state.field(languageModeField) === lang) return
      view.dispatch({
        effects: [
          setLanguageMode.of(lang),
          ...(state.field(languageOnField) ? [core.compartment.reconfigure(languageSupport(lang))] : []),
        ],
      })
    },
    isLanguageOn: () => view.state.field(languageOnField),
    setDiagnostics(diags, docRef) {
      if (isStaleDoc(docRef, view.state.doc)) return false
      view.dispatch(cmSetDiagnostics(view.state, toCmDiagnostics(diags, docRef)))
      return true
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  }
}
