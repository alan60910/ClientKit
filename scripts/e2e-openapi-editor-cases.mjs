/**
 * openapi-editor e2e 的案例本體（由 `e2e-openapi-editor.mjs` 的 `CASES` 逐一列出，本身
 * 不可單獨執行）。案例格式見該檔檔頭，頁面操作與網路證據見 `e2e-openapi-editor-net.mjs`。
 * 其餘案例在 `-cases-preview.mjs` 與 `-cases-editor.mjs`，共用本檔匯出的 helper 與下列慣例。
 *
 * 撰寫慣例：
 * - 失敗一律以 assert 擲錯；通過回傳 `{ ok: true, note }`。
 * - 介面狀態以 id／屬性判定，不比對會隨文案改動的文字；Swagger UI 的 DOM 以其 class 名查詢。
 * - 每個「沒有發生」的斷言都要另有證據證明動作真的發生過：違規事件、`open-link` 訊息、
 *   同案的陽性對照，或 `assertNoEgress` 的探測請求。
 * - fixture 的期望值一律手算寫死，不由產生器或產品程式推得。
 */

import assert from 'node:assert/strict'
import { waitFor } from './e2e-openapi-editor-net.mjs'

// ── 共用 helper ────────────────────────────────────────────────────────

/** 與產品的開窗節流間隔相同（`link-opener.ts`），另加餘裕。 */
const OPEN_THROTTLE_MS = 1000
const OPEN_THROTTLE_MARGIN_MS = 150

const BARRIER_HOST = /^barrier-\d+\.test$/
let barrierCount = 0

/**
 * 由主頁送一個探測請求並等它到達 sink：證明 sink 此刻仍收得到請求，也讓更早送出的請求有機會
 * 先到，不必固定等待。
 */
async function sinkBarrier({ page, sink }) {
  const host = `barrier-${++barrierCount}.test`
  await page.evaluate((url) => void fetch(url, { mode: 'no-cors' }).catch(() => {}), `http://${host}/`)
  await waitFor(() => sink.hitsFor(host).length > 0, { what: `the sink to record ${host}` })
}

/**
 * 斷言沒有任何對外請求，兩份證據並用：
 * - sink 在 `from`（`sink.mark()`）之後沒有可疑命中。
 * - 本頁開啟以來，主頁與預覽的 CDP 請求都沒有離開網站來源。請求在這裡有明確的發起者，所以
 *   連往瀏覽器背景主機的請求也算（sink 會把那些主機當成雜訊）；只扣除被瀏覽器擋下的、探測請求，
 *   以及注入主頁的 AdGuard 請求。
 */
export async function assertNoEgress({ page, sink, from }) {
  await sinkBarrier({ page, sink })
  const atSink = sink
    .suspicious({ from })
    .filter((h) => !BARRIER_HOST.test(h.host ?? ''))
    .map((h) => `sink: ${h.kind} ${h.host ?? '(no host)'}${h.path ?? ''}`)
  const fromPage = page
    .cdpRequests({ includeNoise: true })
    .filter((r) => {
      const { protocol, origin, hostname } = new URL(r.url)
      if (!/^(https?|wss?):$/.test(protocol) || origin === page.browser.site.origin || r.blockedReason !== null) return false
      return !(r.frame === 'main' && (r.noise || BARRIER_HOST.test(hostname)))
    })
    .map((r) => `${r.frame} frame: ${r.url}`)
  const found = [...atSink, ...fromPage]
  assert.ok(
    found.length === 0,
    `unexpected outbound request(s): ${found.join(' | ')} (a host seen only at the sink may be new browser background traffic: see BROWSER_NOISE_HOSTS)`,
  )
}

/** 關閉分頁並等它真的消失（之後不會再寫 localStorage）。 */
export async function closePage(page) {
  await page.close()
  await waitFor(
    async () => {
      const { targetInfos } = await page.browser.cdp.send('Target.getTargets')
      return !targetInfos.some((t) => t.targetId === page.targetId)
    },
    { what: 'the tab to close' },
  )
}

/** 清掉前一頁留下的草稿後，以指定 harness 開啟工具頁。 */
export async function openCleanPage({ browser, site }, harness = {}) {
  const page = await browser.newPage({ harness })
  await page.goto(site.blankUrl)
  await page.evaluate(() => localStorage.clear())
  await page.open()
  return page
}

/** 上傳檔案並等預覽渲染完成，回傳 `rendered` 訊息。 */
export async function uploadAndRender(page, file) {
  const from = await page.bridgeCursor()
  await page.uploadFile(file)
  return page.waitForRendered({ from })
}

/** 主頁上可見的介面狀態（錯誤清單、徽章、下載按鈕、狀態列）。 */
export function readUi(page) {
  return page.evaluate(() => {
    const el = (id) => document.getElementById(id)
    const button = (id) => {
      const reason = document.getElementById(el(id).getAttribute('aria-describedby') ?? '')
      return { disabled: el(id).disabled, reason: reason !== null && !reason.hidden ? reason.textContent : '' }
    }
    return {
      errorCount: Number(el('error-count').textContent),
      items: [...document.querySelectorAll('#error-list > li')].map((li) => ({
        warning: li.classList.contains('oae-errors__item--warning'),
        text: li.textContent,
      })),
      // 徽章節點與手動預覽提示共用，所以手動模式不算過期。
      stale: !el('preview-badge').hidden && el('preview-manual-button').hidden,
      yaml: button('download-yaml'),
      json: button('download-json'),
      status: el('status-bar').textContent,
    }
  })
}

/** 預覽中 Swagger UI 的標題文字（不含版本標籤）。 */
export const previewTitle = (page) =>
  page.evaluateInPreview(() => document.querySelector('.swagger-ui .info .title')?.firstChild?.textContent ?? null)

