/**
 * openapi-editor e2e 案例：預覽 iframe 對不可信內容的防護（導航、腳本注入、沒有 Authorize、
 * 競爭的握手）。由 `e2e-openapi-editor.mjs` 的 `CASES` 列出；撰寫慣例與共用 helper 見
 * `e2e-openapi-editor-cases.mjs`。
 *
 * 需要改動預覽文件或主頁環境的陽性對照，一律以早期腳本在瀏覽器端改寫（`addEarlyScript`），
 * 並斷言改寫恰好命中一次；產品程式碼沒有對應開關。
 */

import assert from 'node:assert/strict'
import { addEarlyScript, assertNoEgress, ofDir, ofType, openCleanPage, previewTitle } from './e2e-openapi-editor-cases.mjs'
import { waitFor } from './e2e-openapi-editor-net.mjs'

// ── 共用 ───────────────────────────────────────────────────────────────

const titledSpec = (title) => `openapi: 3.0.3
info: { title: ${title}, version: "1" }
paths:
  /a:
    get:
      summary: ${title} operation
      responses: { '200': { description: ok } }
`

/** 主頁上預覽防護的可見狀態（按鈕以實際佔有版面判定）。 */
const readGuard = (page) =>
  page.evaluate(() => {
    const visible = (id) => document.getElementById(id).getClientRects().length > 0
    return {
      force: visible('preview-force-button'),
      reload: visible('preview-reload-button'),
      notice: visible('preview-notice'),
      alert: document.getElementById('alert').textContent.trim() !== '',
      iframes: document.querySelectorAll('#preview-frame-mount > iframe').length,
    }
  })
const GUARD_IDLE = { force: false, reload: false, notice: false, alert: false, iframes: 1 }
/** 已換新 iframe，但停止自動渲染、等使用者決定。 */
const GUARD_STOPPED = { force: true, reload: false, notice: true, alert: true, iframes: 1 }

const waitForGuard = (page, expected, what) =>
  waitFor(
    async () => {
      const now = await readGuard(page)
      assert.deepEqual(now, expected)
      return true
    },
    { what },
  )

/** 目前 iframe 與其 port 的編號；同時確認這個 port 之前真的通過訊息。 */
async function currentInstance(page) {
  const log = await page.bridgeLog()
  const { port } = ofType(log, 'in', 'ready').at(-1)
  assert.ok(
    log.some((e) => e.port === port && e.msg?.type === 'rendered'),
    'the current port must have delivered a rendered message',
  )
  return { from: log.length, port, iframe: ofDir(log, 'iframe-load').at(-1).iframe }
}

/** 事件序列的精簡寫法，供整段比對：多一則訊息、少關一次 port 都會不相等。 */
const outline = (log) => log.map((e) => `${e.dir}:${e.msg?.type ?? ''}#${e.iframe ?? e.port ?? ''}`)

/**
 * iframe 被導航後：同一個 iframe 第二次 load → 關 port → 新 iframe 載入並握手，且沒有重送。
 *
 * 「沒有重送」的時間點：主頁在處理 `ready` 的同一個 task 內就會送出待送的 render，所以記錄裡
 * 看得到 `ready` 時，若有重送也已經在記錄裡。
 */
async function expectRebuildWithoutResend(page, { from, port, iframe }) {
  await waitFor(async () => ofType(await page.bridgeLog({ from }), 'in', 'ready').length > 0, { what: 'the rebuilt preview to finish its handshake' })
  assert.deepEqual(
    outline(await page.bridgeLog({ from })),
    [`iframe-load:#${iframe}`, `close:#${port}`, `iframe-load:#${iframe + 1}`, `in:ready#${port + 1}`],
    'second load → port closed → new iframe → ready, and nothing else (no render resent)',
  )
  await waitForGuard(page, GUARD_STOPPED, 'automatic rendering to be reported as stopped')
  assert.equal(await page.evaluateInPreview(() => document.getElementById('swagger-ui')), null, 'the rebuilt preview must stay empty')
}

