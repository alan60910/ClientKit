// @vitest-environment node
/**
 * `present.ts` 純呈現邏輯：T3.0b 留下未測的 `request-rejected` 分支（`isParseOutcome`／
 * `outcomeSummary`／`errorListItems`／`markersOf`），以及 T3.6 新增的預覽說明列／狀態列選擇器。
 */
import { describe, expect, it } from 'vitest'
import {
  APP_STRINGS,
  deadNotice,
  errorListItems,
  isParseOutcome,
  markersOf,
  outcomeSummary,
  poisonNotice,
  previewNoticeLines,
  previewStatusLines,
  showReloadButton,
} from './present.js'
import { STATE_STRINGS, type DeadReason, type PreviewView } from './state.js'
import type { ClientOutcome } from './types.js'

const REJECTED: ClientOutcome = { kind: 'request-rejected' }

describe('request-rejected（Worker 拒收超過上限的內容）', () => {
  it('不是 ParseOutcome（沒有 source，不改編輯器語言）', () => {
    expect(isParseOutcome(REJECTED)).toBe(false)
    expect(isParseOutcome({ kind: 'worker-timeout', timeoutMs: 10_000 })).toBe(false)
    expect(isParseOutcome({ kind: 'worker-failed', reason: 'load' })).toBe(false)
    expect(isParseOutcome({ kind: 'empty', source: 'yaml', diagnostics: [] })).toBe(true)
  })

  it('覆蓋層摘要＝「內容超過上限，無法解析」（與 reducer 播報同一字串）', () => {
    expect(outcomeSummary(REJECTED)).toBe(STATE_STRINGS.requestRejected)
    expect(STATE_STRINGS.requestRejected).toBe('內容超過上限，無法解析')
  })

  it('錯誤清單一則 error，沒有跳轉位置、沒有重試鈕（重試也不會過）', () => {
    expect(errorListItems(REJECTED)).toEqual([{ severity: 'error', text: STATE_STRINGS.requestRejected }])
  })

  it('不推送編輯器標記', () => {
    expect(markersOf(REJECTED)).toEqual([])
  })
})

// ── T3.6 預覽 ─────────────────────────────────────────────────────────────

function pv(over: Partial<PreviewView>): PreviewView {
  return {
    status: 'none',
    overlay: null,
    parsePending: false,
    manualMode: false,
    autoRenderStopped: false,
    poisonReason: null,
    error: null,
    deadReason: null,
    renderInfo: null,
    tooLarge: null,
    ...over,
  }
}

describe('預覽說明列與按鈕', () => {
  it.each<[DeadReason, string]>([
    ['navigated', STATE_STRINGS.deadManual],
    ['watchdog', STATE_STRINGS.deadManual],
    ['handshake-timeout', STATE_STRINGS.handshakeTimeout],
    ['vendor-error', STATE_STRINGS.vendorError],
    ['unavailable', STATE_STRINGS.previewUnavailable],
  ])('dead(%s) 的說明與 alert 同字串', (reason, text) => {
    expect(deadNotice(reason)).toBe(text)
  })

  it('poisoned 說明依原因', () => {
    expect(poisonNotice('navigated')).toBe(STATE_STRINGS.poisonedNavigated)
    expect(poisonNotice('watchdog')).toBe(STATE_STRINGS.poisonedWatchdog)
  })

  it('說明列：沒事時為空；dead 與停止自動渲染可同時出現（dead 在前）；poisonReason 殘留但未停止時不顯示', () => {
    expect(previewNoticeLines(pv({}))).toEqual([])
    expect(previewNoticeLines(pv({ poisonReason: 'navigated', autoRenderStopped: false }))).toEqual([])
    expect(previewNoticeLines(pv({ deadReason: 'navigated', autoRenderStopped: true, poisonReason: 'navigated' }))).toEqual([
      STATE_STRINGS.deadManual,
      STATE_STRINGS.poisonedNavigated,
    ])
  })

  it('重新載入鈕：dead 才顯示，unavailable 除外', () => {
    expect(showReloadButton(pv({ status: 'stale' }))).toBe(false)
    expect(showReloadButton(pv({ status: 'dead', deadReason: 'handshake-timeout' }))).toBe(true)
    expect(showReloadButton(pv({ status: 'dead', deadReason: 'vendor-error' }))).toBe(true)
    expect(showReloadButton(pv({ status: 'dead', deadReason: 'unavailable' }))).toBe(false)
  })

  it('unavailable 的文字不叫使用者按「重新載入預覽」', () => {
    expect(STATE_STRINGS.previewUnavailable).not.toContain(STATE_STRINGS.reloadPreview)
    for (const r of ['navigated', 'watchdog', 'handshake-timeout', 'vendor-error'] as const) {
      expect(deadNotice(r)).toContain(STATE_STRINGS.reloadPreview)
    }
  })
})

