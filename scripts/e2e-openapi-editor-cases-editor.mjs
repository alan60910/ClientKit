/**
 * openapi-editor e2e 案例：編輯器這一側（鍵盤、拖放、草稿、大文件語言層、長度上限）。由
 * `e2e-openapi-editor.mjs` 的 `CASES` 列出；撰寫慣例與共用 helper 見
 * `e2e-openapi-editor-cases.mjs`。
 */

import assert from 'node:assert/strict'
import {
  addEarlyScript,
  closePage,
  ofDir,
  ofType,
  previewTitle,
  readUi,
  statusLines,
  uploadAndRender,
  watchAnnouncements,
} from './e2e-openapi-editor-cases.mjs'
import { readStorageKeys, waitFor } from './e2e-openapi-editor-net.mjs'

// ── 共用 ───────────────────────────────────────────────────────────────

const titledSpec = (title, tail = '') => `openapi: 3.0.3
info: { title: ${title}, version: "1" }
paths:
  /a:
    get:
      summary: ${title} operation
      responses: { '200': { description: ok } }
${tail}`

/** 恰好 `units` 個字元的 YAML 註解行，每行 100 字元（末行較長）並以換行結尾。 */
function commentLines(units) {
  const full = Math.floor(units / 100) - 1
  const line = (length) => `# ${'p'.repeat(length - 3)}\n`
  return line(100).repeat(full) + line(units - full * 100)
}

/** 4,000,000 字元等級的比對：不用 `assert.equal`，失敗時才不會印出全文。 */
async function assertEditorText(page, expected, label) {
  const actual = await page.editorText()
  assert.ok(actual === expected, `${label}: editor content differs (${actual.length} units, expected ${expected.length})`)
}

// ── 9 鍵盤全程 ─────────────────────────────────────────────────────────

/** 主頁的 Tab 序：以 data-testid、class 或（iframe）標籤名識別。 */
const TAB_ORDER_BEFORE_PREVIEW = [
  'back-link',
  'theme-toggle',
  'skip-to-toolbar',
  'skip-to-editor',
  'skip-to-errors',
  'skip-to-preview',
  'file-input',
  'download-yaml',
  'download-json',
  'load-sample',
  'clear-button',
  'autosave-toggle',
  'cm-content',
  'error-list-summary',
]
const PREVIEW_LINK = 'http://keyboard.test/'
const KEYBOARD_SPEC = titledSpec('Keyboard').replace('version: "1"', `version: "1", description: '[link](${PREVIEW_LINK})'`)

export const keyboardCase = {
  id: 'keyboard',
  label: 'Tab walks toolbar → editor → preview → out in order, and Shift+Tab walks all the way back',
  async run({ openPage }) {
    const page = await openPage()
    // 以上傳帶入內容：不動焦點，第一個 Tab 從頁首開始。
    await uploadAndRender(page, { name: 'keyboard.yaml', content: KEYBOARD_SPEC })

    /** 目前焦點；在預覽內時附上 iframe 內元素的序號與描述，焦點尚未落到元素上則回 null。 */
    const where = async () => {
      const main = await page.evaluate(() => {
        const el = document.activeElement
        return el.dataset.testid ?? (el.classList[0] || el.tagName.toLowerCase())
      })
      if (main !== 'iframe') return { main, inner: null, key: `${main}` }
      const inner = await page.evaluateInPreview(() => {
        const el = document.activeElement
        if (!document.hasFocus() || el === null || el === document.body) return null
        return { index: [...document.querySelectorAll('*')].indexOf(el), name: el.getAttribute('href') ?? el.className }
      })
      return inner === null ? null : { main, inner: inner.name, key: `iframe ${inner.index}` }
    }
    /** 按一次鍵並等焦點真的移到別處；焦點被攔住時會在這裡逾時。頁尾兩個連結同名，不在此走訪。 */
    const step = async (key) => {
      const before = await where()
      await page.press(key)
      return waitFor(
        async () => {
          const now = await where()
          return now !== null && now.key !== before.key ? now : null
        },
        { timeoutMs: 5000, what: `${key} to move the focus away from ${before.key}` },
      )
    }
    /** 在預覽內一路按 `key` 直到離開，回傳經過的 iframe 內元素與離開後的位置。 */
    const crossPreview = async (first, key) => {
      const inside = []
      let at = first
      while (at.main === 'iframe') {
        inside.push(at.inner)
        assert.ok(inside.length < 30, `focus must be able to leave the preview, still inside after ${inside.join(', ')}`)
        at = await step(key)
      }
      return { inside, at }
    }

    const visited = []
    let at = await step('Tab')
    while (at.main !== 'iframe' && visited.length < 30) {
      visited.push(at.main)
      at = await step('Tab')
    }
    assert.deepEqual(visited, TAB_ORDER_BEFORE_PREVIEW)

    const forward = await crossPreview(at, 'Tab')
    assert.ok(forward.inside.includes(PREVIEW_LINK), `the link in the preview must be a stop: ${forward.inside.join(', ')}`)
    assert.ok(forward.inside.includes('opblock-summary-control'), `the operation must be a stop: ${forward.inside.join(', ')}`)
    assert.equal(await page.evaluate(() => document.activeElement.closest('footer') !== null), true, 'after the preview the focus lands in the footer')

    const backward = await crossPreview(await step('Shift+Tab'), 'Shift+Tab')
    assert.deepEqual(backward.inside, [...forward.inside].reverse())
    const back = [backward.at.main]
    while (back.length < TAB_ORDER_BEFORE_PREVIEW.length) back.push((await step('Shift+Tab')).main)
    assert.deepEqual(back, [...TAB_ORDER_BEFORE_PREVIEW].reverse())

    // Tab 只移動焦點，沒有被當成縮排輸入。
    await assertEditorText(page, KEYBOARD_SPEC, 'after tabbing through the editor twice')
    return { ok: true, note: `${visited.length} stops before the preview, ${forward.inside.length} inside; same path backwards` }
  },
}