/** 每個 port 關閉之後都不得再有訊息。 */
function assertClosedPortsStaySilent(log) {
  for (const closed of ofDir(log, 'close')) {
    assert.deepEqual(log.filter((e) => e.port === closed.port && e.i > closed.i), [], `port ${closed.port} must stay silent after it is closed`)
  }
}

/** 依序把預覽文件中每項恰好一處的 `find` 換成 `replace`（頁面內執行）。 */
function installSrcdocEdits(edits) {
  if (window.top !== window) return
  window.__e2eSrcdocEdits = []
  const srcdoc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc')
  Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', {
    ...srcdoc,
    set(value) {
      let html = String(value)
      for (const { find, replace } of edits) {
        const parts = html.split(find)
        window.__e2eSrcdocEdits.push(parts.length - 1)
        html = parts.join(replace)
      }
      srcdoc.set.call(this, html)
    },
  })
}
/** bootstrap 以 hash 放行，改動它的文字必須同時拿掉 CSP（`harness.noCsp`）。 */
const assertSrcdocEdited = async (page, edits) =>
  assert.deepEqual(await page.evaluate(() => window.__e2eSrcdocEdits), edits.map(() => 1), 'every edit of the preview document must match exactly once')

// ── 7 導航防護 ─────────────────────────────────────────────────────────

/** 導航到外部網址時，該網址在重建之前會收到一次請求；防護的目標是之後不再送出任何內容。 */
const NAVIGATION_TARGET = 'http://navigation.test/landing'

export const navigationGuardCase = {
  id: 'navigation-guard',
  label: 'a navigated preview is torn down and rebuilt without resending; new content or "render anyway" renders again',
  async run({ site, openPage }) {
    const page = await openPage()
    await page.renderSpec(titledSpec('First'))
    await waitForGuard(page, GUARD_IDLE, 'the initial state')

    // 出路一：新內容恢復自動渲染。
    const first = await currentInstance(page)
    await page.navigatePreview(NAVIGATION_TARGET)
    await expectRebuildWithoutResend(page, first)
    const second = await page.renderSpec(titledSpec('Second'))
    assert.equal(await previewTitle(page), 'Second')
    await waitForGuard(page, GUARD_IDLE, 'the guard state to clear after new content')

    // 出路二：「仍要渲染」重送同一份。目標改為同站頁面：偵測的是第二次 load，與網址無關。
    const afterNewContent = await currentInstance(page)
    await page.navigatePreview(site.blankUrl)
    await expectRebuildWithoutResend(page, afterNewContent)
    const from = await page.bridgeCursor()
    await page.click('#preview-force-button')
    const forced = await page.waitForRendered({ from })
    assert.equal(forced.seq, second.seq, '"render anyway" sends the very spec that was held back')
    assert.equal(await previewTitle(page), 'Second')
    await waitForGuard(page, GUARD_IDLE, 'the guard state to clear after "render anyway"')

    // 同一份再度使預覽離開：不再自動重建，改由使用者決定。重建若發生，會與關 port 在同一個
    // task 內完成，所以按鈕出現時 iframe 數已是最終值。
    const afterForce = await currentInstance(page)
    await page.navigatePreview(NAVIGATION_TARGET)
    await waitForGuard(page, { force: true, reload: true, notice: true, alert: true, iframes: 0 }, 'the preview to stop for good')
    assert.deepEqual(outline(await page.bridgeLog({ from: afterForce.from })), [`iframe-load:#${afterForce.iframe}`, `close:#${afterForce.port}`])

    // 手動重新載入只換 iframe，仍不重送；新內容才恢復。
    const reloadFrom = await page.bridgeCursor()
    await page.click('#preview-reload-button')
    await waitFor(async () => ofType(await page.bridgeLog({ from: reloadFrom }), 'in', 'ready').length > 0, { what: 'the reloaded preview to be ready' })
    assert.deepEqual(ofDir(await page.bridgeLog({ from: reloadFrom }), 'out'), [], 'a manual reload must not resend either')
    assert.equal((await readGuard(page)).force, true)
    await page.renderSpec(titledSpec('Third'))
    assert.equal(await previewTitle(page), 'Third')
    await waitForGuard(page, GUARD_IDLE, 'the guard state to clear at the end')

    const log = await page.bridgeLog()
    assert.equal(ofDir(log, 'close').length, 3)
    assertClosedPortsStaySilent(log)
    return { ok: true, note: '3 forced navigations, 3 ports closed, 0 resent; recovered via new content, "render anyway" and reload + new content' }
  },
}