const countOpblocks = (page) => page.evaluateInPreview(() => document.querySelectorAll('.swagger-ui .opblock').length)

export const ofDir = (log, dir) => log.filter((e) => e.dir === dir)
export const ofType = (log, dir, type) => log.filter((e) => e.dir === dir && e.msg?.type === type)

/**
 * 在頁面自己的腳本之前執行 `source`（函式，參數以 JSON 傳入）；須在 `page.open()` 之前呼叫。
 * 晚於 harness 註冊，所以包在 harness 的改寫之外。預覽 iframe 是獨立行程時不會在其中執行；
 * 同行程時會，因此腳本須自行以 `window.top` 排除。
 */
export async function addEarlyScript(page, source, ...args) {
  await page.browser.cdp.send(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: `(${source})(${args.map((a) => JSON.stringify(a)).join(', ')})` },
    page.sessionId,
  )
}

/**
 * 開始記錄播報，回傳讀取函式：`{ id, text }[]`，每次寫入 `#live-status`／`#alert` 一筆（清空不
 * 算）。逐筆 mutation 記錄而不是輪詢目前文字，同一句連播兩次也數得到。
 */
export async function watchAnnouncements(page) {
  await page.evaluate(() => {
    const list = (window.__e2eAnnounced = [])
    for (const id of ['live-status', 'alert']) {
      new MutationObserver((records) => {
        for (const { addedNodes } of records) {
          const text = [...addedNodes].map((n) => n.textContent).join('').trim()
          if (text !== '') list.push({ id, text })
        }
      }).observe(document.getElementById(id), { childList: true })
    }
  })
  return () => page.evaluate(() => window.__e2eAnnounced)
}

/** 狀態列目前的各行（每行一則常駐狀態或一次性訊息）。 */
export const statusLines = (page) =>
  page.evaluate(() => document.getElementById('status-bar').textContent.split('\n').filter((line) => line !== ''))

// ── 1 渲染 ─────────────────────────────────────────────────────────────

/**
 * 依 tag 計：books 3（GET／POST /books、GET /books/{id}）＋admin 2（POST /books、
 * DELETE /books/{id}）＋default 1（GET /health，沒有 tag）＝ 6。POST /books 屬於兩個 tag，
 * 所以不等於 method 總數 5；path-item 的 `parameters` 與 `x-` 鍵也不是 operation。
 */
const SMALL_OPERATION_COUNT = 6
const SMALL_SPEC = `openapi: 3.0.3
info:
  title: Small
  version: "1"
tags:
  - name: books
  - name: admin
paths:
  /books:
    parameters:
      - { name: lang, in: query, schema: { type: string } }
    x-owner: { get: { summary: not an operation } }
    get:
      tags: [books]
      summary: list books
      x-audit: true
      responses: { '200': { description: ok } }
    post:
      tags: [books, admin]
      summary: add a book
      responses: { '201': { description: created } }
  /books/{id}:
    parameters:
      - { name: id, in: path, required: true, schema: { type: string } }
    get:
      tags: [books]
      summary: read a book
      responses: { '200': { description: ok } }
    delete:
      tags: [admin]
      summary: remove a book
      responses: { '204': { description: gone } }
  /health:
    get:
      summary: health
      responses: { '200': { description: ok } }
`

/**
 * 170 個 path 各一個 GET：前 85 個屬 alpha、後 85 個屬 omega；編號個位為 5 的 17 個另屬 mid。
 * 依 tag 計＝ 170 ＋ 17 ＝ 187，超過虛擬化門檻（150 列）。
 */
const LARGE_OPERATION_COUNT = 187
const LARGE_FIRST = 'operation 000'
const LARGE_LAST = 'operation 169'
function largeSpec() {
  const lines = ['openapi: 3.0.3', 'info: { title: Large, version: "1" }', 'tags: [{ name: alpha }, { name: mid }, { name: omega }]', 'paths:']
  for (let i = 0; i < 170; i++) {
    const id = String(i).padStart(3, '0')
    const tags = [i < 85 ? 'alpha' : 'omega', ...(i % 10 === 5 ? ['mid'] : [])]
    lines.push(
      `  /items${id}:`,
      '    parameters: [{ name: q, in: query, schema: { type: string } }]',
      '    x-index: { get: ignored }',
      '    get:',
      `      tags: [${tags.join(', ')}]`,
      `      summary: operation ${id}`,
      "      responses: { '200': { description: ok } }",
    )
  }
  return `${lines.join('\n')}\n`
}

export const renderCase = {
  id: 'render',
  label: 'operationCount is counted per tag; small spec fully in the DOM, large spec virtualised but reachable at both ends',
  async run({ openPage }) {
    const page = await openPage()

    const small = await uploadAndRender(page, { name: 'small.yaml', content: SMALL_SPEC })
    assert.equal(await previewTitle(page), 'Small')
    assert.equal(small.operationCount, SMALL_OPERATION_COUNT)
    assert.equal(small.hasErrors, false)
    assert.equal(await countOpblocks(page), SMALL_OPERATION_COUNT, 'small spec: .opblock count')
    const perTag = await page.evaluateInPreview(() =>
      Object.fromEntries(
        [...document.querySelectorAll('.opblock-tag-section')].map((s) => [
          s.querySelector('.opblock-tag').dataset.tag,
          s.querySelectorAll('.opblock').length,
        ]),
      ),
    )
    assert.deepEqual(perTag, { books: 3, admin: 2, default: 1 })

    const large = await uploadAndRender(page, { name: 'large.yaml', content: largeSpec() })
    assert.equal(await previewTitle(page), 'Large')
    assert.equal(large.operationCount, LARGE_OPERATION_COUNT)
    assert.equal(large.hasErrors, false)
    const summary = (text) => ({ selector: '.opblock-summary-description', text })
    // hover 會等元素收到指標，所以同時證明它在可見範圍內且沒有被蓋住。
    await page.hover(summary(LARGE_FIRST), { frame: 'preview' })
    const inDom = await countOpblocks(page)
    assert.ok(inDom > 0 && inDom < LARGE_OPERATION_COUNT, `large spec should be virtualised, ${inDom} .opblock in the DOM`)
    const hasLast = () =>
      page.evaluateInPreview(
        (text) => [...document.querySelectorAll('.opblock-summary-description')].some((e) => e.textContent === text),
        LARGE_LAST,
      )
    assert.equal(await hasLast(), false, 'the last operation must not be in the DOM before scrolling')
    await waitFor(
      async () => {
        await page.evaluateInPreview(() => window.scrollTo(0, document.documentElement.scrollHeight))
        return hasLast()
      },
      { what: 'the last operation to be rendered after scrolling' },
    )
    await page.hover(summary(LARGE_LAST), { frame: 'preview' })
    return { ok: true, note: `small ${small.operationCount}, large ${large.operationCount} with ${inDom} .opblock in the DOM` }
  },
}