// ── 10 拖放上傳 ────────────────────────────────────────────────────────

/**
 * 12,000,000 bytes 的合法 UTF-8 文字檔。每個字 3 bytes，所以只有 4,000,000 個字元，恰好不超過
 * 內容長度上限：會擋下它的只有檔案大小上限（10 MB）。
 */
const OVERSIZED_BYTES = 12_000_000
const oversizedFile = () => ({ name: 'oversized.yaml', content: String.fromCharCode(0x5b57).repeat(OVERSIZED_BYTES / 3) })

export const dropUploadCase = {
  id: 'drop-upload',
  label: 'dropping a file replaces content and file name as one undoable step; a 12 MB file is refused and changes nothing',
  async run({ browser, openPage }) {
    const page = await openPage()
    const downloadName = async () => {
      await waitFor(() => page.evaluate(() => !document.getElementById('download-yaml').disabled), { what: 'the YAML download to be enabled' })
      return (await browser.captureDownload(() => page.click('#download-yaml'))).filename
    }
    const original = titledSpec('Original')
    const dropped = titledSpec('Dropped')
    await uploadAndRender(page, { name: 'original.yaml', content: original })

    let from = await page.bridgeCursor()
    await page.dropFiles({ name: 'dropped.yaml', content: dropped })
    await page.waitForRendered({ from })
    await assertEditorText(page, dropped, 'after the drop')
    assert.equal(await previewTitle(page), 'Dropped')
    assert.equal(await downloadName(), 'dropped.yaml')

    await page.click('.cm-content')
    from = await page.bridgeCursor()
    await page.press('Control+z')
    await page.waitForRendered({ from })
    await assertEditorText(page, original, 'after one undo')
    assert.equal(await previewTitle(page), 'Original')
    assert.equal(await downloadName(), 'original.yaml')

    const announcements = await watchAnnouncements(page)
    const oversized = oversizedFile()
    assert.deepEqual([Buffer.byteLength(oversized.content), oversized.content.length], [OVERSIZED_BYTES, 4_000_000])
    from = await page.bridgeCursor()
    await page.dropFiles(oversized)
    // 「拒絕」與「套用」是同一次判定的兩個結果，所以拒絕訊息出現後不會再有套用。
    const [refusal] = await waitFor(
      async () => {
        const list = await announcements()
        return list.length > 0 ? list : null
      },
      { what: 'the refusal to be announced' },
    )
    assert.ok((await statusLines(page)).includes(refusal.text), 'the refusal is also visible in the status bar')
    await assertEditorText(page, original, 'after the oversized drop')
    assert.equal(await downloadName(), 'original.yaml')
    assert.deepEqual(ofDir(await page.bridgeLog({ from }), 'out'), [])

    // 同一條拖放路徑之後仍然有效。
    await page.dropFiles({ name: 'after.yaml', content: titledSpec('After') })
    await page.waitForRendered({ from })
    assert.equal(await previewTitle(page), 'After')
    return { ok: true, note: `undo restores content and name; ${OVERSIZED_BYTES} bytes refused with 1 announcement` }
  },
}