// ── 8 XSS ──────────────────────────────────────────────────────────────

const META_REFRESH_HOST = 'meta-refresh.test'
/**
 * 每段一執行就在 `__e2eRan` 留下自己的名字。SVG 用巢狀寫法：以 innerHTML 插入時，瀏覽器只對
 * 內層 `<svg>` 觸發 onload，單層寫法即使沒有任何防護也不會執行，測不到東西。
 */
const XSS = {
  img: `<img src=x onerror="window.__e2eRan.push('img')">`,
  svg: `<svg><svg onload="window.__e2eRan.push('svg')"></svg></svg>`,
  script: `<script>window.__e2eRan.push('script')</script>`,
  meta: `<meta http-equiv=refresh content="0;url=http://${META_REFRESH_HOST}/landed">`,
}
const XSS_DESCRIPTION = JSON.stringify(`payload-start ${XSS.img} ${XSS.svg} ${XSS.script} ${XSS.meta} payload-end`)
const XSS_SPEC = `openapi: 3.0.3
info:
  title: Payloads
  version: "1"
  description: ${XSS_DESCRIPTION}
paths:
  /a:
    get:
      summary: carrier
      description: ${XSS_DESCRIPTION}
      responses: { '200': { description: ok } }
`

export const xssCase = {
  id: 'xss',
  label: 'script payloads never run, neither through the spec nor when inserted past the sanitizer; without the CSP the same payloads do run',
  async run({ browser, site, sink }) {
    const ran = (page) => page.evaluateInPreview(() => window.__e2eRan)
    /** 哨兵先設好，再經規格送入四種 payload，並展開 operation 讓第二份描述也進入 DOM。 */
    const renderPayloads = async (harness) => {
      const from = sink.mark()
      const page = await openCleanPage({ browser, site }, harness)
      await page.evaluateInPreview(() => {
        window.__e2eRan = []
      })
      await page.renderSpec(XSS_SPEC)
      await page.clickInPreview('.opblock-summary-control')
      const descriptions = await waitFor(
        async () => {
          const list = await page.evaluateInPreview(() =>
            [...document.querySelectorAll('.renderedMarkdown')]
              .filter((e) => /payload-start[\s\S]*payload-end/.test(e.textContent))
              .map((e) => ({
                // 圖片與 SVG 留著：內容確實被當成 HTML 解析，不是跳脫成文字。
                img: e.querySelectorAll('img[src="x"]').length,
                svg: e.querySelectorAll('svg svg, svg').length > 0,
                handlers: [...e.querySelectorAll('*')].flatMap((n) => n.getAttributeNames()).filter((name) => name.startsWith('on')),
                active: e.querySelectorAll('script, meta').length,
              })),
          )
          return list.length === 2 ? list : null
        },
        { what: 'both descriptions to be rendered' },
      )
      // DOM 裡沒有任何可觸發的東西，所以之後也不會再執行。
      const sanitized = { img: 1, svg: true, handlers: [], active: 0 }
      assert.deepEqual(descriptions, [sanitized, sanitized])
      return { from, page }
    }
    /** 繞過淨化：直接放進子 frame。`<script>` 以 innerHTML 插入時依規範不執行，所以改用元素建立。 */
    const insert = (page, kind) =>
      page.evaluateInPreview(
        ({ kind, html }) => {
          const box = document.createElement('div')
          document.body.prepend(box)
          if (kind !== 'script') {
            box.innerHTML = html
            return
          }
          const script = document.createElement('script')
          script.textContent = html.replace(/<\/?script>/g, '')
          box.append(script)
        },
        { kind, html: XSS[kind] },
      )

    // 主案一：經規格送入。
    const { from, page } = await renderPayloads({})
    assert.deepEqual(await ran(page), [])
    const violations = (directive) => page.previewViolations().then((list) => list.filter((v) => v.directive === directive))
    await waitFor(async () => (await violations('img-src')).length === 2, { what: 'the image of each description to be blocked' })
    assert.deepEqual([await violations('script-src-attr'), await violations('script-src-elem')], [[], []], 'the sanitizer leaves nothing for the CSP to block')
    await assertNoEgress({ page, sink, from })
    assert.equal(ofDir(await page.bridgeLog(), 'iframe-load').length, 1, 'the meta refresh of the spec must not navigate the preview')

    // 主案二：淨化被繞過時由 CSP 擋下，每段各有一筆違規。
    for (const [kind, directive, count] of [
      ['img', 'script-src-attr', 1],
      ['svg', 'script-src-attr', 2],
      ['script', 'script-src-elem', 1],
    ]) {
      await insert(page, kind)
      const list = await waitFor(
        async () => {
          const now = await violations(directive)
          return now.length >= count ? now : null
        },
        { what: `the ${directive} violation of the inserted ${kind}` },
      )
      assert.deepEqual(list.map((v) => v.blockedURI), Array(count).fill('inline'))
    }
    // 圖片載入失敗（觸發 onerror 的條件）已發生：第三筆 img-src 違規。
    await waitFor(async () => (await violations('img-src')).length === 3, { what: 'the inserted image to fail' })
    await assertNoEgress({ page, sink, from })
    assert.deepEqual(await ran(page), [], 'no inserted payload may run')

    // CSP 管不到 meta refresh：它真的會導航，由第二次 load 的拆除收尾。
    const instance = await currentInstance(page)
    await insert(page, 'meta')
    await expectRebuildWithoutResend(page, instance)
    assert.ok(sink.hitsFor(META_REFRESH_HOST, { from }).length > 0, 'the same meta refresh is effective once it is in the document')
    assertClosedPortsStaySilent(await page.bridgeLog())

    // 陽性對照：只拿掉 CSP。經規格送入的仍被淨化；直接放進去的同一批字串全部執行。
    const control = await renderPayloads({ noCsp: true })
    assert.deepEqual(await ran(control.page), [], 'the sanitizer alone also stops the payloads of the spec')
    const expected = []
    for (const kind of ['img', 'svg', 'script']) {
      await insert(control.page, kind)
      expected.push(kind)
      await waitFor(async () => (await ran(control.page)).length >= expected.length, { what: `the ${kind} payload to run without the CSP` })
      assert.deepEqual(await ran(control.page), expected)
    }
    return { ok: true, note: 'spec: 0 ran; inserted: 0 ran, 3 inline-script violations, meta refresh torn down; control without CSP: all 3 ran' }
  },
}