// ── 2 錯誤恢復 ─────────────────────────────────────────────────────────

const recoverySpec = ({ title, summary, extraPath = '' }) => `openapi: 3.0.3
info:
  title: ${title}
  version: "1"
paths:
  /a:
    get:
      summary: ${summary}
      responses: { '200': { description: ok } }
${extraPath}`

/** 第 8 行 `      summary: "broken" stray`：引號字串之後多出的 `stray` 從第 25 欄開始。 */
const BROKEN_SPEC = recoverySpec({ title: 'Broken', summary: '"broken" stray' })
const BROKEN_AT = [8, 25]

export const errorRecoveryCase = {
  id: 'error-recovery',
  label: 'syntax error lists line/column and marks the untouched old preview stale; fixing it recovers in place',
  async run({ openPage }) {
    const page = await openPage()
    await page.renderSpec(recoverySpec({ title: 'Before', summary: 'old operation' }))
    await waitFor(async () => !(await readUi(page)).stale, { what: 'the initial preview to be current' })
    assert.equal((await readUi(page)).errorCount, 0)
    await page.evaluateInPreview(() => {
      window.__e2eOldNode = document.querySelector('.opblock-summary-description')
    })

    const from = await page.bridgeCursor()
    await page.setEditorText(BROKEN_SPEC)
    const broken = await waitFor(
      async () => {
        const ui = await readUi(page)
        return ui.errorCount > 0 && ui.stale ? ui : null
      },
      { what: 'the error list and the stale badge' },
    )
    assert.equal(broken.errorCount, 1)
    assert.equal(broken.items.length, 1)
    assert.deepEqual(broken.items[0].text.match(/\d+/g).slice(0, 2).map(Number), BROKEN_AT, `line/column in "${broken.items[0].text}"`)
    assert.equal(broken.items[0].warning, false)
    assert.deepEqual(ofType(await page.bridgeLog({ from }), 'out', 'render'), [], 'a broken spec must not be sent to the preview')
    const old = await page.evaluateInPreview(() => ({
      connected: window.__e2eOldNode.isConnected,
      text: window.__e2eOldNode.textContent,
      opblocks: document.querySelectorAll('.opblock').length,
    }))
    assert.deepEqual(old, { connected: true, text: 'old operation', opblocks: 1 }, 'the preview must keep the old DOM')
    assert.equal(await previewTitle(page), 'Before')

    const fixed = await page.renderSpec(
      recoverySpec({
        title: 'After',
        summary: 'new operation',
        extraPath: "  /b:\n    get:\n      summary: second\n      responses: { '200': { description: ok } }\n",
      }),
    )
    assert.equal(fixed.operationCount, 2)
    assert.equal(await previewTitle(page), 'After')
    const recovered = await waitFor(
      async () => {
        const ui = await readUi(page)
        return ui.stale ? null : ui
      },
      { what: 'the stale badge to disappear after recovery' },
    )
    assert.equal(recovered.errorCount, 0)
    assert.deepEqual(recovered.items, [])
    assert.equal(ofDir(await page.bridgeLog(), 'iframe-load').length, 1, 'recovery must not rebuild the iframe')
    return { ok: true, note: `error at ${BROKEN_AT.join(':')}, no render sent while broken` }
  },
}

// ── 3 下載矩陣 ─────────────────────────────────────────────────────────

const BIG_INTEGER = '9223372036854775807'

/** 兩份來源都含：大整數、整數樣的鍵（順序不得被重排）、YAML 1.1 會誤讀成布林的字串。 */
const YAML_SOURCE = `# kept only in the original download
openapi: 3.0.3
info: { title: Golden, version: '1.0' }
paths:
  /items/{id}:
    get:
      summary: 'on'
      parameters:
        - name: id
          in: path
          required: true
          schema: { type: integer, format: int64, maximum: ${BIG_INTEGER} }
      responses:
        default: { description: fallback }
        404: { description: missing }
        '200': { description: "line one\\nline two" }
`
const YAML_TO_JSON_GOLDEN = `{
  "openapi": "3.0.3",
  "info": {
    "title": "Golden",
    "version": "1.0"
  },
  "paths": {
    "/items/{id}": {
      "get": {
        "summary": "on",
        "parameters": [
          {
            "name": "id",
            "in": "path",
            "required": true,
            "schema": {
              "type": "integer",
              "format": "int64",
              "maximum": 9223372036854775807
            }
          }
        ],
        "responses": {
          "default": {
            "description": "fallback"
          },
          "404": {
            "description": "missing"
          },
          "200": {
            "description": "line one\\nline two"
          }
        }
      }
    }
  }
}
`
/** 排版刻意不規則且沒有結尾換行：原格式下載必須逐字相同。 */
const JSON_SOURCE = `{"openapi": "3.0.3",
  "info": {"title": "Golden", "version": "1.0"},
  "paths": {"/items/{id}": {"get": {
    "summary": "on",
    "parameters": [{"name": "id", "in": "path", "required": true,
      "schema": {"type": "integer", "format": "int64", "maximum": ${BIG_INTEGER}}}],
    "responses": {"default": {"description": "fallback"}, "404": {"description": "missing"},
      "200": {"description": "line one\\nline two"}}}}}}`