// ── T3.8 預覽專用上限（U18） ─────────────────────────────────────────────

describe('T3.8：specJson 超過預覽上限', () => {
  const TOO_LARGE = { units: 16_000_001, maxUnits: 16_000_000 }
  const big: ClientOutcome = {
    kind: 'ok',
    source: 'yaml',
    version: { field: 'openapi', raw: '3.0.0' },
    previewTooLarge: TOO_LARGE,
    unsafeIntegers: [
      { pointer: '/x', raw: '9007199254740993', from: 3, to: 19, line: 2, col: 4 },
    ],
    unsafeIntegerTotal: 1,
    degraded: [],
  }
  const text = '規格太大，無法預覽（展開後 16,000,001 字元，上限 16,000,000）；編輯、錯誤清單與下載不受影響'

  it('字串：完整位數加千分位（不以「萬」四捨五入），與上限可區分', () => {
    expect(STATE_STRINGS.previewTooLarge(16_000_001, 16_000_000)).toBe(text)
    expect(STATE_STRINGS.previewTooLarge(999, 16_000_000)).toContain('展開後 999 字元')
    expect(STATE_STRINGS.previewTooLarge(100_000_000, 16_000_000)).toContain('100,000,000')
  })

  it('覆蓋層摘要（沒有上一次成功畫面時）＝同一句；object-unknown-version 亦然（太大優先於缺版本提示）', () => {
    expect(outcomeSummary(big)).toBe(text)
    expect(outcomeSummary({ ...big, kind: 'object-unknown-version', version: null } as ClientOutcome)).toBe(text)
  })

  it('錯誤清單照 ok 列出（大整數等），不另加 error 列；不推送編輯器標記；仍是 ParseOutcome', () => {
    const items = errorListItems(big)
    expect(items.every((i) => i.severity === 'warning')).toBe(true)
    expect(items.map((i) => i.text)).toEqual([
      '第 2 行第 4 欄：' + APP_STRINGS.unsafeInteger('9007199254740993'),
    ])
    expect(markersOf(big)).toEqual([])
    expect(isParseOutcome(big)).toBe(true)
  })

  it('說明列：有上一次成功畫面（未覆蓋）時列出原因；覆蓋層已顯示同一句（explain）時不重複；可與 dead 並列', () => {
    expect(previewNoticeLines(pv({ status: 'stale', tooLarge: TOO_LARGE }))).toEqual([text])
    expect(previewNoticeLines(pv({ status: 'none', overlay: 'explain', tooLarge: TOO_LARGE }))).toEqual([])
    expect(previewNoticeLines(pv({ status: 'dead', deadReason: 'watchdog', tooLarge: TOO_LARGE }))).toEqual([
      STATE_STRINGS.deadManual,
      text,
    ])
  })
})

describe('狀態列 preview 槽位', () => {
  it('error、hasErrors、blocked 依序；都沒有為空', () => {
    expect(previewStatusLines(pv({}))).toEqual([])
    expect(
      previewStatusLines(
        pv({
          error: { seq: 2, message: 'boom' },
          renderInfo: { seq: 1, operationCount: 3, hasErrors: true, blocked: 2 },
        }),
      ),
    ).toEqual([APP_STRINGS.previewError('boom'), APP_STRINGS.previewHasErrors, APP_STRINGS.previewBlocked(2)])
    expect(previewStatusLines(pv({ renderInfo: { seq: 1, operationCount: 0, hasErrors: false, blocked: 0 } }))).toEqual([])
  })
})