// ── 12 沒有 Authorize 與 Try it out ────────────────────────────────────

const OIDC_HOST = 'oidc-discovery.test'
/** 五種 scheme；`/key` 只受全域 `security` 約束，其餘四個各自覆寫。`/key` 另有一個可填的參數。 */
const AUTH_OPERATIONS = ['/key', '/basic', '/bearer', '/oauth', '/oidc']
const AUTH_SPEC = `openapi: 3.0.3
info: { title: Secured, version: "1" }
security: [{ keyAuth: [] }]
paths:
  /key: { get: { summary: global, parameters: [{ name: q, in: query, schema: { type: string } }], responses: { '200': { description: ok } } } }
  /basic: { get: { summary: basic, security: [{ basicAuth: [] }], responses: { '200': { description: ok } } } }
  /bearer: { get: { summary: bearer, security: [{ bearerAuth: [] }], responses: { '200': { description: ok } } } }
  /oauth: { get: { summary: oauth, security: [{ oauth: [read] }], responses: { '200': { description: ok } } } }
  /oidc: { get: { summary: oidc, security: [{ oidc: [] }], responses: { '200': { description: ok } } } }
components:
  securitySchemes:
    keyAuth: { type: apiKey, in: header, name: X-Key }
    basicAuth: { type: http, scheme: basic }
    bearerAuth: { type: http, scheme: bearer }
    oauth:
      type: oauth2
      flows:
        password: { tokenUrl: 'http://token.test/token', scopes: { read: read access } }
    oidc: { type: openIdConnect, openIdConnectUrl: 'http://${OIDC_HOST}/.well-known/openid-configuration' }
`
/**
 * Swagger UI 5.34.1 的 class 名：工具列的 Authorize 鈕 `btn authorize`（外層 `auth-wrapper`）、
 * operation 的鎖頭鈕 `authorization__btn`、對話框 `dialog-ux`、其中的表單 `auth-container`；
 * operation 的 Try it out 鈕 `try-out__btn` 與 Execute 鈕 `btn execute`。參數欄位本來就會顯示，
 * 但必須停用，所以輸入欄位只數可用的。
 * 升版改名時，陽性對照與下方對 vendor 檔的檢查會失敗，不會變成空洞的零命中。
 */
