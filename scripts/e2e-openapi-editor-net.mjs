/**
 * openapi-editor e2e 的網路與瀏覽器 helper（由 `e2e-openapi-editor.mjs` 使用，
 * 本身不可單獨執行；純 node、零依賴）。
 *
 * ── 網路證據 ──
 * - **sink 為主證據**：瀏覽器以
 *   `--host-resolver-rules="MAP * 127.0.0.1:<sink>, EXCLUDE localhost"` 啟動，
 *   `localhost` 以外的所有主機（含 IP 字面值，且不論 URL 寫哪個埠）都連到 sink。
 *   命中以 HTTP `Host` 或 TLS ClientHello 的 SNI 歸屬，不以連線數計（瀏覽器會有
 *   不送資料的預先連線）。因此受測頁與 vendor 檔**只能由 `localhost` 提供**。
 *   sink 只看得到 TCP；UDP（例如 WebRTC 的 STUN）不在涵蓋範圍。
 * - **網站伺服器的請求記錄**：vendor 檔有沒有被抓取以此為準（子 frame 的 CDP
 *   `Network.enable` 與第一個 vendor 請求之間有競態）。
 * - **CDP 為輔**：page session 與子 target session 都收 `Network`／`Audits`，以
 *   frameId 歸屬。`connect-src` 擋下的請求沒有任何 `Network` 事件，只出現在 `Audits`。
 * - **已知環境雜訊**：本機若有 AdGuard 這類系統層過濾軟體，會對 localhost 主頁注入
 *   `local.adguard.org` 請求並自行回應。這些請求標為 `noise`，永不計入命中。
 *
 * ── 預覽 iframe 的兩種模式 ──
 * sandbox iframe 預設是獨立行程的子 target（`oopif`）；關閉 `IsolateSandboxedIframes`、
 * 或加上 `allow-same-origin` 後則與主頁同行程（`in-process`），只能從 page session 以
 * execution context 的 frameId 找到。`preview()` 每次呼叫都重新解析，所以 iframe 重建後
 * 仍然有效。不依賴 `waitForDebuggerOnStart`：瀏覽器不會真的暫停這種 iframe。
 *
 * **只有 `oopif` 模式經過驗證**。`in-process` 只出現在 `allow-same-origin` 的變異測試；沒有案例
 * 以 `isolateSandboxedIframes: false` 執行，其中 `zero-egress` 不支援該模式：它等待的
 * `connect-src` 違規必須歸屬到預覽自己的 session。
 *
 * ── harness 注入 ──
 * 陽性對照與變異測試一律以 CDP 在主頁文件建立前注入腳本完成，**產品程式碼沒有任何
 * 對應開關**：`noCsp`（移除 CSP meta）、`noInterceptor`（移除 requestInterceptor）、
 * `allowSameOrigin`（sandbox 加 `allow-same-origin`）。bootstrap 以 sha256 放行，改動其
 * 文字後 CSP 必然擋下它，所以 `noInterceptor` 必須與 `noCsp` 同時使用。
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const TOOL_PATH = 'tools/openapi-editor/'
export const PREVIEW_IFRAME = '#preview-frame-mount > iframe'
export const DEFAULT_VIEWPORT = Object.freeze({ width: 1400, height: 1000 })

/** harness 專用空白頁（與工具頁同源；種 localStorage 或當 opener 用），不屬於建置產物。 */
const BLANK_PATH = '__e2e/blank.html'

const ADGUARD = /(^|\.)adguard\.(org|com)$/i
/**
 * 瀏覽器自身的背景流量，只列實際見過的完整主機名；其餘未預期的主機一律視為可疑。不用網域
 * 後綴：`*.windows.net`、`*.azureedge.net` 之下任何人都能申請主機名。瀏覽器更新後若出現新的
 * 背景主機，失敗訊息與執行摘要會列出名稱，確認來源後再加進來。
 */
const BROWSER_NOISE_HOSTS = new Set([
  'edge.microsoft.com',
  'edge-consumer-static.azureedge.net',
  'mss.office.com',
  'nav-edge.smartscreen.microsoft.com',
  'prod.rewardsplatform.microsoft.com',
  'substrate.office.com',
  'telem-edge.smartscreen.microsoft.com',
  'wpad',
  'www.bing.com',
])

// ── 小工具 ─────────────────────────────────────────────────────────────

/**
 * 輪詢直到 `fn` 回傳 truthy，回傳該值；逾時擲錯。`fn` 擲錯視為尚未成立，最後一次的
 * 錯誤會附在逾時訊息裡。
 */
export async function waitFor(fn, { timeoutMs = 15000, intervalMs = 50, what = 'condition' } = {}) {
  const start = Date.now()
  let lastError = null
  for (;;) {
    try {
      const value = await fn()
      if (value) return value
      lastError = null
    } catch (err) {
      lastError = err
    }
    if (Date.now() - start >= timeoutMs) {
      const tail = lastError === null ? '' : ` (last error: ${lastError.message ?? lastError})`
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}${tail}`)
    }
    await delay(intervalMs)
  }
}

/**
 * 三把 localStorage key（`{ DRAFT_KEY, AUTOSAVE_KEY, RENDER_PENDING_KEY }`），直接讀產品的
 * 單一出口 `storage.ts`。該檔有 `.js` 相對匯入，node 的型別剝離載不動，所以以文字解析，
 * 不在此重複字面值。
 */
export function readStorageKeys() {
  const source = readFileSync(resolve(import.meta.dirname, '..', 'tools', 'openapi-editor', 'storage.ts'), 'utf8')
  return Object.fromEntries(
    ['DRAFT_KEY', 'AUTOSAVE_KEY', 'RENDER_PENDING_KEY'].map((name) => {
      const match = new RegExp(`^export const ${name} = '([^']+)'`, 'm').exec(source)
      if (match === null) throw new Error(`storage.ts no longer exports ${name} as a string literal`)
      return [name, match[1]]
    }),
  )
}

function hostOfUrl(url) {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function isAdguardUrl(url) {
  return ADGUARD.test(hostOfUrl(url))
}

// ── 行程追蹤（中斷時由殼同步清掉）────────────────────────────────────────

const tracked = new Set()

/** 登記一個子行程，結束時自動除名。 */
export function trackProcess(proc) {
  tracked.add(proc)
  proc.once('exit', () => tracked.delete(proc))
  return proc
}

export function killProcessTree(pid) {
  if (pid === undefined) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already dead
  }
}

/** 同步關閉所有還活著的已登記行程（可在 signal handler 內呼叫）。 */
export function killTrackedSync() {
  for (const proc of [...tracked]) killProcessTree(proc.pid)
  tracked.clear()
}

// ── sink ───────────────────────────────────────────────────────────────

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * 解析 TLS ClientHello 的 SNI。資料還沒收齊回 `undefined`；收齊但沒有 SNI 或格式不符
 * 回 `null`。ClientHello 可能跨多個 TCP 區段，也可能跨多個 TLS record。
 */
