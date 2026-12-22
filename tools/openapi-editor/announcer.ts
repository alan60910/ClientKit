/**
 * openapi-editor 播報與狀態列（T3.0 自 `app.ts` 拆出）。
 *
 * - 單一播報寫入器：polite → `#live-status`，alert → `#alert`。兩者常駐 a11y tree，只以
 *   `textContent` 覆寫、永不切換 `hidden`（SPEC Conventions）。相同文字連續寫入時交替補一個
 *   NBSP，讓輔助科技視為新內容。
 * - `clearParseAlert`：只清掉由解析（`worker-failed`）寫入的 alert；其他 alert 保留。
 * - `clearPreviewAlert`（T3.6）：只清掉由預覽 bridge（dead／停止自動渲染）寫入的 alert。`#alert`
 *   是可見的提示框，預覽恢復後若不清，「預覽已停止運作…」會一直留著。何時清由 `app.ts` 依
 *   狀態決定：bridge 恢復可用即清 dead 類；沒有停止自動渲染時連「已停止自動渲染」一起清。
 * - alert 的來源由 reducer 的 `announce` 效果以 `source` 標明，本檔不比對文字。
 * - 狀態列（`#status-bar`，可見、非 live region）：具名槽位依首次設定順序顯示，空陣列＝清除。
 */
import type { AlertSource, AnnounceMode } from './state.js'

export interface Announcer {
  /** `source` 只對 alert 有意義：決定哪個 `clear*` 會清掉它；省略則不會被自動清除。 */
  announce(text: string, mode?: AnnounceMode, source?: AlertSource): void
  /** 解析恢復（非 `worker-failed`）時清掉先前由解析寫入的 alert。 */
  clearParseAlert(): void
  /**
   * 預覽恢復時清掉先前由預覽 bridge 寫入的 alert（目前的 alert 不是預覽的就不動）。
   * `'dead'`：只清 dead 類（bridge 已恢復可用、但仍停止自動渲染時，「已停止自動渲染」保留）。
   */
  clearPreviewAlert(scope?: 'all' | 'dead'): void
  setStatusSlot(slot: string, lines: readonly string[]): void
}

export interface AnnouncerElements {
  live: HTMLElement
  alert: HTMLElement
  status: HTMLElement
}

const NBSP = String.fromCharCode(0xa0)

/** 相同文字連續寫入時交替補一個 NBSP，讓輔助科技視為新內容（textContent 比較前請 trim）。 */
function writeFresh(el: HTMLElement, text: string): void {
  el.textContent = el.textContent === text ? text + NBSP : text
}

export function createAnnouncer(els: AnnouncerElements): Announcer {
  /** 目前 `#alert` 內容的來源；null＝沒有內容，或呼叫端未標記來源（不自動清除）。 */
  let alertFrom: AlertSource | null = null
  function announce(text: string, mode: AnnounceMode = 'polite', source?: AlertSource): void {
    if (mode === 'alert') {
      writeFresh(els.alert, text)
      els.alert.classList.remove('is-empty')
      alertFrom = source ?? null
      return
    }
    writeFresh(els.live, text)
  }
  function clearAlert(from: ReadonlySet<AlertSource>): void {
    if (alertFrom === null || !from.has(alertFrom)) return
    alertFrom = null
    els.alert.textContent = ''
    els.alert.classList.add('is-empty')
  }
  const PARSE: ReadonlySet<AlertSource> = new Set(['parse'])
  const PREVIEW_ALL: ReadonlySet<AlertSource> = new Set(['preview-dead', 'preview-poison'])
  const PREVIEW_DEAD: ReadonlySet<AlertSource> = new Set(['preview-dead'])

  const statusSlots = new Map<string, readonly string[]>()
  function setStatusSlot(slot: string, lines: readonly string[]): void {
    if (lines.length === 0) statusSlots.delete(slot)
    else statusSlots.set(slot, [...lines])
    els.status.textContent = [...statusSlots.values()].flat().join('\n')
  }

  return {
    announce,
    clearParseAlert: () => clearAlert(PARSE),
    clearPreviewAlert: (scope = 'all') => clearAlert(scope === 'dead' ? PREVIEW_DEAD : PREVIEW_ALL),
    setStatusSlot,
  }
}