const JSON_TO_YAML_GOLDEN = `openapi: "3.0.3"
info:
  title: Golden
  version: "1.0"
paths:
  /items/{id}:
    get:
      summary: "on"
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: integer
            format: int64
            maximum: 9223372036854775807
      responses:
        default:
          description: fallback
        "404":
          description: missing
        "200":
          description: |-
            line one
            line two
`
/** JSON 這份必須連 YAML 也解析不了，否則會被判為 YAML 來源（例如 `{"info": }` 是合法的 YAML）。 */
const BROKEN_YAML_SOURCE = 'openapi: 3.0.3\ninfo: [\n'
const BROKEN_JSON_SOURCE = '{"openapi": "3.0.3", "info": {'

export const downloadMatrixCase = {
  id: 'download-matrix',
  label: 'four downloadable cells match the goldens, two impossible conversions are disabled, big integers are flagged',
  async run({ browser, openPage }) {
    const page = await openPage()
    const download = async (format) => {
      const button = `#download-${format}`
      // 前一次下載進行中時兩鈕都會暫時停用。
      await waitFor(() => page.evaluate((s) => !document.querySelector(s).disabled, button), { what: `${button} to be enabled` })
      const { filename, text } = await browser.captureDownload(() => page.click(button))
      return { filename, text }
    }
    const assertBigIntegerWarning = async (line) => {
      const { errorCount, items } = await readUi(page)
      assert.equal(errorCount, 0)
      assert.equal(items.length, 1)
      assert.equal(items[0].warning, true)
      assert.equal(Number(items[0].text.match(/\d+/)[0]), line, `warning line in "${items[0].text}"`)
      assert.ok(items[0].text.includes(BIG_INTEGER), `warning should name ${BIG_INTEGER}: "${items[0].text}"`)
    }

    // YAML 來源（BOM＋CRLF 上傳；下載一律 LF、無 BOM，`.yml` 副檔名保留）。
    const bom = String.fromCharCode(0xfeff)
    await uploadAndRender(page, { name: 'golden.yml', content: bom + YAML_SOURCE.replaceAll('\n', '\r\n') })
    await assertBigIntegerWarning(12)
    assert.deepEqual(await download('yaml'), { filename: 'golden.yml', text: YAML_SOURCE })
    const yamlStatus = (await readUi(page)).status
    assert.deepEqual(await download('json'), { filename: 'golden.json', text: YAML_TO_JSON_GOLDEN })
    await waitFor(async () => (await readUi(page)).status !== yamlStatus, { what: 'the conversion notice in the status bar' })

    // JSON 來源。沒有正規化告知，所以狀態列在轉換前是空的：轉換後出現的就是大整數告知。
    await uploadAndRender(page, { name: 'golden.json', content: JSON_SOURCE })
    await assertBigIntegerWarning(6)
    assert.deepEqual(await download('json'), { filename: 'golden.json', text: JSON_SOURCE })
    assert.equal((await readUi(page)).status, '')
    assert.deepEqual(await download('yaml'), { filename: 'golden.yaml', text: JSON_TO_YAML_GOLDEN })
    await waitFor(async () => (await readUi(page)).status !== '', { what: 'the big-integer notice in the status bar' })

    // 無法轉換的兩格：停用並說明原因；同格式仍可存下半成品。
    for (const [same, other, source] of [
      ['yaml', 'json', BROKEN_YAML_SOURCE],
      ['json', 'yaml', BROKEN_JSON_SOURCE],
    ]) {
      await page.uploadFile({ name: `broken.${same}`, content: source })
      const ui = await waitFor(
        async () => {
          const now = await readUi(page)
          return now.errorCount > 0 && !now[same].disabled && now[other].disabled ? now : null
        },
        { what: `broken ${same}: ${same} enabled, ${other} disabled` },
      )
      assert.notEqual(ui[other].reason, '', `broken ${same}: the disabled button needs a visible reason`)
      assert.equal(ui[same].reason, '')
      assert.deepEqual(await download(same), { filename: `broken.${same}`, text: source })
      const after = await waitFor(
        async () => {
          const now = await readUi(page)
          return now[same].disabled ? null : now
        },
        { what: 'the download to finish' },
      )
      assert.equal(after[other].disabled, true, `broken ${same}: ${other} stays disabled after a download`)
    }
    return { ok: true, note: 'yaml→yaml, yaml→json, json→json, json→yaml match; broken yaml→json and json→yaml disabled' }
  },
}

// ── 4 逐向量零外連 ─────────────────────────────────────────────────────

const MARKDOWN_IMAGE = 'http://markdown-image.test/pixel.png'
const RAW_IMAGE = 'http://raw-image.test/pixel.png'
const REMOTE_REF = 'http://remote-ref.test/item.yaml'

/**
 * 圖片放在 `info.description`（不會被收合）；遠端 `$ref` 放在 `paths` 下的 path-item，首次渲染
 * 就會解析（放在 `x-` 鍵下則任何時候都不會被抓取，測不到東西）。
 */