export function parseClientHelloSni(buf) {
  const parts = []
  let offset = 0
  let have = 0
  let need = Infinity
  while (have < need) {
    if (buf.length < offset + 5) return undefined
    if (buf[offset] !== 0x16) return null
    const length = buf.readUInt16BE(offset + 3)
    if (buf.length < offset + 5 + length) return undefined
    parts.push(buf.subarray(offset + 5, offset + 5 + length))
    have += length
    offset += 5 + length
    if (need === Infinity && have >= 4) {
      const head = Buffer.concat(parts)
      if (head[0] !== 0x01) return null
      need = 4 + head.readUIntBE(1, 3)
    }
  }
  const hello = Buffer.concat(parts).subarray(0, need)
  try {
    let p = 4 + 2 + 32
    p += 1 + hello[p]
    p += 2 + hello.readUInt16BE(p)
    p += 1 + hello[p]
    const end = p + 2 + hello.readUInt16BE(p)
    p += 2
    while (p + 4 <= end) {
      const type = hello.readUInt16BE(p)
      const length = hello.readUInt16BE(p + 2)
      if (type === 0) {
        const nameLength = hello.readUInt16BE(p + 7)
        return hello.subarray(p + 9, p + 9 + nameLength).toString('ascii').toLowerCase()
      }
      p += 4 + length
    }
  } catch {
    return null
  }
  return null
}

function defaultSinkResponse({ path }) {
  const clean = path.split('?')[0]
  if (/\.(png|gif|jpe?g|svg|webp|ico)$/i.test(clean)) return { type: 'image/png', body: PNG_1X1 }
  if (/\.ya?ml$/i.test(clean)) {
    // 合法的 path-item：遠端 `$ref` 真的被抓到時，預覽會出現這個 summary。
    return {
      type: 'application/yaml',
      body: 'get:\n  summary: SINK_REMOTE_REF_RESOLVED\n  responses:\n    "200":\n      description: ok\n',
    }
  }
  return { type: 'application/json', body: '{"sink":true}' }
}

/** sink 回應後，用戶端遲遲不關連線時的保留時間。 */
const SINK_IDLE_MS = 5000

/**
 * 啟動 sink（127.0.0.1、動態埠）。
 *
 * `hits[]`：`{ t, kind, host, method?, path?, headers? }`，`kind` 為
 * `'http'`／`'tls'`（只讀 ClientHello 後即斷線）／`'tls-unparsed'`（讀不出 SNI，須視為
 * 可疑）／`'tcp-only'`（沒送資料的連線，無法歸屬、不算命中）／`'other'`。
 *
 * `respond(req)` 可自訂 HTTP 回應（回傳 `{ status?, type?, body?, headers? }`；回傳
 * null／undefined 用預設回應）。
 */
export async function startSink({ respond = null } = {}) {
  const hits = []
  const sockets = new Set()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    let buf = Buffer.alloc(0)
    let done = false
    const record = (entry) => {
      done = true
      hits.push({ t: Date.now(), host: null, ...entry })
    }
    socket.on('error', () => {})
    socket.on('close', () => {
      sockets.delete(socket)
      if (done) return
      if (buf.length === 0) record({ kind: 'tcp-only' })
      else record({ kind: buf[0] === 0x16 ? 'tls-unparsed' : 'other' })
    })
    socket.on('data', (chunk) => {
      if (done) return
      buf = Buffer.concat([buf, chunk])
      if (buf[0] === 0x16) {
        const sni = parseClientHelloSni(buf)
        if (sni === undefined) return
        record(sni === null ? { kind: 'tls-unparsed' } : { kind: 'tls', host: sni })
        socket.destroy()
        return
      }
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return
      const lines = buf.subarray(0, end).toString('latin1').split('\r\n')
      const [method = '', path = ''] = lines[0].split(' ')
      const headers = {}
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':')
        if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim()
      }
      const host = (headers.host ?? '').replace(/:\d+$/, '').toLowerCase()
      const request = { kind: 'http', host, method, path, headers }
      record(request)
      const answer = respond?.(request) ?? defaultSinkResponse(request)
      const body = method === 'OPTIONS' ? Buffer.alloc(0) : Buffer.from(answer.body ?? '')
      const responseHeaders = {
        'Content-Type': answer.type ?? 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Cache-Control': 'no-store',
        Connection: 'close',
        ...answer.headers,
      }
      const head = Object.entries(responseHeaders).map(([k, v]) => `${k}: ${v}\r\n`).join('')
      // 由用戶端先關連線（它已知 Content-Length 與 Connection: close）。本機若有過濾軟體，會夾在
      // loopback 中間解析 HTTP；伺服器送完就關時，用戶端偶爾在收到內容之前就先收到 RST（純
      // node 對 node 也會發生）。
      // 用戶端關閉後 node 會自動收掉這一端；一直不關才由逾時處理（socket 的逾時不會留住行程）。
      socket.write(Buffer.concat([Buffer.from(`HTTP/1.1 ${answer.status ?? 200} X\r\n${head}\r\n`, 'latin1'), body]))
      socket.setTimeout(SINK_IDLE_MS, () => socket.destroy())
    })
  })
  await new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })

  const isNoise = (hit) => hit.host !== null && (ADGUARD.test(hit.host) || BROWSER_NOISE_HOSTS.has(hit.host))
  return {
    port: server.address().port,
    hits,
    /** 目前位置；傳給 `hitsFor`／`suspicious` 的 `from` 只看之後的命中。 */
    mark: () => hits.length,
    /** 指定主機（字串全等或 RegExp）的命中，含 http 與 tls。 */
    hitsFor(host, { from = 0 } = {}) {
      return hits
        .slice(from)
        .filter((h) => h.host !== null && (typeof host === 'string' ? h.host === host.toLowerCase() : host.test(h.host)))
    },
    /**
     * 扣除已知雜訊後的所有對外請求，含讀不出主機的 TLS／未知協定。案例請用
     * `assertNoEgress`：它另以 CDP 涵蓋連往雜訊主機的請求，也不只檢查 fixture 主機。
     */
    suspicious({ from = 0 } = {}) {
      return hits.slice(from).filter((h) => h.kind !== 'tcp-only' && !isNoise(h))
    },
    /** 已知雜訊的主機 → 次數。 */
    noise() {
      const counts = {}
      for (const h of hits) if (isNoise(h)) counts[h.host] = (counts[h.host] ?? 0) + 1
      return counts
    },
    close() {
      for (const socket of sockets) socket.destroy()
      return new Promise((ok) => server.close(() => ok()))
    },
  }
}

// ── 網站伺服器 ─────────────────────────────────────────────────────────

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
}

function listen(server, port, host) {
  return new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(port, host, () => {
      server.off('error', fail)
      ok()
    })
  })
}

/**
 * 以 `http://localhost:<動態埠><base>` 提供建置產物。`base` 之外一律 404，所以 vendor 或
 * 資產網址推導錯誤會直接失敗。沒有尾斜線的目錄以 301 補上（同 GitHub Pages）。
 *
 * `localhost` 可能先解析成 `::1`，所以兩個 loopback 位址綁同一個埠；沒有 IPv6 的機器
 * 只用 IPv4。
 */
