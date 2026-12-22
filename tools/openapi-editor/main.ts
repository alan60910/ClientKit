// (internal design doc)：頁面入口。主題模組於任何渲染前 import——<head> 的 inline
// script 已在解析階段套用 data-theme（防 FOUC），這裡只接上 toggle 鈕的 wiring 與
// aria-pressed 同步（同 tools/_probe/main.ts）。工具功能由 app.ts 的 `boot` 接線（編輯器、
// 閘口、解析、狀態、下載；T2.6 草稿經 `drafts` dep）；預覽 iframe 經 `bridge` dep 接上（T3.6）。
import { initThemeSync, initThemeToggle } from '../../src/theme.js'
import { boot, wireSiteTheme, type App } from './app.js'
import { createPreviewBridge } from './bridge.js'
import { createDraftStore, type StorageLike } from './storage.js'

import '../../src/style.css'
import './style.css'

const themeToggle = document.querySelector<HTMLButtonElement>('.theme-toggle')

// 主題切換鈕 wiring：本頁沒有其他「渲染」步驟先於此執行（見上方 import 註解）。
initThemeToggle(themeToggle as HTMLButtonElement)
// OS 偏好變更／其他分頁 storage 事件即時同步 toggle 鈕。
initThemeSync(themeToggle as HTMLButtonElement)

// 取得 localStorage 本身就可能擲錯（存取被拒）：失敗時傳 null，storage.ts 一律 fail-open。
let storage: StorageLike | null = null
try {
  storage = window.localStorage
} catch {
  storage = null
}

// 預覽 bridge（T3.5）：`open-link` 已在 bridge 端過 `validateExternalUrl`，交給 `App.openLink`
// 決定是否開窗（使用者啟動＋焦點在預覽 iframe＋節流）並在通過手勢門檻時更新後備列——在 port
// 訊息處理中同步呼叫。焦點判斷由 bridge 的 `isPreviewFocused` 經 `boot` 接上（review r3 🟡-1）。
let app: App | null = null
const preview = createPreviewBridge({
  onOpenLink: (href) => {
    app?.openLink(href)
  },
})

app = boot({
  document,
  window,
  drafts: createDraftStore(storage),
  // Vite 以此字面形式辨識 Worker 入口，把 parse.worker.ts（含 yaml 解析器）打包成獨立 chunk。
  createWorker: () => new Worker(new URL('./parse.worker.ts', import.meta.url), { type: 'module' }),
  bridge: preview.factory,
  isPreviewFocused: () => preview.isPreviewFocused(),
})

// 站台主題 → 預覽（R10）：必須在 initThemeToggle／initThemeSync 之後（listener 順序，見 app.ts）。
wireSiteTheme({ window, document, toggle: themeToggle, setTheme: (mode) => preview.setTheme(mode) })
