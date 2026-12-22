/**
 * openapi-editor 主頁的 DOM 呈現（T3.0 自 `app.ts` 拆出）：下載按鈕（停用原因）、錯誤清單、
 * 預覽區（過期徽章、手動預覽鈕、覆蓋層）與狀態列的語言層槽位。
 *
 * 一律由 `getState()`（`state.latest`、`previewView()`、`languageOff`）推得，不另存平行
 * 狀態；只保留「避免重寫」用的記憶（錯誤清單的 `latest` 參照、徽章與語言槽位目前是否顯示）。
 * 要顯示的資料由 `present.ts` 的純函式產生，本檔只負責寫 DOM 與焦點管理。
 *
 * ── `#preview-frame-host` 擁有權（PLAN〈M3 交接〉2）──
 * host 的子節點分屬三方，各自只動自己的節點，任何一方都不得對 host `replaceChildren`、
 * 也不得移動 host（斷點切換只改 CSS；移動含 iframe 的節點會使 iframe 重新載入）：
 * - `#preview-overlay`：本檔建立（`prepend`）並切換 `hidden`／文字。
 * - `#preview-placeholder`：index.html 靜態佔位；（T3.6）文字由本檔依狀態改寫（平時
 *   `APP_STRINGS.previewLoading`、dead 時 `previewStopped`），節點本身不增刪、不搬移。只在
 *   mount 沒有 iframe 時可見（style.css `:has()`）。
 * - `#preview-frame-mount`：本檔建立（`append`，空節點），**唯一**交給 bridge 的掛載點
 *   （`BridgeContext.mount`）；其子節點（iframe）歸 bridge 管理，本檔不碰。
 *
 * ── 預覽控制列（T3.6；都在 host 之外，本檔建立）──
 * - `#preview-notice`：dead 原因與「已停止自動渲染」說明（一般文字；播報由 reducer 的 alert 負責，
 *   這裡不再寫 live region）。
 * - `#preview-force-button`「仍要渲染」（停止自動渲染時）、`#preview-reload-button`「重新載入
 *   預覽」（dead 且原因不是 `unavailable` 時）。按下後若按鈕隱藏，焦點移到預覽區。
 * - `#preview-link-fallback`：「若沒有開啟，點此：<網址>」後備列（真正的
 *   `<a target="_blank" rel="noopener noreferrer">`，位於 host 之後）。第一次有 `open-link` 的結果
 *   為 `opened` 或 `throttled` 時才出現，之後保持顯示，也只有這兩種結果會改寫網址；其他結果
 *   （沒有使用者啟動、焦點不在預覽、網址不合格）不顯示也不更動。
 * - 狀態列 `preview` 槽位：iframe `error`、`rendered.hasErrors`、`rendered.blocked`。
 */
import { buttonStates, type ButtonState, type DownloadFormat } from './download.js'
import {
  APP_STRINGS,
  FORMAT_LABEL,
  LANGUAGE_SLOT,
  PREVIEW_SLOT,
  errorListItems,
  outcomeSummary,
  previewNoticeLines,
  previewStatusLines,
  showReloadButton,
} from './present.js'
import { STATE_STRINGS, previewView, type EditorState } from './state.js'

/** 依 id 取頁面節點；缺少即擲錯（頁面骨架與程式不一致）。 */
export function must<T extends Element>(doc: Document, id: string): T {
  const el = doc.getElementById(id)
  if (el === null) throw new Error(`openapi-editor：找不到 #${id}`)
  return el as unknown as T
}

export interface ViewDeps {
  document: Document
  getState(): EditorState
  /** 最近一次排程解析的文字（下載按鈕在 worker 失敗／尚無結果時以首字元推定）。 */
  getLastText(): string
  setStatusSlot(slot: string, lines: readonly string[]): void
  /** 錯誤清單項目點擊：移動游標到 offset 並聚焦編輯器。 */
  onJump(from: number): void
  /** worker-timeout 的「以較長時限重試」。 */
  onRetry(): void
}

