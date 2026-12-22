// @vitest-environment jsdom
/**
 * (internal design doc) T2.1（PLAN.md r4〈版面〉〈主頁狀態模型〉R6／R8／G8／U7）：
 * index.html／style.css 的靜態骨架契約——只剖析 HTML／CSS 原始文字，不 import main.ts
 * （比照 tools/room-layout-planner/page.dom.test.ts；主題 wiring 由 src/theme.ts 自身測試把關）。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import { APP_STRINGS } from './present.js'
import { BODY_HTML, RAW_HTML } from './test-support.js'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const STYLE_CSS = readFileSync(path.resolve(DIR, 'style.css'), 'utf-8')

function parseDoc(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

const DOC = parseDoc(RAW_HTML)

beforeEach(() => {
  document.body.innerHTML = BODY_HTML
})

describe('頁面骨架（SPEC 工具頁骨架／G8）', () => {
  it('<html lang="zh-Hant">', () => {
    expect(DOC.documentElement.getAttribute('lang')).toBe('zh-Hant')
  })

  it('<title> 描述性且含 ClientKit；meta description 非空', () => {
    expect(DOC.title).toBe('OpenAPI（Swagger）編輯預覽器｜ClientKit')
    const desc = DOC.querySelector('meta[name="description"]')?.getAttribute('content') ?? ''
    expect(desc).toContain('OpenAPI')
    expect(desc.length).toBeGreaterThan(20)
  })

  it('header 含返回入口連結、單一 h1、主題切換鈕（aria-pressed 起始 false）', () => {
    const back = document.querySelector('header a[href="../../"]')
    expect(back?.textContent).toContain('返回 ClientKit')
    expect(document.querySelectorAll('h1')).toHaveLength(1)
    expect(document.querySelector('h1')?.textContent).toBe('OpenAPI（Swagger）編輯預覽器')
    const toggle = document.querySelector('header button.theme-toggle')
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('type')).toBe('button')
    expect(toggle!.getAttribute('aria-pressed')).toBe('false')
  })

  it('<main> 存在且唯一', () => {
    expect(document.querySelectorAll('main')).toHaveLength(1)
  })

  it('footer 與範本 tools/_probe 相同（隱私句＋作者／GitHub／授權連結）', () => {
    const probe = parseDoc(readFileSync(path.resolve(DIR, '../_probe/index.html'), 'utf-8'))
    const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()
    expect(norm(document.querySelector('footer')?.innerHTML)).toBe(norm(probe.querySelector('footer')?.innerHTML))
    expect(norm(document.querySelector('footer p')?.textContent)).toBe(
      'ClientKit — 所有處理皆於瀏覽器端完成，不會上傳任何資料。',
    )
  })

  it('main.ts 以 module script 載入', () => {
    expect(DOC.querySelector('script[type="module"][src="./main.ts"]')).not.toBeNull()
  })
})

describe('主題 FOUC 防護：inline <script>／<style> 與其他工具頁 byte-identical', () => {
  function headInline(doc: Document): { scripts: string[]; styles: string[] } {
    return {
      scripts: Array.from(doc.head.querySelectorAll('script:not([src])')).map((s) => s.textContent ?? ''),
      styles: Array.from(doc.head.querySelectorAll('style')).map((s) => s.textContent ?? ''),
    }
  }

  // 比對對象＝範本 _probe 與既有工具頁中原文 byte-identical 的四頁（room-layout-planner 的
  // <style> 少一行註解，非本頁比對對象）。
  it.each(['_probe', 'apng-to-gif', 'gif-editor', 'video-converter', 'statusline-builder'])('與 tools/%s 相同', (slug) => {
    const other = parseDoc(readFileSync(path.resolve(DIR, `../${slug}/index.html`), 'utf-8'))
    const mine = headInline(DOC)
    expect(mine.scripts).toHaveLength(1)
    expect(mine.styles).toHaveLength(1)
    expect(mine).toEqual(headInline(other))
  })

  it('含 <meta name="color-scheme" content="light dark">', () => {
    expect(DOC.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('light dark')
  })
})

describe('常駐播報通道（SPEC：live region 常駐 a11y tree；PLAN〈主頁狀態模型〉）', () => {
  it('#live-status：role=status、aria-live=polite，靜態存在、未 hidden', () => {
    const el = document.getElementById('live-status')
    expect(el).not.toBeNull()
    expect(el!.getAttribute('role')).toBe('status')
    expect(el!.getAttribute('aria-live')).toBe('polite')
    expect(el!.hasAttribute('hidden')).toBe(false)
    expect(el!.getAttribute('aria-hidden')).toBeNull()
  })

  it('#alert：role=alert，靜態存在、未 hidden', () => {
    const el = document.getElementById('alert')
    expect(el).not.toBeNull()
    expect(el!.getAttribute('role')).toBe('alert')
    expect(el!.hasAttribute('hidden')).toBe(false)
    expect(el!.getAttribute('aria-hidden')).toBeNull()
  })

  it('兩者皆在 <main> 內、且不在任何 hidden 祖先之下', () => {
    for (const id of ['live-status', 'alert']) {
      const el = document.getElementById(id)!
      expect(el.closest('main')).not.toBeNull()
      expect(el.closest('[hidden], [aria-hidden="true"]')).toBeNull()
    }
  })
})

describe('工具列', () => {
  it('上傳：原生 file input 留在 Tab 序（非 hidden、非 disabled、無負 tabindex），accept 白名單', () => {
    const input = document.getElementById('file-input') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.type).toBe('file')
    expect(input.hasAttribute('hidden')).toBe(false)
    expect(input.disabled).toBe(false)
    expect(input.tabIndex).toBeGreaterThanOrEqual(0)
    expect(input.getAttribute('style')).toBeNull()
    expect(input.closest('[hidden], [aria-hidden="true"]')).toBeNull()
    expect(input.getAttribute('accept')).toBe('.yaml,.yml,.json,application/json,application/yaml,text/yaml')
    // 可聚焦：jsdom 無 layout，但 focus() 對 display:none 以外的可聚焦元素生效
    input.focus()
    expect(document.activeElement).toBe(input)
  })

  it('上傳 label 以 for 關聯 file input，且緊接其後（焦點框 `#file-input:focus-visible + label`）', () => {
    const input = document.getElementById('file-input')!
    const label = input.nextElementSibling
    expect(label?.tagName).toBe('LABEL')
    expect(label!.getAttribute('for')).toBe('file-input')
    expect(label!.textContent?.trim()).toBe('上傳')
    expect(STYLE_CSS).toMatch(/#file-input:focus-visible \+ label/)
  })

  it('.sr-only（file input 與 live region 使用）不以 display:none／visibility:hidden 隱藏', () => {
    const match = /\.sr-only\s*\{([^}]*)\}/.exec(STYLE_CSS)
    expect(match).not.toBeNull()
    const body = match![1]!
    expect(body).not.toMatch(/display\s*:\s*none/)
    expect(body).not.toMatch(/visibility\s*:\s*hidden/)
    expect(document.getElementById('file-input')!.classList.contains('sr-only')).toBe(true)
  })

  it.each([
    ['download-yaml', '下載 YAML'],
    ['download-json', '下載 JSON'],
    ['load-sample', '載入範例'],
    ['clear-button', '清空'],
  ])('#%s 為 type=button，文字「%s」', (id, text) => {
    const btn = document.getElementById(id)
    expect(btn?.tagName).toBe('BUTTON')
    expect(btn!.getAttribute('type')).toBe('button')
    expect(btn!.textContent?.trim()).toBe(text)
  })

  it('自動存檔開關：checkbox 預設開（R6），label[for] 關聯，aria-describedby 指向常駐告知句', () => {
    const toggle = document.getElementById('autosave-toggle') as HTMLInputElement
    expect(toggle.type).toBe('checkbox')
    expect(toggle.checked).toBe(true)
    expect(document.querySelector('label[for="autosave-toggle"]')).not.toBeNull()
    expect(toggle.getAttribute('aria-describedby')).toBe('autosave-disclosure')
  })

  it('R6 告知句常駐可見（非 hidden）', () => {
    const note = document.getElementById('autosave-disclosure')!
    expect(note.textContent?.trim()).toBe('草稿存在本機瀏覽器、與同網域其他頁面共用儲存空間。')
    expect(note.closest('[hidden], [aria-hidden="true"]')).toBeNull()
  })
})

describe('兩欄版面（PLAN〈版面〉／R8）', () => {
  it('DOM 序：編輯器在預覽之前（行動版堆疊＝編輯器在上；桌面左編輯右預覽）', () => {
    const editor = document.getElementById('editor-section')!
    const preview = document.getElementById('preview-section')!
    expect(editor.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(editor.parentElement).toBe(preview.parentElement)
    expect(editor.parentElement!.classList.contains('oae-columns')).toBe(true)
  })

  it('錯誤清單位於編輯欄內、編輯器掛載點之後；以 <details> 可收合', () => {
    const editor = document.getElementById('editor-section')!
    const host = document.getElementById('editor-host')!
    const errors = document.getElementById('error-list-section')!
    expect(editor.contains(host)).toBe(true)
    expect(editor.contains(errors)).toBe(true)
    expect(host.compareDocumentPosition(errors) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(errors.querySelector('details > summary')).not.toBeNull()
  })

  it('iframe 容器 #preview-frame-host 在預覽欄內（M3 掛 iframe；斷點切換不得移動此節點）', () => {
    const host = document.getElementById('preview-frame-host')!
    expect(document.getElementById('preview-section')!.contains(host)).toBe(true)
  })

  it('CSS：≥1100px 兩欄、預覽約 55%；不使用 order（版面只靠 grid，不搬節點）', () => {
    expect(STYLE_CSS).toMatch(/@media \(min-width: 1100px\)/)
    expect(STYLE_CSS).toMatch(/grid-template-columns:\s*minmax\(0,\s*45fr\)\s+minmax\(0,\s*55fr\)/)
    expect(STYLE_CSS).not.toMatch(/(^|[\s;{])order\s*:/)
  })
})

describe('data-testid 錨點（後續任務與 e2e 驅動用）', () => {
  const TESTIDS = [
    'skip-to-toolbar',
    'skip-to-editor',
    'skip-to-errors',
    'skip-to-preview',
    'live-status',
    'alert',
    'toolbar',
    'file-input',
    'upload-label',
    'download-yaml',
    'download-json',
    'load-sample',
    'clear-button',
    'autosave-toggle',
    'autosave-disclosure',
    'status-bar',
    'editor-section',
    'editor-host',
    'error-list-section',
    'error-list-details',
    'error-list-summary',
    'error-count',
    'error-list-empty',
    'error-list',
    'preview-section',
    'preview-badge',
    'preview-manual-button',
    'preview-frame-host',
    'preview-placeholder',
  ]

  it.each(TESTIDS)('[data-testid="%s"] 恰有一個', (id) => {
    expect(document.querySelectorAll(`[data-testid="${id}"]`)).toHaveLength(1)
  })

  it('所有 data-testid 互不重複', () => {
    const all = Array.from(document.querySelectorAll('[data-testid]')).map((el) => el.getAttribute('data-testid'))
    expect(new Set(all).size).toBe(all.length)
  })

  it('所有 id 互不重複', () => {
    const all = Array.from(document.querySelectorAll('[id]')).map((el) => el.id)
    expect(new Set(all).size).toBe(all.length)
  })
})

describe('預覽佔位文字（T3.6）', () => {
  it('靜態原文＝APP_STRINGS.previewLoading（view.ts 平時寫回同一字串）；不再是 M2 的「將於後續版本啟用」', () => {
    const p = document.getElementById('preview-placeholder')
    expect(p?.textContent).toBe(APP_STRINGS.previewLoading)
    expect(RAW_HTML).not.toContain('將於後續版本啟用')
  })
})

describe('skip-nav：四條落點（PLAN〈版面〉）', () => {
  const SKIP_TARGETS = ['#toolbar-section', '#editor-section', '#error-list-section', '#preview-section']

  it('nav.skip-nav 內恰有 4 條 .skip-link，依序為工具列／編輯器／錯誤清單／預覽', () => {
    const hrefs = Array.from(document.querySelectorAll('nav.skip-nav .skip-link')).map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(SKIP_TARGETS)
  })

  it.each(SKIP_TARGETS)('%s 存在、帶 accessible name、tabindex="-1"', (href) => {
    const target = document.querySelector(href)
    expect(target, `${href} 應存在`).not.toBeNull()
    expect(target!.hasAttribute('aria-label') || target!.hasAttribute('aria-labelledby')).toBe(true)
    expect(target!.getAttribute('tabindex')).toBe('-1')
  })
})

/*
 * ---- skip 落點快照謂詞（複製自 tools/statusline-builder/skip-nav.dom.test.ts）----
 *
 * 來源：tools/statusline-builder/skip-nav.dom.test.ts「MAGI code review 🟡-9 修法」節的
 * `SECTION_UNIT_SELECTOR`／`TRANSPARENT_LAYOUT_WRAPPERS`／`NOT_A_TOP_LEVEL_SECTION_SELECTOR`／
 * `describeUnit`／`enumerateTopLevelSections`／`skipLinkTargets`／`uncoveredTopLevelSections`，
 * 函式本體逐字複製（PLAN〈版面〉：複製並註明來源，抽共用留 BACKLOG）。口徑與 SPEC.md
 * Conventions「skip 落點快照謂詞」同語意。本頁僅改兩個常數：
 *   - `TRANSPARENT_LAYOUT_WRAPPERS`：本頁兩欄 wrapper `.oae-columns`
 *   - `TOP_LEVEL_SECTION_SNAPSHOT`：本頁快照
 */