const VECTOR_SPEC = `openapi: 3.0.3
info:
  title: Vectors
  version: "1"
  description: '![m](${MARKDOWN_IMAGE}) <img src="${RAW_IMAGE}">'
paths:
  /local:
    get:
      summary: local
      responses: { '200': { description: ok } }
  /remote:
    $ref: ${REMOTE_REF}
`

export const zeroEgressCase = {
  id: 'zero-egress',
  label: 'remote $ref, Markdown image and raw <img> never leave the browser; each reaches the sink once its layer is removed',
  // 子路徑部署：白名單以 `<base>vendor/swagger-ui/` 斷言，同時驗證 vendor 網址的推導。
  base: '/ClientKit/',
  async run({ browser, site, sink }) {
    const vectorHits = (from) => ({
      markdownImage: sink.hitsFor('markdown-image.test', { from }).length > 0,
      rawImage: sink.hitsFor('raw-image.test', { from }).length > 0,
      remoteRef: sink.hitsFor('remote-ref.test', { from }).length > 0,
    })
    const renderVectors = async (harness) => {
      const from = sink.mark()
      const page = await openCleanPage({ browser, site }, harness)
      const rendered = await page.renderSpec(VECTOR_SPEC)
      assert.equal(await previewTitle(page), 'Vectors')
      return { from, page, rendered }
    }

    // 主案：三個向量都有觸發的證據（`blocked`、各一筆違規），而 sink 什麼都沒收到。
    const main = await renderVectors({})
    assert.equal(main.rendered.blocked, 1, 'requestInterceptor should block exactly the remote $ref')
    const imageViolations = await waitFor(
      async () => {
        const list = (await main.page.previewViolations()).filter((v) => v.directive === 'img-src')
        return list.length >= 2 ? list : null
      },
      { what: 'one img-src violation per image' },
    )
    assert.deepEqual(imageViolations.map((v) => v.blockedURI).sort(), [MARKDOWN_IMAGE, RAW_IMAGE])
    // `connect-src` 是遠端 `$ref` 的後備層：即使有請求不經 interceptor，也送不出去。
    await main.page.evaluateInPreview(() => fetch('http://direct-fetch.test/').catch(() => {}))
    await waitFor(() => main.page.cspIssues.some((i) => i.directive === 'connect-src' && i.session === 'preview'), {
      what: 'the connect-src block of a direct fetch',
    })
    await assertNoEgress({ page: main.page, sink, from: main.from })
    const loaded = (await main.page.previewUrls()).filter((u) => !u.blocked && !u.url.startsWith('data:')).map((u) => u.url)
    assert.deepEqual(loaded.sort(), [`${site.vendorUrl}swagger-ui-bundle.js`, `${site.vendorUrl}swagger-ui.css`])
    assert.ok(site.vendorRequests().every((r) => r.status === 200 && r.path.startsWith('/ClientKit/vendor/swagger-ui/')))
    await closePage(main.page)

    // 陽性對照一：只拿掉 CSP → 兩種圖片都送出，遠端 `$ref` 仍由 interceptor 擋下。
    const noCsp = await renderVectors({ noCsp: true })
    await waitFor(() => vectorHits(noCsp.from).markdownImage && vectorHits(noCsp.from).rawImage, {
      what: 'both images to reach the sink without the CSP',
    })
    assert.equal(noCsp.rendered.blocked, 1)
    await sinkBarrier({ page: noCsp.page, sink })
    assert.deepEqual(vectorHits(noCsp.from), { markdownImage: true, rawImage: true, remoteRef: false })
    await closePage(noCsp.page)

    // 陽性對照二：interceptor 與 CSP 都拿掉 → 遠端 `$ref` 送出，回應內容出現在預覽。
    const open = await renderVectors({ noCsp: true, noInterceptor: true })
    await waitFor(() => vectorHits(open.from).remoteRef, { what: 'the remote $ref to reach the sink' })
    assert.equal(open.rendered.blocked, 0)
    await waitFor(() => open.page.evaluateInPreview(() => document.body.textContent.includes('SINK_REMOTE_REF_RESOLVED')), {
      what: 'the fetched path-item to be rendered',
    })
    return { ok: true, note: 'main run: 0 sink hits, 1 blocked $ref, 2 img-src violations; controls hit all three hosts' }
  },
}

// ── 5 隔離＋變異測試 ───────────────────────────────────────────────────

const SENTINEL_KEY = 'e2e-isolation-sentinel'
const SENTINEL_VALUE = 'readable-by-the-main-page'
/** bootstrap 自檢失敗時寫進文件的固定文字（`preview-bootstrap.js` 的 `STOP_TEXT`）。 */
const SELF_CHECK_TEXT = '預覽已停用：非預期的執行環境'

/** 在任一 frame 內執行：各項儲存與父頁存取的值，或擲出的錯誤名稱。 */
function probeIsolation(key) {
  const attempt = (fn) => {
    try {
      return { value: fn() }
    } catch (err) {
      return { error: err.name }
    }
  }
  return {
    origin: self.origin,
    localStorage: attempt(() => localStorage.getItem(key)),
    readCookie: attempt(() => document.cookie.includes(key)),
    writeCookie: attempt(() => {
      document.cookie = 'e2e-child=1'
      return true
    }),
    parentDocument: attempt(() => parent.document.getElementById('editor-host') !== null),
  }
}