export interface View {
  readonly downloadButtons: Readonly<Record<DownloadFormat, HTMLButtonElement>>
  readonly manualButton: HTMLButtonElement
  /** 「仍要渲染」（T3.6）。 */
  readonly forceButton: HTMLButtonElement
  /** 「重新載入預覽」（T3.6）。 */
  readonly reloadButton: HTMLButtonElement
  /** `#preview-frame-mount`：bridge 專屬掛載點（見檔頭擁有權）。 */
  readonly frameMount: HTMLElement
  /** 下載進行中：兩鈕停用（並立即重繪按鈕）。 */
  setDownloadBusy(busy: boolean): void
  renderButtons(): void
  /** 後備列改指向 `url`（須已經 `validateExternalUrl`）並常駐顯示。 */
  showLinkFallback(url: string): void
  /** 依序：錯誤清單、下載按鈕、預覽區、語言層槽位。 */
  render(): void
}

export function createView(deps: ViewDeps): View {
  const doc = deps.document
  const btn: Record<DownloadFormat, HTMLButtonElement> = {
    yaml: must<HTMLButtonElement>(doc, 'download-yaml'),
    json: must<HTMLButtonElement>(doc, 'download-json'),
  }
  const errorSection = must<HTMLElement>(doc, 'error-list-section')
  const errorList = must<HTMLOListElement>(doc, 'error-list')
  const errorCount = must<HTMLElement>(doc, 'error-count')
  const errorEmpty = must<HTMLElement>(doc, 'error-list-empty')
  const badge = must<HTMLElement>(doc, 'preview-badge')
  const frameHost = must<HTMLElement>(doc, 'preview-frame-host')
  const previewSection = must<HTMLElement>(doc, 'preview-section')
  const manualBtn = must<HTMLButtonElement>(doc, 'preview-manual-button')

  // 下載停用原因（可見文字＋aria-describedby；index.html 不動，於此建立）。
  const reasonNote = doc.createElement('p')
  reasonNote.id = 'download-reason'
  reasonNote.dataset.testid = 'download-reason'
  reasonNote.className = 'oae-toolbar__note oae-download-reason'
  const reasonSpan: Record<DownloadFormat, HTMLSpanElement> = {
    yaml: doc.createElement('span'),
    json: doc.createElement('span'),
  }
  for (const f of ['yaml', 'json'] as const) {
    reasonSpan[f].id = `download-${f}-reason`
    reasonSpan[f].dataset.testid = `download-${f}-reason`
    reasonSpan[f].hidden = true
    reasonNote.append(reasonSpan[f])
  }
  btn.json.closest('.oae-toolbar__group')?.after(reasonNote)

  // 預覽覆蓋層（「尚無內容」／錯誤摘要），疊在 #preview-frame-host 之上。
  const overlay = doc.createElement('p')
  overlay.id = 'preview-overlay'
  overlay.dataset.testid = 'preview-overlay'
  overlay.className = 'oae-preview__overlay'
  overlay.hidden = true
  frameHost.prepend(overlay)

  // bridge 專屬掛載點（見檔頭擁有權）：空節點，M2 的 no-op bridge 不放任何東西。
  const frameMount = doc.createElement('div')
  frameMount.id = 'preview-frame-mount'
  frameMount.dataset.testid = 'preview-frame-mount'
  frameHost.append(frameMount)

  const placeholder = must<HTMLElement>(doc, 'preview-placeholder')

  // 預覽控制列（T3.6；見檔頭）：說明列＋兩個按鈕，接在「預覽」鈕之後、host 之前。
  const notice = doc.createElement('p')
  notice.id = 'preview-notice'
  notice.dataset.testid = 'preview-notice'
  notice.className = 'oae-preview__notice'
  notice.hidden = true
  const forceBtn = doc.createElement('button')
  forceBtn.type = 'button'
  forceBtn.id = 'preview-force-button'
  forceBtn.dataset.testid = 'preview-force-button'
  forceBtn.className = 'btn oae-preview__action'
  forceBtn.textContent = STATE_STRINGS.forceRender
  forceBtn.hidden = true
  const reloadBtn = doc.createElement('button')
  reloadBtn.type = 'button'
  reloadBtn.id = 'preview-reload-button'
  reloadBtn.dataset.testid = 'preview-reload-button'
  reloadBtn.className = 'btn oae-preview__action'
  reloadBtn.textContent = STATE_STRINGS.reloadPreview
  reloadBtn.hidden = true
  manualBtn.after(notice, forceBtn, reloadBtn)

  // 外部連結後備列「若沒有開啟，點此：<網址>」：初始隱藏，open-link 結果為 opened／throttled
  // 時才由 `showLinkFallback` 顯示或改寫（見檔頭）。
  const fallback = doc.createElement('p')
  fallback.id = 'preview-link-fallback'
  fallback.dataset.testid = 'preview-link-fallback'
  fallback.className = 'oae-preview__fallback'
  fallback.hidden = true
  const fallbackLink = doc.createElement('a')
  fallbackLink.id = 'preview-link-fallback-link'
  fallbackLink.dataset.testid = 'preview-link-fallback-link'
  fallbackLink.target = '_blank'
  fallbackLink.rel = 'noopener noreferrer'
  fallback.append(APP_STRINGS.linkFallback, fallbackLink)
  frameHost.after(fallback)

  let downloadBusy = false

  function renderButtons(): void {
    const states = buttonStates(deps.getState().latest?.outcome ?? null, deps.getLastText())
    const sameReason =
      !states.yaml.enabled && !states.json.enabled && states.yaml.reason === states.json.reason
    for (const f of ['yaml', 'json'] as const) {
      const s: ButtonState = states[f]
      const b = btn[f]
      b.disabled = downloadBusy || !s.enabled
      const span = reasonSpan[f]
      if (s.enabled || s.reason === undefined) {
        b.removeAttribute('title')
        b.removeAttribute('aria-describedby')
        span.hidden = true
        span.textContent = ''
        continue
      }
      b.title = s.reason
      if (sameReason && f === 'json') {
        // 兩鈕同一原因：只顯示一次，兩鈕都指向它。
        span.hidden = true
        span.textContent = ''
        b.setAttribute('aria-describedby', reasonSpan.yaml.id)
      } else {
        span.hidden = false
        span.textContent = sameReason ? s.reason : APP_STRINGS.downloadReason(FORMAT_LABEL[f], s.reason)
        b.setAttribute('aria-describedby', span.id)
      }
    }
    reasonNote.hidden = reasonSpan.yaml.hidden && reasonSpan.json.hidden
  }

  let renderedLatest: EditorState['latest'] | undefined
  function renderErrorList(): void {
    const latest = deps.getState().latest
    if (renderedLatest === latest) return
    renderedLatest = latest
    const hadFocus = errorList.contains(doc.activeElement)
    const items = errorListItems(latest?.outcome ?? null)
    errorList.replaceChildren()
    let errors = 0
    for (const item of items) {
      if (item.severity === 'error') errors++
      const li = doc.createElement('li')
      li.className = `oae-errors__item oae-errors__item--${item.severity}`
      const text = item.severity === 'warning' ? APP_STRINGS.warningPrefix + item.text : item.text
      const from = item.from
      if (from !== undefined) {
        const jump = doc.createElement('button')
        jump.type = 'button'
        jump.className = 'oae-errors__jump'
        jump.textContent = text
        jump.addEventListener('click', () => deps.onJump(from))
        li.append(jump)
      } else {
        const span = doc.createElement('span')
        span.textContent = text
        li.append(span)
      }
      if (item.action === 'retry') {
        const retry = doc.createElement('button')
        retry.type = 'button'
        retry.className = 'btn oae-errors__retry'
        retry.dataset.testid = 'retry-longer'
        retry.textContent = APP_STRINGS.retryLonger
        retry.addEventListener('click', () => deps.onRetry())
        li.append(' ', retry)
      }
      errorList.append(li)
    }
    errorCount.textContent = String(errors)
    errorEmpty.hidden = errors > 0
    // 被重建的項目若持有焦點，焦點移回錯誤清單區（tabindex=-1），不掉到 body。
    if (hadFocus) errorSection.focus()
  }

  let badgeShown = false
  /** 狀態列預覽槽位目前內容（只在改變時重寫狀態列）。 */
  let previewSlotKey = ''
  function renderPreview(): void {
    const state = deps.getState()
    const view = previewView(state)
    // 徽章在「結果未到」與（T3.6）「最新 seq 已送出、等 rendered」期間維持原狀：字面判定式在這
    // 兩段都是 stale，若照實顯示，每次成功的編輯都會閃一下「預覽已過期」。代價是慢渲染期間不顯示
    // 徽章（watchdog 15 s 會收尾）；從錯誤恢復時則維持顯示到 rendered 確認為止。
    const awaitingRender =
      state.bridge === 'rendering' && state.latest !== null && state.latest.seq === state.latestParseSeq && state.sentSeq === state.latest.seq
    if (!view.parsePending && !awaitingRender) badgeShown = view.status === 'stale'
    // 手動預覽模式（PLAN〈草稿〉開機哨兵）：常駐「按下預覽以渲染」＋「預覽」鈕；只有按鈕退出。
    // 此模式只在開頁時進入，期間沒有任何渲染，所以不會與「預覽已過期」同時成立。
    if (view.manualMode) {
      badge.hidden = false
      badge.textContent = STATE_STRINGS.manualHint
      manualBtn.setAttribute('aria-describedby', badge.id)
    } else {
      badge.hidden = !badgeShown
      badge.textContent = badgeShown ? STATE_STRINGS.staleBadge : ''
      manualBtn.removeAttribute('aria-describedby')
    }
    if (manualBtn.hidden === view.manualMode) {
      const hadFocus = doc.activeElement === manualBtn
      manualBtn.hidden = !view.manualMode
      // 按下後按鈕隱藏：焦點移到預覽區（tabindex=-1），不掉到 body。
      if (hadFocus && manualBtn.hidden) previewSection.focus()
    }
    const latest = state.latest?.outcome ?? null
    if (view.overlay === 'empty') {
      overlay.hidden = false
      overlay.textContent = STATE_STRINGS.emptyOverlay
    } else if (view.overlay === 'explain' && latest !== null) {
      overlay.hidden = false
      overlay.textContent = outcomeSummary(latest)
    } else {
      overlay.hidden = true
      overlay.textContent = ''
    }

    // T3.6：dead／停止自動渲染的說明列與按鈕、佔位文字、狀態列預覽槽位。
    const placeholderText = view.deadReason !== null ? APP_STRINGS.previewStopped : APP_STRINGS.previewLoading
    if (placeholder.textContent !== placeholderText) placeholder.textContent = placeholderText
    const noticeText = previewNoticeLines(view).join(' ')
    if (notice.textContent !== noticeText) notice.textContent = noticeText
    notice.hidden = noticeText === ''
    const hadFocus = doc.activeElement === forceBtn || doc.activeElement === reloadBtn
    toggleAction(forceBtn, view.autoRenderStopped)
    toggleAction(reloadBtn, showReloadButton(view))
    // 按下後按鈕隱藏（例如重新載入後恢復）：焦點移到預覽區，不掉到 body。
    if (hadFocus && (doc.activeElement === null || doc.activeElement === doc.body)) previewSection.focus()
    const statusLines = previewStatusLines(view)
    const statusKey = statusLines.join('\n')
    if (statusKey !== previewSlotKey) {
      previewSlotKey = statusKey
      deps.setStatusSlot(PREVIEW_SLOT, statusLines)
    }
  }

  /** 切換預覽動作鈕；顯示時以 `aria-describedby` 指向說明列。 */
  function toggleAction(b: HTMLButtonElement, show: boolean): void {
    if (show) {
      b.hidden = false
      b.setAttribute('aria-describedby', notice.id)
      return
    }
    if (b.hidden) return
    const focused = doc.activeElement === b
    b.hidden = true
    b.removeAttribute('aria-describedby')
    if (focused) b.blur()
  }

  /** 語言層槽位目前是否顯示（只在 `state.languageOff` 改變時重寫狀態列）。 */
  let languageSlotShown = false
  function renderLanguageSlot(): void {
    const off = deps.getState().languageOff
    if (off === languageSlotShown) return
    languageSlotShown = off
    deps.setStatusSlot(LANGUAGE_SLOT, languageSlotShown ? [STATE_STRINGS.languageOff] : [])
  }

  return {
    downloadButtons: btn,
    manualButton: manualBtn,
    forceButton: forceBtn,
    reloadButton: reloadBtn,
    frameMount,
    setDownloadBusy(busy: boolean): void {
      downloadBusy = busy
      renderButtons()
    },
    renderButtons,
    showLinkFallback(url: string): void {
      fallbackLink.href = url
      fallbackLink.textContent = url
      fallback.hidden = false
    },
    render(): void {
      renderErrorList()
      renderButtons()
      renderPreview()
      renderLanguageSlot()
    },
  }
}