export async function startSite({ root, base = '/' }) {
  if (!/^\/(?:[A-Za-z0-9._~-]+\/)*$/.test(base)) {
    throw new Error(`startSite: base must look like "/" or "/ClientKit/", got ${JSON.stringify(base)}`)
  }
  const rootDir = resolve(root)
  const requests = []
  const handler = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const reply = (status, type, body, headers = {}) => {
      requests.push({
        t: Date.now(),
        method: req.method,
        path: url.pathname,
        search: url.search,
        status,
        dest: req.headers['sec-fetch-dest'] ?? null,
      })
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers })
      res.end(body)
    }
    const notFound = () => reply(404, 'text/plain; charset=utf-8', 'not found')
    let pathname
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return notFound()
    }
    if (!pathname.startsWith(base)) return notFound()
    const relative = pathname.slice(base.length)
    if (relative === BLANK_PATH) {
      return reply(200, CONTENT_TYPES['.html'], '<!doctype html><meta charset="utf-8"><title>e2e blank</title><body></body>')
    }
    let file = resolve(rootDir, relative)
    if (file !== rootDir && !file.startsWith(rootDir + sep)) return notFound()
    if (existsSync(file) && statSync(file).isDirectory()) {
      if (!pathname.endsWith('/')) return reply(301, 'text/plain', '', { Location: `${url.pathname}/${url.search}` })
      file = join(file, 'index.html')
    }
    if (!existsSync(file)) return notFound()
    return reply(200, CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', readFileSync(file))
  }

  let servers = []
  for (let attempt = 0; ; attempt++) {
    const v4 = createHttpServer(handler)
    await listen(v4, 0, '127.0.0.1')
    const v6 = createHttpServer(handler)
    try {
      await listen(v6, v4.address().port, '::1')
      servers = [v4, v6]
      break
    } catch (err) {
      if (err.code !== 'EADDRINUSE') {
        servers = [v4]
        break
      }
      await new Promise((ok) => v4.close(ok))
      if (attempt >= 9) throw new Error('startSite: no port is free on both 127.0.0.1 and ::1')
    }
  }
  const origin = `http://localhost:${servers[0].address().port}`
  return {
    origin,
    base,
    /** 站台根下的相對路徑 → 絕對 URL。 */
    url: (path = '') => `${origin}${base}${path}`,
    toolUrl: `${origin}${base}${TOOL_PATH}`,
    blankUrl: `${origin}${base}${BLANK_PATH}`,
    vendorUrl: `${origin}${base}vendor/swagger-ui/`,
    /** 每個請求 `{ t, method, path, search, status, dest }`；vendor 是否被抓以此為準。 */
    requests,
    vendorRequests: ({ from = 0 } = {}) => requests.slice(from).filter((r) => r.path.includes('/vendor/swagger-ui/')),
    async close() {
      for (const server of servers) {
        server.closeAllConnections()
        await new Promise((ok) => server.close(ok))
      }
    },
  }
}

// ── CDP 連線（browser 層 websocket，flatten session）─────────────────────

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  await new Promise((ok, fail) => {
    ws.addEventListener('open', ok, { once: true })
    ws.addEventListener('error', () => fail(new Error(`cannot connect to ${wsUrl}`)), { once: true })
  })
  let nextId = 0
  let closed = false
  const pending = new Map()
  const handlers = new Set()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id)
      if (entry === undefined) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.fail(new Error(`${entry.method}: ${msg.error.message}`))
      else entry.ok(msg.result)
      return
    }
    for (const handler of [...handlers]) handler(msg)
  })
  ws.addEventListener('close', () => {
    closed = true
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.fail(new Error(`${entry.method}: CDP connection closed`))
    }
    pending.clear()
  })
  return {
    send(method, params = {}, sessionId = undefined, timeoutMs = 60000) {
      return new Promise((ok, fail) => {
        if (closed) {
          fail(new Error(`${method}: CDP connection closed`))
          return
        }
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          fail(new Error(`${method}: no CDP response within ${timeoutMs}ms`))
        }, timeoutMs)
        pending.set(id, { method, ok, fail, timer })
        ws.send(JSON.stringify(sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }))
      })
    },
    /** 訂閱所有事件（同步 handler），回傳取消函式。 */
    on(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    close: () => ws.close(),
  }
}

// ── 主頁注入腳本（以 toString() 送進頁面，必須自足、不得引用外部變數）──────

/**
 * 依 harness 旗標改寫預覽 `srcdoc`。回傳每項編輯命中的次數，呼叫端須斷言恰為 1：產品
 * 改寫法後 regex 若靜默落空，陽性對照就會變成沒有意義的空測試。
 */
export function transformPreviewSrcdoc(html, { noCsp = false, noInterceptor = false } = {}) {
  const edits = []
  const cut = (name, pattern) => {
    let matches = 0
    html = html.replace(pattern, () => {
      matches += 1
      return ''
    })
    edits.push({ name, matches })
  }
  if (noCsp) cut('noCsp', /<meta http-equiv="Content-Security-Policy" content="[^"]*">/g)
  if (noInterceptor) cut('noInterceptor', /,\s*requestInterceptor:\s*function\s*\([^)]*\)\s*\{[^{}]*\}/g)
  return { html, edits }
}

/** 主頁側：bridge／iframe／開窗記錄（被動，不改變行為）＋ harness 改寫。 */
function installPageHarness(flags, transform) {
  if (window.top !== window) return
  const log = []
  const edits = []
  window.__e2e = { log, edits }
  const push = (entry) => log.push({ t: Date.now(), ...entry })

  const portIds = new WeakMap()
  let nextPort = 0
  const portId = (port) => {
    if (!portIds.has(port)) portIds.set(port, ++nextPort)
    return portIds.get(port)
  }
  const describe = (msg) => {
    if (msg === null || typeof msg !== 'object') return { type: null, value: String(msg).slice(0, 200) }
    const { specJson, ...rest } = msg
    return typeof specJson === 'string' ? { ...rest, specUnits: specJson.length } : rest
  }
  const { postMessage, close } = MessagePort.prototype
  MessagePort.prototype.postMessage = function (...args) {
    push({ dir: 'out', port: portId(this), msg: describe(args[0]) })
    return postMessage.apply(this, args)
  }
  MessagePort.prototype.close = function () {
    push({ dir: 'close', port: portId(this) })
    return close.call(this)
  }
  const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage')
  const originals = new WeakMap()
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    ...onmessage,
    get() {
      return originals.get(this) ?? onmessage.get.call(this)
    },
    set(handler) {
      if (typeof handler !== 'function') {
        originals.delete(this)
        onmessage.set.call(this, handler)
        return
      }
      originals.set(this, handler)
      onmessage.set.call(this, function (ev) {
        push({ dir: 'in', port: portId(this), msg: describe(ev.data) })
        return handler.call(this, ev)
      })
    },
  })

  // load 不冒泡，但捕獲階段會經過 document；早於 iframe 自己的 listener。
  const frameIds = new WeakMap()
  let nextFrame = 0
  document.addEventListener(
    'load',
    (ev) => {
      const el = ev.target
      if (!(el instanceof HTMLIFrameElement) || el.closest('#preview-frame-mount') === null) return
      if (!frameIds.has(el)) frameIds.set(el, ++nextFrame)
      push({ dir: 'iframe-load', iframe: frameIds.get(el) })
    },
    true,
  )

  const open = window.open
  window.open = function (...args) {
    push({ dir: 'window-open', args: args.map(String) })
    return open.apply(this, args)
  }

  if (!flags.noCsp && !flags.noInterceptor && !flags.allowSameOrigin) return
  const srcdoc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc')
  Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', {
    ...srcdoc,
    set(value) {
      const result = transform(String(value), flags)
      if (flags.allowSameOrigin) {
        const before = this.getAttribute('sandbox')
        const ok = before !== null && !before.includes('allow-same-origin')
        if (ok) this.setAttribute('sandbox', `${before} allow-same-origin`)
        result.edits.push({ name: 'allowSameOrigin', matches: ok ? 1 : 0 })
      }
      edits.push(result.edits)
      srcdoc.set.call(this, result.html)
    },
  })
}