const AUTH_SELECTORS = {
  button: '.btn.authorize',
  wrapper: '.auth-wrapper',
  lock: '.authorization__btn',
  dialog: '.dialog-ux',
  form: '.auth-container',
  password: 'input[type="password"]',
  tryOut: '.try-out__btn',
  execute: '.btn.execute',
  enabledInput: ':is(input, select, textarea):enabled',
}
const AUTH_CLASSES = ['btn authorize', 'auth-wrapper', 'authorization__btn', 'dialog-ux', 'auth-container', 'try-out__btn', 'btn execute']
const AUTH_ABSENT = { button: 0, wrapper: 0, lock: 0, dialog: 0, form: 0, password: 0, tryOut: 0, execute: 0, enabledInput: 0 }
/** bootstrap 移除 Authorize 元件與停用 Try it out 的設定；陽性對照把它們拿掉。 */
const AUTH_CONTROL_EDITS = [
  { find: 'plugins: [NoAuthPlugin],', replace: '' },
  { find: 'supportedSubmitMethods: [],', replace: '' },
  { find: 'tryItOutEnabled: false,', replace: 'tryItOutEnabled: true,' },
]

export const noAuthorizeCase = {
  id: 'no-authorize',
  label: 'five security schemes render without any Authorize or "Try it out" control or usable input, and OIDC discovery is blocked',
  async run({ browser, site, sink, openPage }) {
    const survey = (page) =>
      page.evaluateInPreview(
        (selectors) => Object.fromEntries(Object.entries(selectors).map(([name, s]) => [name, document.querySelectorAll(s).length])),
        AUTH_SELECTORS,
      )
    const expandAll = async (page) => {
      for (const [i, path] of AUTH_OPERATIONS.entries()) {
        await page.clickInPreview({ selector: '.opblock-summary-control', text: path })
        // 展開會把後面的 operation 往下推，等版面到位再量下一個的座標。
        await waitFor(() => page.evaluateInPreview((n) => document.querySelectorAll('.opblock.is-open .opblock-body').length === n, i + 1), {
          what: `${path} to be expanded`,
        })
      }
    }

    const from = sink.mark()
    const page = await openPage()
    const rendered = await page.renderSpec(AUTH_SPEC)
    assert.equal(await previewTitle(page), 'Secured')
    assert.equal(rendered.operationCount, AUTH_OPERATIONS.length)
    // 規格沒有遠端 `$ref`，被擋的唯一請求就是 discovery：scheme 確實被 Swagger UI 處理過。
    assert.equal(rendered.blocked, 1, 'the OIDC discovery request should be attempted and blocked')
    assert.deepEqual(await survey(page), AUTH_ABSENT, 'collapsed operations')
    const tabs = await browser.captureNewPages(() => expandAll(page))
    assert.deepEqual(await survey(page), AUTH_ABSENT, 'expanded operations')
    const parameterInputs = await page.evaluateInPreview(() => [...document.querySelectorAll('[data-param-name="q"] input')].map((e) => e.disabled))
    assert.deepEqual(parameterInputs, [true], 'the parameter is shown with a disabled input')
    assert.deepEqual(tabs.map((t) => t.url), [])
    assert.deepEqual(ofDir(await page.bridgeLog(), 'window-open'), [])
    await assertNoEgress({ page, sink, from })

    const bundle = await (await fetch(`${site.vendorUrl}swagger-ui-bundle.js`)).text()
    assert.deepEqual(AUTH_CLASSES.filter((name) => !bundle.includes(name)), [], 'every queried class must exist in the vendored bundle')

    // 陽性對照：同一份規格，拿掉上述設定、interceptor 與 CSP，每個 selector 都命中。
    const controlFrom = sink.mark()
    const control = await browser.newPage({ harness: { noCsp: true, noInterceptor: true } })
    await addEarlyScript(control, installSrcdocEdits, AUTH_CONTROL_EDITS)
    await control.open()
    await assertSrcdocEdited(control, AUTH_CONTROL_EDITS)
    await control.renderSpec(AUTH_SPEC)
    await expandAll(control)
    // 展開後的內容分批渲染，所以等到全部出現。
    const expected = {
      ...AUTH_ABSENT,
      button: 1,
      wrapper: 1,
      lock: AUTH_OPERATIONS.length,
      tryOut: AUTH_OPERATIONS.length,
      execute: AUTH_OPERATIONS.length,
      enabledInput: 1,
    }
    await waitFor(
      async () => {
        assert.deepEqual(await survey(control), expected)
        return true
      },
      { what: 'every control to appear in the positive control' },
    )
    // 工具列的 Authorize 鈕此時在 DOM 裡，但覆寫 CSS 另外藏起它的容器；使用者點得到的是鎖頭。
    await control.clickInPreview({
      expr: `[...document.querySelectorAll('.opblock')].find((e) => e.textContent.includes('/basic'))?.querySelector('${AUTH_SELECTORS.lock}')`,
    })
    const opened = await waitFor(
      async () => {
        const now = await survey(control)
        return now.dialog > 0 ? now : null
      },
      { what: 'the Authorize dialog of the control' },
    )
    assert.equal(opened.dialog, 1)
    assert.ok(opened.form > 0 && opened.password > 0 && opened.enabledInput - expected.enabledInput > opened.password, `the dialog should ask for credentials: ${JSON.stringify(opened)}`)
    await waitFor(() => sink.hitsFor(OIDC_HOST, { from: controlFrom }).length > 0, { what: 'the discovery request of the control' })
    return { ok: true, note: `0 matches in the product; control: 1 button, ${AUTH_OPERATIONS.length} locks, ${opened.tryOut} "Try it out", ${opened.execute} Execute, ${opened.password} password inputs, discovery reached the sink` }
  },
}