// ── 11 草稿 ────────────────────────────────────────────────────────────

const DRAFT_LIMIT = 1_000_000
const DRAFT_DEBOUNCE_MS = 1000

/**
 * 攔看主頁送出的 render（頁面內執行）：記下送出當下的哨兵值；`drop` 時不真的送出，預覽永遠
 * 不會回報，等同渲染卡住。
 */
function spyOnRenders({ key, drop }) {
  const { postMessage } = MessagePort.prototype
  window.__e2eSentinelAtSend = []
  MessagePort.prototype.postMessage = function (...args) {
    if (args[0]?.type === 'render') {
      window.__e2eSentinelAtSend.push(localStorage.getItem(key))
      if (drop) return
    }
    postMessage.apply(this, args)
  }
}

/** 讓分頁收不到 `storage` 事件（在產品的 listener 之前註冊），只剩寫入前重讀這一道。 */
function muteStorageEvents() {
  window.addEventListener('storage', (ev) => ev.stopImmediatePropagation(), true)
}

export const draftsCase = {
  id: 'drafts',
  label: 'drafts restore on reopen, are deleted beyond the limit, wait for a click after a hung render, and stop in every tab once turned off',
  timeoutMs: 180_000,
  async run({ browser, openPage }) {
    const keys = readStorageKeys()
    const stored = (page) =>
      page.evaluate((k) => {
        const draft = localStorage.getItem(k.DRAFT_KEY)
        return {
          text: draft === null ? null : JSON.parse(draft).text,
          autosave: localStorage.getItem(k.AUTOSAVE_KEY),
          pending: localStorage.getItem(k.RENDER_PENDING_KEY),
        }
      }, keys)
    const waitForDraft = (page, text, what) => waitFor(async () => (await stored(page)).text === text, { what })
    const checked = (page) => page.evaluate(() => document.getElementById('autosave-toggle').checked)
    const manual = (page) => page.evaluate(() => document.getElementById('preview-manual-button').getClientRects().length > 0)

    // ── 重開還原 ──
    const first = await openPage()
    const sample = await first.editorText()
    await first.evaluate(spyOnRenders, { key: keys.RENDER_PENDING_KEY, drop: false })
    const uploaded = titledSpec('Uploaded')
    await uploadAndRender(first, { name: 'kept.yml', content: uploaded })
    await waitForDraft(first, uploaded, 'the first draft')
    const kept = titledSpec('Kept')
    await first.renderSpec(kept)
    await waitForDraft(first, kept, 'the edited draft')
    // 哨兵只在草稿存在時才寫：第一次送出時還沒有草稿，第二次才有；渲染確認後移除。
    assert.deepEqual(await first.evaluate(() => window.__e2eSentinelAtSend), [null, '1'])
    assert.deepEqual(await stored(first), { text: kept, autosave: null, pending: null })
    await closePage(first)

    const second = await openPage()
    await assertEditorText(second, kept, 'after reopening')
    assert.equal(await previewTitle(second), 'Kept', 'a draft without the sentinel renders on its own')
    assert.equal(await manual(second), false)
    assert.equal((await browser.captureDownload(() => second.click('#download-yaml'))).filename, 'kept.yml')

    // ── 開機哨兵：渲染卡住 → 關分頁 → 重開 ──
    await second.evaluate(spyOnRenders, { key: keys.RENDER_PENDING_KEY, drop: true })
    const hung = titledSpec('Hung')
    await second.setEditorText(hung)
    await waitForDraft(second, hung, 'the draft of the hung content')
    assert.deepEqual(await second.evaluate(() => window.__e2eSentinelAtSend), ['1'])
    assert.equal((await stored(second)).pending, '1')
    await closePage(second)

    const third = await browser.newPage()
    await third.open({ wait: 'preview' })
    await waitFor(async () => ofType(await third.bridgeLog(), 'in', 'ready').length === 1, { what: 'the preview to be ready' })
    await assertEditorText(third, hung, 'after reopening with the sentinel')
    assert.equal(await manual(third), true)
    // 逐鍵輸入一行大整數：內容仍可渲染，而解析結果會在錯誤清單留下警示。警示出現的同一刻，自動
    // 渲染若沒有停止就已經送出，所以此時記錄裡沒有 render 即證明打字不觸發。
    await third.click('.cm-content')
    await third.press('Control+End')
    const typed = 'x-big: 9223372036854775807'
    for (const char of typed) await third.press(char)
    await waitFor(async () => (await readUi(third)).items.some((i) => i.warning), { what: 'the typed content to be parsed' })
    await waitForDraft(third, hung + typed, 'the typed content to be saved')
    assert.deepEqual(ofDir(await third.bridgeLog(), 'out'), [], 'typing must not render')
    assert.equal(await third.evaluateInPreview(() => document.getElementById('swagger-ui')), null)
    assert.equal(await manual(third), true, 'typing must not leave the manual mode')
    assert.equal((await stored(third)).pending, '1', 'a draft saved in manual mode is still unproven')
    await third.click('#preview-manual-button')
    await third.waitForRendered()
    assert.equal(await previewTitle(third), 'Hung')
    assert.equal(await manual(third), false)
    assert.equal((await stored(third)).pending, null)
    await third.renderSpec(titledSpec('Automatic again'))

    // ── 超過草稿上限 ──
    const head = titledSpec('Limit')
    const atLimit = head + commentLines(DRAFT_LIMIT - head.length)
    assert.equal(atLimit.length, DRAFT_LIMIT)
    await third.renderSpec(atLimit)
    await waitForDraft(third, atLimit, 'a draft of exactly the limit')
    // 只剩大文件關閉語法高亮的常駐提示。
    const before = await statusLines(third)
    assert.equal(before.length, 1)
    await third.press('Control+End')
    await third.press('#')
    await waitForDraft(third, null, 'the old draft to be deleted beyond the limit')
    assert.equal(await third.editorLength(), DRAFT_LIMIT + 1)
    const after = await statusLines(third)
    assert.equal(after.length, 2, `a "not saved" notice should be added: ${after.join(' | ')}`)
    assert.ok(after.includes(before[0]))
    await closePage(third)

    const fourth = await openPage()
    await assertEditorText(fourth, sample, 'nothing older may be restored')
    assert.equal((await stored(fourth)).text, null)

    // ── 多分頁：一處關閉，處處停止 ──
    const listening = await openPage()
    const muted = await browser.newPage()
    await addEarlyScript(muted, muteStorageEvents)
    await muted.open()
    const edit = async (page, title) => {
      await page.bringToFront()
      await page.setEditorText(titledSpec(title))
      return titledSpec(title)
    }
    await waitForDraft(fourth, await edit(listening, 'From listening'), 'the draft of the listening tab')
    await waitForDraft(fourth, await edit(muted, 'From muted'), 'the draft of the muted tab')
    await fourth.bringToFront()
    await fourth.click('#autosave-toggle')
    await waitFor(async () => !(await checked(listening)), { what: 'the other tab to follow the setting' })
    assert.equal(await checked(muted), true, 'the muted tab must not have heard about it')
    const off = { text: null, autosave: '0', pending: null }
    assert.deepEqual(await stored(fourth), off)

    for (const [page, title] of [
      [listening, 'Late from listening'],
      [muted, 'Late from muted'],
    ]) {
      await edit(page, title)
      // 同一頁內相同延遲的計時器依設定順序到點：晚於編輯設定的這一個到點時，草稿的寫入時機已過。
      await page.evaluate((ms) => new Promise((ok) => setTimeout(ok, ms)), DRAFT_DEBOUNCE_MS)
      assert.deepEqual(await stored(fourth), off, `${title}: the draft must not come back`)
    }
    assert.equal(await checked(muted), false, 'the muted tab learns it when it tries to write')
    // 關分頁是最後一次寫入機會。
    await edit(listening, 'Closing')
    await edit(muted, 'Closing')
    await closePage(listening)
    await closePage(muted)
    assert.deepEqual(await stored(fourth), off)
    return { ok: true, note: 'restore, hung render → manual mode, limit at 1,000,000 / +1, autosave off honoured by 2 other tabs' }
  },
}