export const isolationCase = {
  id: 'isolation',
  label: 'the rendered preview has an opaque origin and no storage; with allow-same-origin it refuses to boot',
  async run({ browser, site, sink }) {
    const openWithSentinel = async (harness) => {
      const page = await browser.newPage({ harness })
      await page.seedStorage({ [SENTINEL_KEY]: SENTINEL_VALUE })
      await page.evaluate((key) => {
        document.cookie = `${key}=1; path=/`
      }, SENTINEL_KEY)
      const rendered = await page.open()
      return { page, rendered }
    }

    const normal = await openWithSentinel({})
    assert.equal(normal.rendered.type, 'rendered')
    const readable = {
      origin: site.origin,
      localStorage: { value: SENTINEL_VALUE },
      readCookie: { value: true },
      writeCookie: { value: true },
      parentDocument: { value: true },
    }
    assert.deepEqual(await normal.page.evaluate(probeIsolation, SENTINEL_KEY), readable, 'the main page itself can read everything')
    const denied = { error: 'SecurityError' }
    assert.deepEqual(await normal.page.evaluateInPreview(probeIsolation, SENTINEL_KEY), {
      origin: 'null',
      localStorage: denied,
      readCookie: denied,
      writeCookie: denied,
      parentDocument: denied,
    })
    assert.ok(site.vendorRequests().length > 0, 'the site log must be able to see vendor requests')
    await closePage(normal.page)

    // 變異：sandbox 多了 allow-same-origin。同一份探測讀得到所有哨兵，證明變異確實生效、上面的
    // 拒絕也不是探測本身壞掉。`location.origin` 在 srcdoc 文件內一律是 "null"，無法區分兩者，
    // 所以以 `self.origin` 判定。
    const requestMark = site.requests.length
    const sinkMark = sink.mark()
    const { page } = await openWithSentinel({ allowSameOrigin: true })
    // 握手逾時（10 秒）後 iframe 會被拆除，子 frame 的證據必須先取。
    const child = await waitFor(
      () =>
        page.evaluateInPreview(() => {
          const root = document.documentElement
          const reason = root.getAttribute('data-preview-selfcheck')
          if (reason === null) return null
          const text = [...root.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.data.trim())
          return { reason, text: text.join(''), base: document.querySelector('base') !== null }
        }),
      { timeoutMs: 5000, what: 'the bootstrap self-check to stop the preview' },
    )
    assert.deepEqual(child, { reason: 'origin', text: SELF_CHECK_TEXT, base: false })
    assert.deepEqual(await page.evaluateInPreview(probeIsolation, SENTINEL_KEY), readable, 'the mutation must really be in effect')

    const errorState = await waitFor(
      () =>
        page.evaluate(() => {
          const alert = document.getElementById('alert')
          const reload = document.getElementById('preview-reload-button')
          return !alert.classList.contains('is-empty') && !reload.hidden
            ? { alert: alert.textContent.trim(), iframes: document.querySelectorAll('#preview-frame-mount > iframe').length }
            : null
        }),
      { timeoutMs: 20000, what: 'the main page to show the preview error state' },
    )
    assert.notEqual(errorState.alert, '')
    assert.equal(errorState.iframes, 0)
    const log = await page.bridgeLog()
    assert.deepEqual([...ofType(log, 'in', 'ready'), ...ofType(log, 'in', 'rendered')], [])
    assert.deepEqual(site.vendorRequests({ from: requestMark }), [], 'site log: no vendor request')
    assert.deepEqual(page.cdpRequests().filter((r) => r.url.includes('/vendor/')), [], 'CDP: no vendor request')
    await assertNoEgress({ page, sink, from: sinkMark })
    return { ok: true, note: `mutation: self-check "${child.reason}", main page error state shown, 0 vendor requests` }
  },
}

// ── 6 連結 ─────────────────────────────────────────────────────────────

const MARKDOWN_LINK = 'http://links.test/markdown'
const RAW_LINK = 'http://links.test/raw'
const SVG_LINK = 'http://links.test/svg'
const SELF_LINK = 'http://links.test/target-self'
const INJECTED_SELF_LINK = 'http://links.test/injected-target-self'
const INJECTED_SVG_LINK = 'http://links.test/injected-svg'
const FORGED_LINK = 'http://links.test/forged'
const RELATIVE_LINK = './docs/relative.html'
const FRAGMENT_LINK = '#operations-links-op15'
const SCRIPT_LINK = 'javascript:void(window.__e2eScriptRan=true)'

/** 16 個 operation 讓最後一個（片段連結的目標）在初始畫面之外。 */
function linkSpec() {
  const description = [
    `[markdown](${MARKDOWN_LINK})`,
    `<a href="${RAW_LINK}">raw</a>`,
    `<a href="${SELF_LINK}" target="_self">self</a>`,
    `<svg width="80" height="20"><a href="${SVG_LINK}"><text y="15">svg link</text></a></svg>`,
    `[relative](${RELATIVE_LINK})`,
    `[fragment](${FRAGMENT_LINK})`,
  ].join(' ')
  const lines = ['openapi: 3.0.3', 'info:', '  title: Links', '  version: "1"', `  description: '${description}'`, 'tags: [{ name: links }]', 'paths:']
  for (let i = 0; i < 16; i++) {
    lines.push(`  /p${i}:`, '    get:', '      tags: [links]', `      operationId: op${i}`, "      responses: { '200': { description: ok } }")
  }
  return `${lines.join('\n')}\n`
}

const byHref = (href) => `a[href="${href}"]`