/** 子 frame 側：收集 securitypolicyviolation（context 一建立就由 CDP 執行）。 */
const VIOLATION_COLLECTOR = `(() => {
  if (window.top === window || window.__e2eViolations) return;
  window.__e2eViolations = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__e2eViolations.push({
    directive: e.effectiveDirective, blockedURI: e.blockedURI, sample: e.sample,
  }));
})()`

/**
 * 在頁面內執行：元素第一個 client rect 扣掉各層捲動容器裁切後的中心；完全看不到回 null。
 * 編輯器內容有長行時比可見區寬得多，直接取中心會落在旁邊的預覽上。
 */
function visibleCenter(el) {
  const first = el?.getClientRects()[0]
  if (!first) return null
  let { left, top, right, bottom } = first
  for (let box = el.parentElement; box !== null && box !== document.body; box = box.parentElement) {
    if (getComputedStyle(box).overflow === 'visible') continue
    const clip = box.getBoundingClientRect()
    left = Math.max(left, clip.left)
    top = Math.max(top, clip.top)
    right = Math.min(right, clip.right)
    bottom = Math.min(bottom, clip.bottom)
  }
  return right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null
}

/** CM6 的 EditorView；掛在 `.cm-content` 的內部欄位上，升版後若改名會明確擲錯。 */
const EDITOR_VIEW_EXPR = `(() => {
  const tile = document.querySelector('.cm-content')?.cmTile;
  const view = tile?.root?.view ?? tile?.view;
  if (!view?.state?.doc) throw new Error('cannot reach the CodeMirror EditorView from .cm-content (internal field renamed?)');
  return view;
})()`

// ── 輸入 ───────────────────────────────────────────────────────────────

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }
const BUTTON_BITS = { left: 1, right: 2, middle: 4 }
const NAMED_KEYS = {
  Enter: { vk: 13, text: '\r' },
  Tab: { vk: 9 },
  Escape: { vk: 27 },
  Backspace: { vk: 8 },
  Delete: { vk: 46 },
  Home: { vk: 36 },
  End: { vk: 35 },
  PageUp: { vk: 33 },
  PageDown: { vk: 34 },
  ArrowLeft: { vk: 37 },
  ArrowUp: { vk: 38 },
  ArrowRight: { vk: 39 },
  ArrowDown: { vk: 40 },
  Space: { vk: 32, key: ' ', text: ' ' },
}

function modifierMask(modifiers) {
  return modifiers.reduce((mask, name) => {
    if (!(name in MODIFIER_BITS)) throw new Error(`unknown modifier ${name} (use Alt / Control / Meta / Shift)`)
    return mask | MODIFIER_BITS[name]
  }, 0)
}

/** `'Control+Shift+z'` 這類寫法 → `Input.dispatchKeyEvent` 參數。 */
function parseKeyCombo(combo) {
  const parts = combo === '+' ? ['+'] : combo.split('+')
  const name = parts.pop()
  const modifiers = modifierMask(parts)
  const plain = (modifiers & ~MODIFIER_BITS.Shift) === 0
  const named = NAMED_KEYS[name]
  if (named !== undefined) {
    return { key: named.key ?? name, code: name, vk: named.vk, text: plain ? named.text : undefined, modifiers }
  }
  if ([...name].length !== 1) throw new Error(`unknown key ${JSON.stringify(name)} in ${JSON.stringify(combo)}`)
  const upper = name.toUpperCase()
  const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(upper) ? `Digit${upper}` : ''
  return { key: name, code, vk: code === '' ? 0 : upper.charCodeAt(0), text: plain ? name : undefined, modifiers }
}

/**
 * 元素定位：字串＝CSS selector；`{ selector, text }`＝文字包含 `text` 的第一個；
 * `{ expr }`＝回傳元素的 JS 運算式。
 */
function targetExpr(target) {
  if (typeof target === 'string') return `document.querySelector(${JSON.stringify(target)})`
  if (target.expr !== undefined) return `(${target.expr})`
  return `([...document.querySelectorAll(${JSON.stringify(target.selector)})].find((e) => (e.textContent ?? '').includes(${JSON.stringify(target.text)})) ?? null)`
}

const targetName = (target) => (typeof target === 'string' ? target : JSON.stringify(target))

function toExpression(source, args) {
  return typeof source === 'function' ? `(${source})(${args.map((a) => JSON.stringify(a)).join(', ')})` : source
}

// ── 頁面物件 ───────────────────────────────────────────────────────────