const SECTION_UNIT_SELECTOR =
  'section[aria-label], section[aria-labelledby], [role="region"][aria-label], [role="region"][aria-labelledby]'
const TRANSPARENT_LAYOUT_WRAPPERS = ['.oae-columns'] as const
const NOT_A_TOP_LEVEL_SECTION_SELECTOR = '[hidden], [aria-hidden="true"], dialog'

/** 本頁頂層分區快照：工具列／編輯欄（含錯誤清單）／預覽欄。 */
const TOP_LEVEL_SECTION_SNAPSHOT = ['#toolbar-section', '#editor-section', '#preview-section']

/** 分區識別子（僅供斷言訊息與快照比對可讀性，非行為依據）。 */
function describeUnit(el: Element): string {
  if (el.id.length > 0) return `#${el.id}`
  const [firstClass] = el.className.split(/\s+/).filter((token) => token.length > 0)
  return firstClass === undefined ? el.tagName.toLowerCase() : `.${firstClass}`
}

/** 依上方口徑機械枚舉 `<main>` 內的頂層分區（依 DOM 序）。 */
function enumerateTopLevelSections(): Element[] {
  const main = document.querySelector('main')
  if (main === null) throw new Error('缺少 <main>')

  const candidates: Element[] = []
  for (const child of Array.from(main.children)) {
    if (TRANSPARENT_LAYOUT_WRAPPERS.some((selector) => child.matches(selector))) {
      candidates.push(...Array.from(child.children))
    } else {
      candidates.push(child)
    }
  }

  return candidates.filter((el) => {
    if (el.matches(NOT_A_TOP_LEVEL_SECTION_SELECTOR)) return false
    return el.matches(SECTION_UNIT_SELECTOR) || el.querySelector(SECTION_UNIT_SELECTOR) !== null
  })
}