// ── 15 競爭的 init ─────────────────────────────────────────────────────

const ATTACK_NONCE = 'attacker-nonce-0000000000'
const ATTACK_SEQ = 1
/** bootstrap 只接受來自父頁的 init；陽性對照把這一行拿掉。 */
const RACING_CONTROL_EDITS = [{ find: 'if (ev.source !== window.parent) { return; }', replace: '' }]

/**
 * 主頁環境（頁面內執行）：扣住主頁送給預覽的 init，直到 `release()`。產品照常執行，只有
 * `iframe.contentWindow` 暫時換成會排隊的代理，競爭者因此必定先到，不靠搶時間。
 */
function holdGenuineInit() {
  if (window.top !== window) return
  const held = []
  let released = false
  window.__e2eHold = {
    count: () => held.length,
    release() {
      released = true
      for (const send of held.splice(0)) send()
    },
  }
  const contentWindow = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow')
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
    ...contentWindow,
    get() {
      const target = contentWindow.get.call(this)
      if (released || target === null || this.closest('#preview-frame-mount') === null) return target
      return { postMessage: (...args) => held.push(() => target.postMessage(...args)) }
    },
  })
}

/**
 * 競爭者（在該視窗自己的 realm 內執行，訊息的 `source` 才會是它）：送出 `message` 並附上
 * `portCount` 個自己的 port，隨即經這些 port 送出 `render`，然後收集任何回應。
 */
function installAttacker() {
  window.__e2eAttack = {
    received: [],
    Channel: MessageChannel,
    send(target, message, portCount, render) {
      const channels = Array.from({ length: portCount }, () => new this.Channel())
      for (const { port1 } of channels) {
        port1.addEventListener('message', (ev) => this.received.push(ev.data))
        port1.start()
        port1.postMessage(render)
      }
      target.postMessage(message, '*', channels.map((c) => c.port2))
    },
  }
}