async function attachPage(browser, { targetId, harness = {}, viewport = DEFAULT_VIEWPORT }) {
  const flags = { noCsp: false, noInterceptor: false, allowSameOrigin: false, ...harness }
  const unknown = Object.keys(flags).filter((k) => !['noCsp', 'noInterceptor', 'allowSameOrigin'].includes(k))
  if (unknown.length > 0) throw new Error(`unknown harness flag(s): ${unknown.join(', ')}`)
  if (flags.noInterceptor && !flags.noCsp) {
    throw new Error('harness.noInterceptor changes the hashed bootstrap text, so the CSP would block it: also set noCsp')
  }
  const { cdp, site } = browser
  const { sessionId: mainSession } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })

  /** sessionId → `{ targetId, contexts: Map<contextId, frameId> }`；主頁＋預覽子 target。 */
  const sessions = new Map([[mainSession, { targetId, contexts: new Map() }]])
  const requests = new Map()
  const cspIssues = []
  const exceptions = []
  const consoleMessages = []
  let loadCount = 0

  const isMainFrame = (sessionId, frameId) => sessionId === mainSession && (frameId === undefined || frameId === targetId)

  async function enable(sessionId) {
    // Network 先開：子 frame 收到 init 後很快就會請求 vendor。
    await Promise.all([
      cdp.send('Network.enable', {}, sessionId),
      cdp.send('Audits.enable', {}, sessionId),
      cdp.send('Runtime.enable', {}, sessionId),
      cdp.send('Log.enable', {}, sessionId),
      cdp.send('Page.enable', {}, sessionId),
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId),
    ])
  }

  const unsubscribe = cdp.on(({ method, params, sessionId }) => {
    const session = sessions.get(sessionId)
    if (session === undefined) return
    /** 同行程的預覽與主頁共用 session，須由執行環境查 frame；環境已銷毀時退回以 session 判斷。 */
    const whereOf = (contextId) => (isMainFrame(sessionId, session.contexts.get(contextId)) ? 'main' : 'preview')
    switch (method) {
      case 'Target.attachedToTarget':
        if (params.targetInfo.type !== 'iframe') return
        sessions.set(params.sessionId, { targetId: params.targetInfo.targetId, contexts: new Map() })
        // iframe 可能在 enable 途中就被拆除。
        enable(params.sessionId).catch(() => {})
        return
      case 'Target.detachedFromTarget':
        sessions.delete(params.sessionId)
        return
      case 'Runtime.executionContextCreated': {
        const { id, auxData } = params.context
        if (auxData?.isDefault !== true) return
        session.contexts.set(id, auxData.frameId)
        if (isMainFrame(sessionId, auxData.frameId)) return
        cdp.send('Runtime.evaluate', { expression: VIOLATION_COLLECTOR, contextId: id }, sessionId).catch(() => {})
        return
      }
      case 'Runtime.executionContextDestroyed':
        session.contexts.delete(params.executionContextId)
        return
      case 'Runtime.executionContextsCleared':
        session.contexts.clear()
        return
      case 'Page.loadEventFired':
        if (sessionId === mainSession) loadCount += 1
        return
      case 'Network.requestWillBeSent':
        requests.set(`${sessionId}|${params.requestId}`, {
          t: Date.now(),
          frame: isMainFrame(sessionId, params.frameId) ? 'main' : 'preview',
          url: params.request.url,
          method: params.request.method,
          type: params.type ?? null,
          status: null,
          failed: null,
          blockedReason: null,
          noise: isAdguardUrl(params.request.url),
        })
        return
      case 'Network.responseReceived': {
        const entry = requests.get(`${sessionId}|${params.requestId}`)
        if (entry !== undefined) entry.status = params.response.status
        return
      }
      case 'Network.loadingFailed': {
        const entry = requests.get(`${sessionId}|${params.requestId}`)
        if (entry === undefined) return
        entry.failed = params.errorText
        entry.blockedReason = params.blockedReason ?? null
        return
      }
      case 'Audits.issueAdded': {
        const details = params.issue.details?.contentSecurityPolicyIssueDetails
        if (details === undefined) return
        cspIssues.push({
          t: Date.now(),
          session: sessionId === mainSession ? 'main' : 'preview',
          directive: details.violatedDirective,
          blockedURL: details.blockedURL ?? null,
        })
        return
      }
      case 'Runtime.exceptionThrown': {
        const details = params.exceptionDetails
        const url = details.url ?? ''
        exceptions.push({
          where: whereOf(details.executionContextId),
          url,
          text: String(details.exception?.description ?? details.text).split('\n')[0],
          noise: isAdguardUrl(url),
        })
        return
      }
      case 'Runtime.consoleAPICalled':
        consoleMessages.push({
          where: whereOf(params.executionContextId),
          level: params.type,
          text: params.args.map((a) => a.value ?? a.description ?? '').join(' '),
        })
        return
      case 'Log.entryAdded':
        // 瀏覽器 log 不帶執行環境，只能以 session 判斷。
        consoleMessages.push({ where: whereOf(undefined), level: params.entry.level, text: params.entry.text })
    }
  })

  await enable(mainSession)
  await cdp.send(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: `(${installPageHarness})(${JSON.stringify(flags)}, ${transformPreviewSrcdoc})` },
    mainSession,
  )
  if (viewport !== null) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false }, mainSession)
  }

  // ── 求值 ──

  async function evaluateIn({ sessionId, contextId }, expression, { userGesture = false, returnByValue = true } = {}) {
    const params = { expression, returnByValue, awaitPromise: true, userGesture }
    if (contextId !== undefined) params.contextId = contextId
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', params, sessionId)
    if (exceptionDetails) throw new Error(`evaluate failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`)
    return returnByValue ? result.value : result
  }
  const main = { sessionId: mainSession }

  /** 在主頁求值；`source` 為運算式字串或函式（參數以 JSON 傳入）。會等待 Promise。 */
  const evaluate = (source, ...args) => evaluateIn(main, toExpression(source, args))
  /** 同 `evaluate`，但帶使用者啟動（例如讓 harness 自己的頁面能開窗）。 */
  const evaluateWithGesture = (source, ...args) => evaluateIn(main, toExpression(source, args), { userGesture: true })

  async function objectIdOf(expression) {
    const result = await evaluateIn(main, expression, { returnByValue: false })
    return result.objectId ?? null
  }

  /**
   * 目前的預覽 iframe `{ mode, frameId, sessionId, contextId? }`；沒有 iframe 或其執行環境
   * 尚未就緒回 null。
   */
  async function preview() {
    const objectId = await objectIdOf(`document.querySelector(${JSON.stringify(PREVIEW_IFRAME)})`)
    if (objectId === null) return null
    const { node } = await cdp.send('DOM.describeNode', { objectId }, mainSession)
    for (const [sessionId, session] of sessions) {
      if (session.targetId !== node.frameId) continue
      return session.contexts.size > 0 ? { mode: 'oopif', frameId: node.frameId, sessionId } : null
    }
    for (const [contextId, frameId] of sessions.get(mainSession).contexts) {
      if (frameId === node.frameId) return { mode: 'in-process', frameId, sessionId: mainSession, contextId }
    }
    return null
  }

  /** 在預覽 iframe 的執行環境求值（不受 iframe 的 CSP 限制）。 */
  async function evaluateInPreview(source, ...args) {
    const frame = await preview()
    if (frame === null) throw new Error('no live preview iframe')
    return evaluateIn(frame, toExpression(source, args))
  }

  const evaluateInFrame = (frame, expression) => (frame === 'preview' ? evaluateInPreview(expression) : evaluate(expression))

  // ── bridge 記錄 ──

  /**
   * 主頁側的事件記錄（重新載入頁面即清空），每筆含 `i`（序號）、`t`、`dir`：
   * `'out'`／`'in'`（port 訊息，`msg`；render 的 specJson 只留長度 `specUnits`）、
   * `'close'`（port 關閉）、`'iframe-load'`（`iframe` 為第幾個 iframe）、
   * `'window-open'`（`args`）。`port` 為第幾個 port，每個 iframe 實例各一個。
   */
  const bridgeLog = async ({ from = 0 } = {}) =>
    (await evaluate((n) => (window.__e2e?.log ?? []).slice(n), from)).map((entry, k) => ({ i: from + k, ...entry }))
  const bridgeCursor = () => evaluate(() => window.__e2e?.log.length ?? 0)

  /**
   * 等到 `from` 之後送出的最後一個 render 得到 `rendered`，回傳該訊息
   * `{ type, seq, operationCount, hasErrors, blocked }`。
   */
  function waitForRendered({ from = 0, timeoutMs = 30000 } = {}) {
    return waitFor(
      async () => {
        const log = await bridgeLog({ from })
        const sent = log.findLast((e) => e.dir === 'out' && e.msg.type === 'render')
        if (sent === undefined) return null
        return log.find((e) => e.i > sent.i && e.dir === 'in' && e.msg.type === 'rendered' && e.msg.seq === sent.msg.seq)?.msg
      },
      { timeoutMs, what: 'the preview to report rendered' },
    )
  }

  // ── 導覽 ──

  async function goto(url) {
    const before = loadCount
    const { errorText } = await cdp.send('Page.navigate', { url }, mainSession)
    if (errorText) throw new Error(`navigation to ${url} failed: ${errorText}`)
    await waitFor(() => loadCount > before, { timeoutMs: 30000, what: `load event of ${url}` })
  }

  async function settle(wait) {
    if (wait === 'none') return null
    if (wait === 'rendered') return waitForRendered()
    return waitFor(preview, { what: 'the preview iframe execution context' })
  }

  /** 每個建立過的 iframe 都必須恰好套用一次每項要求的改寫。 */
  async function assertHarnessApplied() {
    const requested = Object.keys(flags).filter((k) => flags[k])
    if (requested.length === 0) return
    const edits = await evaluate(() => window.__e2e.edits)
    const ok = edits.length > 0 && edits.every((list) => requested.every((name) => list.some((e) => e.name === name && e.matches === 1)))
    if (!ok) throw new Error(`harness ${requested.join('+')} did not apply exactly once per iframe: ${JSON.stringify(edits)}`)
  }

  const defaultWait = flags.allowSameOrigin ? 'preview' : 'rendered'

  /**
   * 開啟工具頁。`wait`：`'rendered'`（預設；回傳首渲的 rendered 訊息）、`'preview'`（只等
   * iframe 執行環境；`allowSameOrigin` 時的預設，因為預覽會拒絕開機）、`'none'`。
   */
  async function open({ wait = defaultWait } = {}) {
    await goto(site.toolUrl)
    const result = await settle(wait)
    if (wait !== 'none') await assertHarnessApplied()
    return result
  }

  async function reload({ wait = defaultWait } = {}) {
    const before = loadCount
    await cdp.send('Page.reload', { ignoreCache: true }, mainSession)
    await waitFor(() => loadCount > before, { timeoutMs: 30000, what: 'load event after reload' })
    return settle(wait)
  }

  /** 在同源空白頁寫入 localStorage（值為 null 即刪除）；之後呼叫 `open()` 才進入工具頁。 */
  async function seedStorage(entries) {
    await goto(site.blankUrl)
    await evaluate((all) => {
      for (const [key, value] of Object.entries(all)) {
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value)
      }
    }, entries)
  }

  // ── 真實輸入（一律送 page session，由瀏覽器依座標／焦點分派到子 frame）──

  async function mouseClick({ x, y }, { button = 'left', modifiers = [], clickCount = 1 } = {}) {
    const base = { x, y, button, clickCount, modifiers: modifierMask(modifiers) }
    await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: BUTTON_BITS[button] }, mainSession)
    await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }, mainSession)
  }

  /** 把元素捲入視野，回傳其可見部分中心（見 `visibleCenter`）在**主頁 viewport** 的座標。 */
  async function pointOf(target, { frame = 'main' } = {}) {
    const el = targetExpr(target)
    const found = await evaluateInFrame(frame, `(() => {
      const el = ${el};
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return true;
    })()`)
    if (!found) throw new Error(`element not found in ${frame} frame: ${targetName(target)}`)
    // 捲動之後版面仍可能長高（剛展開的 operation），把元素推出 frame 自己的視野：此時重新捲入。
    // 主頁座標看不出這件事——預覽的下緣可能還在主頁視野內。
    const locate = async () => {
      const inner = await evaluateInFrame(frame, `(() => {
        const el = ${el};
        const center = (${visibleCenter})(el);
        if (center === null || (center.y >= 0 && center.y < innerHeight)) return center;
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        return (${visibleCenter})(el);
      })()`)
      if (inner === null) throw new Error(`element has no visible box: ${targetName(target)}`)
      if (frame === 'main') return inner
      const outer = await evaluate((selector) => {
        const iframe = document.querySelector(selector)
        const r = iframe.getBoundingClientRect()
        return { x: r.left + iframe.clientLeft, y: r.top + iframe.clientTop }
      }, PREVIEW_IFRAME)
      return { x: outer.x + inner.x, y: outer.y + inner.y }
    }
    // 子 frame 的捲動會非同步傳到主頁，所以等座標連續三次相同才採用。
    const stable = async () => {
      let last = null
      let same = 0
      return waitFor(
        async () => {
          const point = await locate()
          same = last !== null && last.x === point.x && last.y === point.y ? same + 1 : 0
          last = point
          return same >= 2 ? point : null
        },
        { timeoutMs: 5000, what: `a stable position of ${targetName(target)}` },
      )
    }
    let point = await stable()
    const view = await evaluate(() => ({ width: innerWidth, height: innerHeight }))
    if (point.y < 0 || point.y >= view.height) {
      await evaluate((dy) => window.scrollBy({ top: dy, behavior: 'instant' }), point.y - view.height / 2)
      point = await stable()
    }
    if (point.x < 0 || point.y < 0 || point.x >= view.width || point.y >= view.height) {
      throw new Error(`${targetName(target)} is outside the viewport at ${JSON.stringify(point)}`)
    }
    return point
  }

  /**
   * 把滑鼠移到元素上並等 `:hover` 成立——證明該座標的輸入確實會分派到這個元素（含跨行程
   * 的 iframe），取代固定等待；被其他元素蓋住時會在這裡失敗。
   */
  async function hover(target, { frame = 'main' } = {}) {
    const point = await pointOf(target, { frame })
    let nudge = 0
    await waitFor(
      async () => {
        nudge = nudge === 0 ? 1 : 0
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x + nudge, y: point.y }, mainSession)
        return evaluateInFrame(frame, `${targetExpr(target)}?.matches(':hover') === true`)
      },
      { timeoutMs: 5000, what: `${targetName(target)} to receive the pointer at ${JSON.stringify(point)} (covered?)` },
    )
    return point
  }

  /** 真滑鼠點擊主頁元素。選項：`button`（left／middle／right）、`modifiers`（如 `['Control']`）、`clickCount`。 */
  async function click(target, options = {}) {
    await mouseClick(await hover(target), options)
  }
  /** 真滑鼠點擊預覽 iframe 內的元素。產品只接受焦點在預覽內的開連結請求，程式點擊會被拒絕。 */
  async function clickInPreview(target, options = {}) {
    await mouseClick(await hover(target, { frame: 'preview' }), options)
  }

  /** 真鍵盤按鍵，送到目前焦點（可在 iframe 內）：`'Tab'`、`'Shift+Tab'`、`'Control+a'`、`'x'`。 */
  async function press(combo) {
    const { key, code, vk, text, modifiers } = parseKeyCombo(combo)
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }
    const down = text === undefined ? { type: 'rawKeyDown' } : { type: 'keyDown', text, unmodifiedText: text }
    await cdp.send('Input.dispatchKeyEvent', { ...base, ...down }, mainSession)
    await cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' }, mainSession)
  }
  /** 在目前焦點插入文字（等同輸入法送字）。 */
  const typeText = (text) => cdp.send('Input.insertText', { text }, mainSession)

  // ── 編輯器與檔案 ──

  /** 編輯器全文；CM6 只把可見行放進 DOM，不能用 textContent。 */
  const editorText = () => evaluate(`${EDITOR_VIEW_EXPR}.state.doc.toString()`)
  const editorLength = () => evaluate(`${EDITOR_VIEW_EXPR}.state.doc.length`)

  /** 以焦點＋Ctrl+A 選取編輯器全文。 */
  async function selectAllInEditor() {
    await evaluate(() => document.querySelector('.cm-content').focus())
    await press('Control+a')
    await waitFor(
      () => evaluate(`(() => { const s = ${EDITOR_VIEW_EXPR}.state; return s.selection.main.from === 0 && s.selection.main.to === s.doc.length; })()`),
      { timeoutMs: 5000, what: 'the whole editor document to be selected' },
    )
  }

  /**
   * 在編輯器目前選取處貼上。以合成的 paste 事件帶 DataTransfer 進入 CM6 的貼上流程（長度
   * 上限照常生效），不碰系統剪貼簿。
   */
  const pasteInEditor = (text) =>
    evaluate((value) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', value)
      const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
      document.querySelector('.cm-content').dispatchEvent(event)
    }, text)

  /** 取代編輯器全文（全選＋貼上）。不檢查結果：超過上限時產品本來就會拒絕。 */
  async function setEditorText(text) {
    await selectAllInEditor()
    await pasteInEditor(text)
  }

  /** 取代全文並等預覽渲染完成，回傳 `rendered` 訊息。內容必須可渲染，否則逾時。 */
  async function renderSpec(text, { timeoutMs } = {}) {
    const from = await bridgeCursor()
    await setEditorText(text)
    return waitForRendered({ from, timeoutMs })
  }

  /** 以檔案選擇器上傳；`file` 為既有檔案路徑或 `{ name, content }`（寫入本案暫存目錄）。 */
  async function uploadFile(file) {
    const objectId = await objectIdOf(`document.getElementById('file-input')`)
    if (objectId === null) throw new Error('#file-input not found')
    await cdp.send('DOM.setFileInputFiles', { files: [browser.materialize(file)], objectId }, mainSession)
  }

  /** 從作業系統拖入檔案並放在 `at`（預設編輯區）；`files` 為單一檔案或陣列，格式同 `uploadFile`。 */
  async function dropFiles(files, { at = '.cm-content' } = {}) {
    const paths = [files].flat().map((f) => browser.materialize(f))
    const point = await pointOf(at)
    const data = { items: [], files: paths, dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', { type, ...point, data }, mainSession)
    }
  }

  // ── 證據 ──

  /** 本頁 CDP 請求。`frame`：`'main'`／`'preview'`／省略為全部；預設排除已知雜訊。 */
  const cdpRequests = ({ frame = null, includeNoise = false } = {}) =>
    [...requests.values()].filter((r) => (frame === null || r.frame === frame) && (includeNoise || !r.noise))

  /**
   * 預覽 iframe 嘗試載入過的所有 URL（去重）`{ url, blocked }[]`，供精確白名單斷言。合併
   * CDP 與 iframe 自己的 Resource Timing，後者不受 `Network.enable` 競態影響。含 `data:`
   * 圖示。被 CSP 擋下的嘗試也會列出並標 `blocked: true`；只有 CDP 明確回報全數被擋才算，
   * 其餘一律視為已送出。
   */
  async function previewUrls() {
    const timing = await evaluateInPreview(() => performance.getEntriesByType('resource').map((e) => e.name))
    const seen = cdpRequests({ frame: 'preview' })
    return [...new Set([...seen.map((r) => r.url), ...timing])].map((url) => {
      const same = seen.filter((r) => r.url === url)
      return { url, blocked: same.length > 0 && same.every((r) => r.blockedReason !== null) }
    })
  }

  /** 目前預覽 iframe 內的 securitypolicyviolation：`{ directive, blockedURI, sample }[]`（iframe 重建即清空）。 */
  const previewViolations = () => evaluateInPreview(() => window.__e2eViolations ?? [])

  /**
   * 強制導航預覽 iframe（產品應偵測第二次 load 並拆除重建）。由 iframe 自己的執行環境發起，
   * 兩種行程模式皆適用。
   */
  const navigatePreview = (url) =>
    evaluateInPreview((href) => {
      setTimeout(() => {
        location.href = href
      }, 0)
    }, url)

  async function close() {
    unsubscribe()
    await cdp.send('Target.closeTarget', { targetId })
  }

  /** 失敗時的摘要；頁面已不可用也不擲錯。 */
  async function diagnostics() {
    const safely = async (fn) => {
      try {
        return await fn()
      } catch (err) {
        return `(${err.message})`
      }
    }
    return {
      url: await safely(() => evaluate('location.href')),
      alert: await safely(() => evaluate(`document.getElementById('alert')?.textContent`)),
      preview: await safely(async () => (await preview())?.mode ?? null),
      bridge: await safely(async () => (await bridgeLog()).slice(-12)),
      cspIssues: cspIssues.slice(-10),
      exceptions: exceptions.filter((e) => !e.noise).slice(-10),
    }
  }

  return {
    targetId,
    sessionId: mainSession,
    browser,
    open,
    goto,
    reload,
    seedStorage,
    close,
    /** 切到前景（多分頁時鍵盤焦點用）。 */
    bringToFront: () => cdp.send('Page.bringToFront', {}, mainSession),
    evaluate,
    evaluateWithGesture,
    preview,
    evaluateInPreview,
    bridgeLog,
    bridgeCursor,
    waitForRendered,
    pointOf,
    hover,
    click,
    clickInPreview,
    mouseClick,
    press,
    typeText,
    editorText,
    editorLength,
    selectAllInEditor,
    pasteInEditor,
    setEditorText,
    renderSpec,
    uploadFile,
    dropFiles,
    navigatePreview,
    cdpRequests,
    previewUrls,
    previewViolations,
    assertHarnessApplied,
    /**
     * Audits 回報的 CSP 違規 `{ t, session, directive, blockedURL }[]`；`connect-src` 阻擋只
     * 在這裡看得到。事件不帶 frameId，所以只有 `oopif` 模式能以 `session` 區分主頁與預覽；
     * 同行程時兩者都是 `'main'`，要歸屬請用 `previewViolations()`。
     */
    cspIssues,
    /** 未捕捉例外 `{ where, url, text, noise }[]`。 */
    exceptions,
    /** console 與瀏覽器 log `{ where, level, text }[]`。 */
    consoleMessages,
    diagnostics,
  }
}