/** skip-nav 連結的 href 各自解析到的節點（解析不到者為上方反向斷言的職責，此處略過）。 */
function skipLinkTargets(): Element[] {
  return Array.from(document.querySelectorAll('nav.skip-nav .skip-link'))
    .map((link) => link.getAttribute('href'))
    .filter((href): href is string => href !== null && href.startsWith('#') && href.length > 1)
    .map((href) => document.querySelector(href))
    .filter((el): el is Element => el !== null)
}

/** 沒有任何 skip 落點覆蓋的頂層分區（謂詞本體；空陣列＝規約成立）。 */
function uncoveredTopLevelSections(): Element[] {
  const targets = skipLinkTargets()
  return enumerateTopLevelSections().filter(
    (unit) => !targets.some((target) => unit === target || unit.contains(target)),
  )
}

describe('skip 落點快照謂詞：<main> 內每個頂層分區皆有對應 skip 落點（謂詞複製自 statusline-builder）', () => {
  it('現行快照＝工具列／編輯欄／預覽欄，且逐一被 skip 落點覆蓋', () => {
    const units = enumerateTopLevelSections()
    // 防恆真：枚舉為空時「逐一覆蓋」會恆綠。
    expect(units.length).toBeGreaterThan(0)
    expect(units.map(describeUnit)).toEqual(TOP_LEVEL_SECTION_SNAPSHOT)
    expect(uncoveredTopLevelSections().map(describeUnit)).toEqual([])
  })

  it.each([
    ['<main> 直接子節點（新分區）', 'main'],
    ['兩欄 wrapper 內（新增第三欄；驗 wrapper 透明規則）', '.oae-columns'],
  ])('謂詞敏感度（負向控制）：於 %s 注入一個無對應 skip 落點的分區 → 謂詞必紅', (_label, parentSelector) => {
    const parent = document.querySelector(parentSelector)
    expect(parent, `${parentSelector} 應存在`).not.toBeNull()

    const injected = document.createElement('section')
    injected.id = 'injected-section-without-skip-target'
    injected.setAttribute('aria-label', '負向控制用的新分區（刻意無 skip 落點）')
    parent!.append(injected)

    try {
      expect(enumerateTopLevelSections()).toContain(injected)
      expect(uncoveredTopLevelSections().map(describeUnit)).toEqual(['#injected-section-without-skip-target'])
    } finally {
      injected.remove()
    }
  })
})