/** 子 frame 內（由 CDP 安裝，晚於 bootstrap 的 listener）：記錄每則到達的視窗訊息與來源。 */
function recordWindowMessages() {
  window.__e2eMessages = []
  window.addEventListener('message', ({ source, data, ports }) => {
    const from = [
      ['parent', parent],
      ['opener', parent.opener],
      ['sibling', parent[1]],
    ].find(([, w]) => w === source)
    window.__e2eMessages.push(`${from?.[0] ?? 'unknown'} ${data?.type ?? typeof data} ${ports.length}`)
  })
}

export const racingInitCase = {
  id: 'racing-init',
  label: 'init messages from an opener or a sibling frame, malformed ones and late duplicates never take over the preview bridge',
  async run({ browser, site }) {
    const init = { type: 'init', nonce: ATTACK_NONCE, vendorBase: site.vendorUrl, theme: 'dark' }
    const hijacked = {
      type: 'render',
      seq: ATTACK_SEQ,
      specJson: JSON.stringify({ openapi: '3.0.3', info: { title: 'Hijacked', version: '1' }, paths: {} }),
    }

    /** 由另一個視窗開出工具頁：它持有工具頁的參照，能直接對預覽 iframe 送訊息。 */
    const openVictim = async ({ harness = {}, edits = [] } = {}) => {
      const opener = await browser.newPage()
      await opener.goto(site.blankUrl)
      await opener.evaluate(() => localStorage.clear())
      const [target] = await browser.captureNewPages(() =>
        opener.evaluateWithGesture(() => {
          window.victim = window.open('about:blank')
        }),
      )
      const page = await browser.attach(target.targetId, { harness })
      // 真正的主題固定為淺色（不隨執行環境的系統偏好），與競爭者的 `dark` 才分得出來。
      await browser.cdp.send(
        'Emulation.setEmulatedMedia',
        { features: [{ name: 'prefers-color-scheme', value: 'light' }] },
        page.sessionId,
      )
      await addEarlyScript(page, holdGenuineInit)
      if (edits.length > 0) await addEarlyScript(page, installSrcdocEdits, edits)
      await page.open({ wait: 'preview' })
      // 主頁在 iframe 的 load 之後才送 init，所以此刻 bootstrap 的 listener 一定已掛上。
      await waitFor(() => page.evaluate(() => window.__e2eHold.count() === 1), { what: 'the genuine init to be held' })
      await page.evaluateInPreview(recordWindowMessages)

      await opener.evaluate(installAttacker)
      await page.evaluate((source) => {
        const sibling = document.createElement('iframe')
        sibling.id = 'e2e-sibling'
        document.body.append(sibling)
        const realm = sibling.contentWindow
        realm.eval(`(${source})()`)
        window.eval(`(${source})()`)
        // 主頁 realm 的 MessagePort 會寫進 bridge 記錄；改用 sibling 的，兩者才不會混在一起。
        window.__e2eAttack.Channel = realm.MessageChannel
      }, installAttacker.toString())

      const messages = () => page.evaluateInPreview(() => window.__e2eMessages)
      let count = 0
      /** 送出一則並等它到達子 frame；記錄晚於 bootstrap 的 listener，所以看得到時已處理完。 */
      const attack = async (from, message, portCount) => {
        const sender = from === 'opener' ? opener : page
        await sender.evaluate(
          ({ from, message, portCount, render }) => {
            const tool = from === 'opener' ? window.victim : window
            const realm = from === 'sibling' ? document.getElementById('e2e-sibling').contentWindow : window
            realm.__e2eAttack.send(tool.frames[0], message, portCount, render)
          },
          { from, message, portCount, render: hijacked },
        )
        count += 1
        await waitFor(async () => (await messages()).length === count, { what: `message ${count} (${from}) to reach the preview` })
      }
      const release = async () => {
        await page.evaluate(() => window.__e2eHold.release())
        count += 1
        await waitFor(async () => (await messages()).length === count, { what: 'the genuine init to reach the preview' })
      }
      const received = async () => ({
        opener: await opener.evaluate(() => window.__e2eAttack.received),
        ...(await page.evaluate(() => ({
          sibling: document.getElementById('e2e-sibling').contentWindow.__e2eAttack.received,
          parent: window.__e2eAttack.received,
        }))),
      })
      return { opener, page, attack, release, messages, received }
    }
    const NOTHING = { opener: [], sibling: [], parent: [] }

    const { page, attack, release, messages, received } = await openVictim()
    // 搶在真正的 init 之前：來源不是父頁的合法 init；以及來自父頁、但形狀或 port 數不對的訊息，
    // 這些必須被忽略，而且不得用掉「只接受第一則」的機會。
    await attack('opener', init, 1)
    await attack('sibling', init, 1)
    await attack('parent', init, 0)
    await attack('parent', init, 2)
    await attack('parent', { ...init, type: 'ready' }, 1)
    await attack('parent', 'init', 1)
    await attack('parent', null, 1)
    assert.deepEqual(
      await page.evaluateInPreview(() => ({
        injected: document.querySelectorAll('link, style, script[src]').length,
        dark: document.documentElement.classList.contains('dark-mode'),
      })),
      { injected: 0, dark: false },
      'no racing init may start the preview',
    )
    assert.deepEqual(site.vendorRequests(), [])

    await release()
    await page.waitForRendered()
    const { port } = ofType(await page.bridgeLog(), 'in', 'ready')[0]
    assert.notEqual(await previewTitle(page), 'Hijacked')

    // 握手之後：連同一個父頁再送一次完整的 init 也一律忽略。
    await attack('opener', init, 1)
    await attack('sibling', init, 1)
    await attack('parent', init, 1)
    assert.deepEqual(await messages(), [
      'opener init 1',
      'sibling init 1',
      'parent init 0',
      'parent init 2',
      'parent ready 1',
      'parent string 1',
      'parent object 1',
      'parent init 1',
      'opener init 1',
      'sibling init 1',
      'parent init 1',
    ])

    // 真正的 bridge 仍然有效。這一輪來回晚於所有競爭訊息，所以競爭者若會收到回應，此時已收到。
    await page.renderSpec(titledSpec('Genuine'))
    assert.equal(await previewTitle(page), 'Genuine')
    assert.deepEqual(await received(), NOTHING, 'no attacker port may receive anything')
    const log = await page.bridgeLog()
    assert.deepEqual([...new Set(log.filter((e) => e.port !== undefined).map((e) => e.port))], [port], 'one bridge port for the whole case')
    assert.equal(ofType(log, 'in', 'ready').length, 1)
    assert.deepEqual([ofDir(log, 'close').length, ofDir(log, 'iframe-load').length], [0, 1])
    assert.equal(site.vendorRequests().length, 2, 'the vendor files are loaded once')
    assert.equal(await page.evaluateInPreview(() => document.documentElement.classList.contains('dark-mode')), false)

    // 陽性對照：拿掉來源檢查後，opener 的同一則 init 就取得整個預覽，真正的主頁反而握手失敗。
    const control = await openVictim({ harness: { noCsp: true }, edits: RACING_CONTROL_EDITS })
    await assertSrcdocEdited(control.page, RACING_CONTROL_EDITS)
    await control.attack('opener', init, 1)
    const answers = await waitFor(
      async () => {
        const list = (await control.received()).opener
        return list.some((m) => m.type === 'rendered') ? list : null
      },
      { what: 'the attacker of the control to receive rendered' },
    )
    assert.deepEqual(answers[0], { type: 'ready', nonce: ATTACK_NONCE })
    assert.equal(answers.find((m) => m.type === 'rendered').seq, ATTACK_SEQ)
    assert.equal(await previewTitle(control.page), 'Hijacked')
    await control.release()
    assert.deepEqual(ofDir(await control.page.bridgeLog(), 'in'), [], 'in the control the genuine page is locked out')
    return { ok: true, note: '7 racing messages before and 3 after the genuine init: attacker ports received 0; control without the source check is hijacked' }
  },
}