// ── 瀏覽器 ─────────────────────────────────────────────────────────────

/** Edge 把實際除錯埠寫進 profile 的 `DevToolsActivePort`，因此不必自選埠、也不會連到別人的。 */
async function readDevToolsEndpoint(proc, userDataDir) {
  const file = join(userDataDir, 'DevToolsActivePort')
  return waitFor(
    () => {
      if (!existsSync(file)) return null
      const [port, path] = readFileSync(file, 'utf8').trim().split(/\r?\n/)
      return port && path ? `ws://127.0.0.1:${port}${path}` : null
    },
    { timeoutMs: 20000, intervalMs: 100, what: `DevToolsActivePort of browser pid ${proc.pid} (exit code ${proc.exitCode})` },
  )
}

/**
 * 啟動一個全新 profile 的瀏覽器，所有非 localhost 流量導向 `sink`。
 *
 * - `workDir`：本案暫存目錄（profile／downloads／files 都在其下；由呼叫端刪除）。
 * - `isolateSandboxedIframes: false` → 預覽 iframe 與主頁同行程（未經驗證，見檔頭）。
 */
export async function startBrowser({ browserPath, workDir, site, sink, headless = true, isolateSandboxedIframes = true, viewport = DEFAULT_VIEWPORT }) {
  const userDataDir = join(workDir, 'profile')
  const downloadDir = join(workDir, 'downloads')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(downloadDir, { recursive: true })
  const disabledFeatures = ['CalculateNativeWinOcclusion', ...(isolateSandboxedIframes ? [] : ['IsolateSandboxedIframes'])]
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--host-resolver-rules=MAP * 127.0.0.1:${sink.port}, EXCLUDE localhost`,
    // 系統 proxy 會讓請求繞過 host-resolver-rules，也就繞過 sink。
    '--no-proxy-server',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-pings',
    '--disable-gpu',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    `--disable-features=${disabledFeatures.join(',')}`,
    ...(headless ? ['--headless=new'] : ['--window-position=2400,50', `--window-size=${viewport.width},${viewport.height}`]),
    'about:blank',
  ]
  const proc = trackProcess(spawn(browserPath, args, { stdio: 'ignore' }))
  const exited = new Promise((ok) => proc.once('exit', ok))
  let cdp = null
  let closing = null

  const close = () => {
    closing ??= (async () => {
      // 先請瀏覽器自行結束（輔助行程才會一起退出），不理會才強制終止。
      if (cdp !== null) await cdp.send('Browser.close', {}, undefined, 3000).catch(() => {})
      await Promise.race([exited, delay(3000, undefined, { ref: false })])
      if (proc.exitCode === null) killProcessTree(proc.pid)
      cdp?.close()
    })()
    return closing
  }

  try {
    await new Promise((ok, fail) => {
      proc.once('spawn', ok)
      proc.once('error', fail)
    })
    cdp = await connectCdp(await readDevToolsEndpoint(proc, userDataDir))

    /** targetId → 最新的 TargetInfo（只收分頁）。 */
    const pageTargets = new Map()
    const downloads = new Map()
    cdp.on(({ method, params }) => {
      if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
        if (params.targetInfo.type === 'page') pageTargets.set(params.targetInfo.targetId, params.targetInfo)
      } else if (method === 'Target.targetDestroyed') {
        pageTargets.delete(params.targetId)
      } else if (method === 'Browser.downloadWillBegin') {
        downloads.set(params.guid, { url: params.url, filename: params.suggestedFilename, state: 'inProgress' })
      } else if (method === 'Browser.downloadProgress') {
        const entry = downloads.get(params.guid)
        if (entry !== undefined) entry.state = params.state
      }
    })
    await cdp.send('Target.setDiscoverTargets', { discover: true })
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloadDir, eventsEnabled: true })
    const { product } = await cdp.send('Browser.getVersion')

    let fileCount = 0
    const pages = []
    const browser = {
      pid: proc.pid,
      version: product,
      cdp,
      site,
      sink,
      /** 本瀏覽器建立過的頁面物件。 */
      pages,
      close,

      /** 檔案路徑原樣傳回；`{ name, content }` 寫入本案暫存目錄後回傳路徑（檔名保持不變）。 */
      materialize(file) {
        if (typeof file === 'string') return resolve(file)
        if (basename(file.name) !== file.name) throw new Error(`file name must not contain a path: ${file.name}`)
        const path = join(workDir, 'files', String(++fileCount), file.name)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, file.content)
        return path
      },

      /** 同一 profile 開新分頁（共用 localStorage，不自動導覽）；選項 `harness`、`viewport`。 */
      async newPage(options = {}) {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
        return browser.attach(targetId, options)
      },

      /**
       * 附掛到既有分頁（例如產品以 window.open 開出的）。導覽中的新分頁必須給 `url`：先等它提交
       * 到該網址才附掛，否則高負載時附掛會撞上第一次導覽，CDP 指令從此沒有回應。網址不符或
       * 分頁消失即逾時失敗。
       */
      async attach(targetId, { url = null, ...options } = {}) {
        if (url !== null) {
          await waitFor(
            () => {
              const seen = pageTargets.get(targetId)?.url
              if (seen === url) return true
              throw new Error(seen === undefined ? 'the tab is gone' : `its URL is ${JSON.stringify(seen)}`)
            },
            { what: `the new tab to load ${url}` },
          )
        }
        const page = await attachPage(browser, { viewport, ...options, targetId })
        pages.push(page)
        return page
      },

      /**
       * 執行 `action`，再等 `settleMs`，回傳期間新開且仍存在的分頁 TargetInfo[]。「不開分頁」
       * 的斷言也用這支：空陣列。
       */
      async captureNewPages(action, { settleMs = 1000 } = {}) {
        const before = new Set(pageTargets.keys())
        await action()
        await delay(settleMs)
        return [...pageTargets.values()].filter((t) => !before.has(t.targetId))
      },

      /** 執行 `action` 並等它觸發的下載完成，回傳 `{ filename, url, buffer, text }`。 */
      async captureDownload(action, { timeoutMs = 20000 } = {}) {
        const before = new Set(downloads.keys())
        await action()
        const [guid, entry] = await waitFor(
          () => [...downloads].find(([id, d]) => !before.has(id) && d.state !== 'inProgress'),
          { timeoutMs, what: 'a download to finish' },
        )
        if (entry.state !== 'completed') throw new Error(`download ${entry.filename} ended as ${entry.state}`)
        const buffer = readFileSync(join(downloadDir, guid))
        return { filename: entry.filename, url: entry.url, buffer, text: buffer.toString('utf8') }
      },
    }
    return browser
  } catch (err) {
    await close()
    throw err
  }
}