// ── 13 大文件語言層 ────────────────────────────────────────────────────

/** 兩份內容等長，只差一行：引號字串之後的 `stray` 從第 16 欄開始。 */
const MARK_VALID = 'x-mark: "good" #tray'
const MARK_BROKEN = 'x-mark: "good" stray'
/** `titledSpec` 7 行＋90,000 字元註解 900 行，所以標記行是第 908 行。 */
const MARK_AT = { line: 908, col: 16 }

/**
 * 200,001 字元：前 180,000（以換行結尾）＋9,999 字元的長註解行＋換行＋10,001 字元的長註解行。
 * 刪掉最後一行剩 190,000；再刪換行與前一長行剩 180,000。
 */
function largeDocument(mark) {
  const start = `${titledSpec('Large')}${commentLines(90_000)}${mark}\n`
  return `${start}${commentLines(180_000 - start.length)}#${'q'.repeat(9_998)}\n#${'r'.repeat(10_000)}`
}

export const languageLayerCase = {
  id: 'language-layer',
  label: 'highlighting stops above 200,000 units (announced once), lint positions stay right, and it returns only at 180,000',
  async run({ openPage }) {
    const page = await openPage()
    /** 語言層是否開啟：開啟時可見範圍的語法標記帶 `tok-*` class。 */
    const highlighted = () => page.evaluate(() => document.querySelectorAll('.cm-content [class*="tok-"]').length > 0)
    const renderAfter = async (act) => {
      const from = await page.bridgeCursor()
      await act()
      await page.waitForRendered({ from })
    }
    /**
     * 語言層關閉的完整證據。呼叫前都已等到該次內容渲染完成，比恢復高亮所需的時間晚得多；同一個
     * 判定在 180,000 時會轉為開啟。
     */
    const assertOff = async (length) => {
      assert.equal(await page.editorLength(), length)
      assert.equal(await highlighted(), false, `${length} units: no highlighting`)
      assert.equal((await statusLines(page)).length, 1, `${length} units: the notice stays in the status bar`)
    }

    const announcements = await watchAnnouncements(page)
    await uploadAndRender(page, { name: 'large.yaml', content: titledSpec('Small') })
    await waitFor(highlighted, { what: 'a small document to be highlighted' })
    assert.deepEqual(await statusLines(page), [])

    // 恰好 200,000 仍開啟；多一個字元就關閉。
    const large = largeDocument(MARK_VALID)
    assert.equal(large.length, 200_001)
    await uploadAndRender(page, { name: 'large.yaml', content: large.slice(0, -1) })
    assert.equal(await page.editorLength(), 200_000)
    await waitFor(highlighted, { what: 'a document of exactly 200,000 units to be highlighted' })
    assert.deepEqual(await announcements(), [])
    await uploadAndRender(page, { name: 'large.yaml', content: large })
    await assertOff(200_001)
    const [off, ...rest] = await announcements()
    assert.deepEqual(rest, [], 'announced once')
    assert.equal(off.id, 'live-status')
    assert.deepEqual(await statusLines(page), [off.text])

    // 語言層關閉時 lint 照常：清單的行欄，以及編輯器內標記實際所在的行欄。
    await page.uploadFile({ name: 'large.yaml', content: largeDocument(MARK_BROKEN) })
    const ui = await waitFor(
      async () => {
        const now = await readUi(page)
        return now.errorCount > 0 ? now : null
      },
      { what: 'the error list' },
    )
    assert.equal(ui.items.length, 1)
    assert.deepEqual(ui.items[0].text.match(/\d+/g).slice(0, 2).map(Number), [MARK_AT.line, MARK_AT.col])
    await page.click('.oae-errors__jump')
    const marker = await waitFor(
      () =>
        page.evaluate(() => {
          const marks = document.querySelectorAll('.cm-content .cm-lintRange-error')
          if (marks.length !== 1) return null
          const line = marks[0].closest('.cm-line')
          const before = document.createRange()
          before.setStart(line, 0)
          before.setEndBefore(marks[0])
          // 行號與 lint 圖示在各自的 gutter，以垂直位置對應到同一行。
          const { top, bottom } = line.getBoundingClientRect()
          const middle = (top + bottom) / 2
          const beside = (gutter) =>
            [...document.querySelectorAll(`${gutter} .cm-gutterElement`)].find((e) => {
              const r = e.getBoundingClientRect()
              return getComputedStyle(e).visibility !== 'hidden' && r.top <= middle && r.bottom > middle
            })
          return {
            line: Number(beside('.cm-lineNumbers')?.textContent),
            col: before.toString().length + 1,
            marked: marks[0].textContent,
            text: line.textContent,
            icon: beside('.cm-gutter-lint')?.querySelector('.cm-lint-marker-error') != null,
          }
        }),
      { what: 'the lint marker in the visible part of the editor' },
    )
    assert.deepEqual(marker, { ...MARK_AT, marked: 'stray', text: MARK_BROKEN, icon: true })
    await assertOff(200_001)
    await uploadAndRender(page, { name: 'large.yaml', content: large })
    await assertOff(200_001)
    // 出錯與恢復各播一次；上傳三次大文件，關閉語法高亮仍只播過最初那一次。
    const settled = await announcements()
    assert.equal(settled.length, 3, JSON.stringify(settled))
    assert.equal(settled.filter((a) => a.text === off.text).length, 1)

    // 真實按鍵刪減。遲滯：190,000 與 180,001 仍關閉，180,000 才恢復。
    await page.click('.cm-content')
    const press = async (...keys) => {
      for (const key of keys) await page.press(key)
    }
    await renderAfter(() => press('Control+End', 'Shift+Home', 'Delete'))
    await assertOff(190_000)
    await renderAfter(() => press('Backspace', 'Shift+Home', 'Shift+ArrowRight', 'Delete'))
    await assertOff(180_001)
    await renderAfter(() => press('Backspace'))
    assert.equal(await page.editorLength(), 180_000)
    await waitFor(highlighted, { what: 'highlighting to return at 180,000 units' })
    assert.deepEqual(await statusLines(page), [])
    assert.deepEqual(await announcements(), settled, 'nothing is announced while deleting or when highlighting returns')
    return { ok: true, note: `on at 200,000, off at 200,001 / 190,000 / 180,001, on at 180,000; marker at ${MARK_AT.line}:${MARK_AT.col}` }
  },
}