export const linksCase = {
  id: 'links',
  label: 'real clicks and Enter open exactly one tab through the main page; every other link opens nothing and never navigates the preview',
  timeoutMs: 180_000,
  async run({ browser, site, openPage }) {
    const page = await openPage()
    await page.renderSpec(linkSpec())
    const requestMark = site.requests.length

    /**
     * 規格走不到的三種元素由 CDP 直接放進子 frame（模擬淨化被繞過），點擊仍是真實輸入：
     * - `javascript:` 連結：Markdown 寫法不會變成連結，原生 HTML 的 href 會被淨化器剝除。
     * - 另一組 `target="_self"` 與 `xlink:href` 的 SVG 連結：不經淨化器改寫，單獨驗證 bootstrap
     *   的攔截。規格本身的 `target="_self"` 與 SVG 連結也另外各點一次。
     */
    await page.evaluateInPreview(
      ({ self, svg, script, forged }) => {
        window.__e2eDocument = 'original'
        const box = document.createElement('p')
        const add = (id, href, target) => {
          const a = document.createElement('a')
          a.id = id
          a.setAttribute('href', href)
          if (target !== null) a.setAttribute('target', target)
          a.textContent = id
          box.append(a, ' ')
        }
        add('injected-self', self, '_self')
        add('injected-script', script, '_self')
        add('injected-forged', forged, null)
        const ns = 'http://www.w3.org/2000/svg'
        const image = document.createElementNS(ns, 'svg')
        image.setAttribute('width', '120')
        image.setAttribute('height', '20')
        const link = document.createElementNS(ns, 'a')
        link.id = 'injected-svg'
        link.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', svg)
        const label = document.createElementNS(ns, 'text')
        label.setAttribute('y', '15')
        label.textContent = 'injected svg'
        link.append(label)
        image.append(link)
        box.append(image)
        document.body.prepend(box)
      },
      { self: INJECTED_SELF_LINK, svg: INJECTED_SVG_LINK, script: SCRIPT_LINK, forged: FORGED_LINK },
    )

    const fallback = () =>
      page.evaluate(() => {
        const row = document.getElementById('preview-link-fallback')
        const link = document.getElementById('preview-link-fallback-link')
        return { visible: !row.hidden && link.getClientRects().length > 0, href: link.getAttribute('href') }
      })
    const focusInEditor = () => page.evaluate(() => document.activeElement?.closest('#editor-host') !== null)
    /** iframe 仍是同一份文件：全域標記還在、網址沒變、沒有第二次 load。 */
    const assertPreviewUntouched = async (label) => {
      const now = await page.evaluateInPreview(() => [window.__e2eDocument, location.href])
      assert.deepEqual(now, ['original', 'about:srcdoc'], `${label}: the preview document must stay the same`)
      assert.equal(ofDir(await page.bridgeLog(), 'iframe-load').length, 1, `${label}: no second load`)
    }

    /**
     * 先確認節流已過、焦點在編輯器（第一次點擊預覽就必須有效），再執行 `act` 並收集期間的新
     * 分頁與記錄。
     */
    const perform = async (label, act) => {
      await waitFor(
        () =>
          page.evaluate((ms) => {
            const last = window.__e2e.log.findLast((e) => e.dir === 'window-open')
            return last === undefined || Date.now() - last.t > ms
          }, OPEN_THROTTLE_MS + OPEN_THROTTLE_MARGIN_MS),
        { what: `${label}: the open throttle to expire` },
      )
      await page.click('.cm-content')
      await waitFor(focusInEditor, { what: `${label}: focus in the editor` })
      const from = await page.bridgeCursor()
      const tabs = await browser.captureNewPages(act)
      const log = await page.bridgeLog({ from })
      return {
        tabs,
        openLinks: ofType(log, 'in', 'open-link').map((e) => e.msg.url),
        opened: ofDir(log, 'window-open').map((e) => e.args),
      }
    }
    /** 新分頁確實到了 `url` 且拿不到 opener；之後關閉並回到工具頁。 */
    const assertDetachedTab = async (label, target, url) => {
      const tab = await browser.attach(target.targetId, { url })
      assert.equal(await tab.evaluate(() => location.href), url, `${label}: the new tab`)
      assert.equal(await tab.evaluate(() => window.opener === null), true, `${label}: opener must be null`)
      await closePage(tab)
      await page.bringToFront()
    }
    const expectOpens = async (label, url, act) => {
      const { tabs, openLinks, opened } = await perform(label, act)
      assert.deepEqual(openLinks, [url], `${label}: open-link messages`)
      assert.deepEqual(opened, [[url, '_blank', 'noopener,noreferrer']], `${label}: window.open calls of the main page`)
      assert.equal(tabs.length, 1, `${label}: exactly one new tab, got ${JSON.stringify(tabs.map((t) => t.url))}`)
      await assertDetachedTab(label, tabs[0], url)
      assert.deepEqual(await fallback(), { visible: true, href: url }, `${label}: fallback row`)
      await assertPreviewUntouched(label)
    }
    /** `openLinks`：預期的 `open-link` 原文，證明點擊真的到了連結、是主頁決定不開。 */
    const expectNothing = async (label, openLinks, act) => {
      const before = await fallback()
      const outcome = await perform(label, act)
      assert.deepEqual(outcome, { tabs: [], openLinks, opened: [] }, `${label}: nothing may open`)
      assert.deepEqual(await fallback(), before, `${label}: fallback row unchanged`)
      await assertPreviewUntouched(label)
    }

    // 不開的連結先做一輪：此時後備列從未出現過，必須保持隱藏。
    assert.equal((await fallback()).visible, false, 'the fallback row starts hidden')
    await expectNothing('relative link', [RELATIVE_LINK], () => page.clickInPreview(byHref(RELATIVE_LINK)))

    // 左鍵、中鍵、修飾鍵。
    await expectOpens('Markdown link, left click', MARKDOWN_LINK, () => page.clickInPreview(byHref(MARKDOWN_LINK)))
    await expectOpens('raw HTML link, left click', RAW_LINK, () => page.clickInPreview(byHref(RAW_LINK)))
    await expectOpens('middle click', MARKDOWN_LINK, () => page.clickInPreview(byHref(MARKDOWN_LINK), { button: 'middle' }))
    await expectOpens('Ctrl+click', RAW_LINK, () => page.clickInPreview(byHref(RAW_LINK), { modifiers: ['Control'] }))
    await expectOpens('Shift+click', MARKDOWN_LINK, () => page.clickInPreview(byHref(MARKDOWN_LINK), { modifiers: ['Shift'] }))

    // 鍵盤：點標題（不是連結）讓焦點進入預覽，再以 Tab 走到連結按 Enter。
    await expectOpens('keyboard Enter', RAW_LINK, async () => {
      await page.clickInPreview('.info .title')
      const focused = () => page.evaluateInPreview(() => document.activeElement?.getAttribute('href') ?? null)
      for (let i = 0; i < 10 && (await focused()) !== RAW_LINK; i++) {
        await page.evaluateInPreview(() => {
          window.__e2eFocus = document.activeElement
        })
        await page.press('Tab')
        await waitFor(() => page.evaluateInPreview(() => document.activeElement !== window.__e2eFocus), { what: 'Tab to move the focus' })
      }
      assert.equal(await focused(), RAW_LINK, 'Tab should reach the raw HTML link')
      await page.press('Enter')
    })

    // 會繞過 `<base target>` 的兩種原生連結。
    await expectOpens('target="_self" link', SELF_LINK, () => page.clickInPreview(byHref(SELF_LINK)))
    await expectOpens('SVG link', SVG_LINK, () => page.clickInPreview('.info svg a text'))
    await expectOpens('injected target="_self" link', INJECTED_SELF_LINK, () => page.clickInPreview('#injected-self'))
    await expectOpens('injected SVG xlink:href link', INJECTED_SVG_LINK, () => page.clickInPreview('#injected-svg text'))
    const targets = await page.evaluateInPreview(() => [...document.querySelectorAll('a')].map((a) => a.getAttribute('target')))
    assert.deepEqual([...new Set(targets)], ['_blank'], 'every link in the preview is rewritten to target=_blank')

    // 後備列本身是主頁的原生連結：開一個分頁，但不經 window.open，也與預覽無關。
    const native = await perform('fallback row', () => page.click('#preview-link-fallback-link'))
    assert.deepEqual([native.openLinks, native.opened, native.tabs.length], [[], [], 1], 'fallback row: one native tab')
    await assertDetachedTab('fallback row', native.tabs[0], INJECTED_SVG_LINK)

    // 不開的連結。後備列此時可見，網址必須維持不變。
    await expectNothing('javascript: link', [SCRIPT_LINK], () => page.clickInPreview('#injected-script'))
    assert.equal(await page.evaluateInPreview(() => window.__e2eScriptRan === undefined), true, 'the javascript: URL must not run')
    const isOpen = () => page.evaluateInPreview(() => document.querySelector('.opblock-tag').dataset.isOpen)
    assert.equal(await isOpen(), 'true')
    await expectNothing('tag title', [], () => page.clickInPreview('.opblock-tag a'))
    assert.equal(await isOpen(), 'false', 'the click on the tag title must have reached Swagger UI (section collapsed)')
    await page.clickInPreview('.opblock-tag a')
    await waitFor(async () => (await isOpen()) === 'true', { what: 'the tag section to expand again' })

    const fragmentTargetVisible = () =>
      page.evaluateInPreview((id) => {
        const { top, bottom } = document.getElementById(id).getBoundingClientRect()
        return bottom > 0 && top < innerHeight
      }, FRAGMENT_LINK.slice(1))
    await expectNothing('fragment link', [FRAGMENT_LINK], async () => {
      await page.hover(byHref(FRAGMENT_LINK), { frame: 'preview' })
      assert.equal(await fragmentTargetVisible(), false, 'the fragment target must start outside the visible area')
      await page.clickInPreview(byHref(FRAGMENT_LINK))
    })
    assert.equal(await fragmentTargetVisible(), true, 'the fragment link scrolls inside the preview')

    // 反例：使用者啟動來自編輯器按鍵、焦點也在編輯器，iframe 內的程式點擊不得開窗。
    const activation = () =>
      page.evaluate(() => ({
        active: navigator.userActivation.isActive,
        inEditor: document.activeElement?.closest('#editor-host') !== null,
      }))
    await expectNothing('forged click', [FORGED_LINK], async () => {
      await page.press('ArrowRight')
      assert.deepEqual(await activation(), { active: true, inEditor: true })
      await page.evaluateInPreview(() => document.getElementById('injected-forged').click())
      await waitFor(async () => ofType(await page.bridgeLog(), 'in', 'open-link').at(-1)?.msg.url === FORGED_LINK, {
        what: 'the forged open-link to reach the main page',
      })
      assert.deepEqual(await activation(), { active: true, inEditor: true }, 'activation must still be present when the request is judged')
    })
    // 同一個連結改以真實點擊就會開：擋下它的是焦點條件，不是網址或節流。
    await expectOpens('the same link, real click', FORGED_LINK, () => page.clickInPreview('#injected-forged'))

    const log = await page.bridgeLog()
    assert.equal(ofType(log, 'in', 'ready').length, 1, 'one handshake (same nonce) for the whole case')
    assert.deepEqual(ofDir(log, 'close'), [])
    assert.deepEqual(page.exceptions.filter((e) => !e.noise), [], 'no exception (SecurityError) in either frame')
    assert.deepEqual(site.requests.slice(requestMark).filter((r) => r.dest === 'iframe'), [], 'the site must not be loaded into the iframe')

    // 偵測有效性：真的導航 iframe 時，上面用的兩種證據都會出現。
    await page.navigatePreview(site.toolUrl)
    await waitFor(async () => ofDir(await page.bridgeLog(), 'iframe-load').length > 1, { what: 'a forced navigation to be detected' })
    assert.ok(site.requests.slice(requestMark).some((r) => r.dest === 'iframe'))
    return { ok: true, note: `${ofDir(log, 'window-open').length} tabs via window.open, 1 via the fallback row, 5 activations opened nothing` }
  },
}