// ── 14 長度封頂 ────────────────────────────────────────────────────────

const LENGTH_CAP = 4_000_000

export const lengthCapCase = {
  id: 'length-cap',
  label: 'content may reach exactly 4,000,000 units; a paste or key press beyond that is refused, announced once and changes nothing',
  timeoutMs: 180_000,
  async run({ openPage }) {
    const page = await openPage()
    const base = titledSpec('Cap')
    await page.renderSpec(base)
    await page.press('Control+End')
    const announcements = await watchAnnouncements(page)
    let seen = 0
    /** 上次呼叫之後的播報。寫入與編輯器的變更在同一個 task 內，所以動作完成後即可讀。 */
    const newAnnouncements = async () => {
      const list = (await announcements()).slice(seen)
      seen += list.length
      return list
    }

    // 超過一個字元：整次貼上都不套用。
    const fits = commentLines(LENGTH_CAP - base.length)
    await page.pasteInEditor(`${fits}#`)
    const refused = await newAnnouncements()
    assert.equal(refused.length, 1, JSON.stringify(refused))
    assert.equal(refused[0].id, 'live-status')
    assert.deepEqual(await statusLines(page), [refused[0].text])
    await assertEditorText(page, base, 'after the refused paste')

    // 恰好到上限：同一個位置、少一個字元就放行。
    const from = await page.bridgeCursor()
    await page.pasteInEditor(fits)
    assert.equal(await page.editorLength(), LENGTH_CAP)
    await assertEditorText(page, base + fits, 'after the accepted paste')
    await page.waitForRendered({ from })
    assert.equal(await previewTitle(page), 'Cap')
    // 這次的播報是語言層關閉，不是拒絕。
    const accepted = await newAnnouncements()
    assert.equal(accepted.length, 1, JSON.stringify(accepted))
    assert.notEqual(accepted[0].text, refused[0].text)

    // 已在上限：再貼一個字元或打字都被拒；連續被拒只播一次。
    await page.pasteInEditor('#')
    await page.press('x')
    await page.press('y')
    assert.deepEqual(await newAnnouncements(), refused)
    await assertEditorText(page, base + fits, 'at the cap')

    // 編輯器沒有因此卡住：刪一個字元後，又能補上一個。
    await page.press('Backspace')
    assert.equal(await page.editorLength(), LENGTH_CAP - 1)
    await page.press('#')
    await assertEditorText(page, `${base}${fits.slice(0, -1)}#`, 'after replacing the last character')
    return { ok: true, note: '4,000,001 refused with 1 announcement, 4,000,000 accepted and rendered, then paste and typing refused' }
  },
}
