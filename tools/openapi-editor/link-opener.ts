/**
 * openapi-editor 外部連結代開政策（sprint 19 T3.6；PLAN r4〈Bridge 協定〉連結（r4，S1b 定案）
 * 「主頁代開」、〈M3 交接〉6「`open-link` 綁使用者手勢或節流」）。
 *
 * iframe 經 port 送來的 `open-link` 一律不可信（規格內容可能已攻陷 iframe）。bridge 已以
 * `validateExternalUrl` 驗過網址；本模組只決定**要不要呼叫 `window.open`**：
 * 1. **使用者手勢**：開窗前讀 `navigator.userActivation.isActive`；false 就不呼叫（PLAN 原文）
 *    → `no-activation`。API 不存在或讀取擲錯一律視為 false（fail-closed：寧可不開，也不讓
 *    沒有手勢的請求開窗）。使用者啟動會從 OOPIF 子 frame 傳到主頁，並在 port 訊息抵達時仍有效（S1b）。
 * 2. **焦點在預覽**：`userActivation` 不分來源——使用者在主頁編輯器打字也會設啟動，被攻陷的
 *    iframe 可趁機偽造 `open-link`。所以另要求主頁 `document.activeElement === 目前的預覽
 *    iframe`（`isPreviewFocused`，由 bridge 提供）；否則 → `not-focused`。在 iframe 內點擊／按
 *    Enter 會讓 iframe 成為主頁的 activeElement；子 frame 沒有啟動時無法以 `window.focus()`／
 *    `el.focus()` 搶到主頁焦點（Edge 實測）。依賴不存在、擲錯或回傳非 true 一律視為 false
 *    （fail-closed）。
 *    殘餘（Edge 實測；前提是 iframe 內已有惡意腳本，後果是多開分頁，由下方節流限量）：只要
 *    焦點還在 iframe，頁面上**任何**仍有效的啟動都算數，包括點主頁捲軸、以 Tab 移入預覽；
 *    使用者點過預覽後約 5 s 內，iframe 也能把焦點搶回來，之後的按鍵落在 iframe 而持續延長啟動。
 * 3. **節流**：兩次實際 `window.open` 至少間隔 `OPEN_LINK_MIN_INTERVAL_MS`（1000 ms）。
 *    一次點擊只會產生一則 `open-link`，正常使用不會碰到這個間隔；它擋的是「同一個使用者
 *    手勢的有效期內（Chromium 約 5 s）被攻陷的 iframe 連發多則 `open-link`」——瀏覽器開出
 *    popup 時通常會消耗啟動狀態，節流是不依賴該行為的第二層。只有真的呼叫了 `window.open`
 *    才佔用節流額度；被拒（無手勢／非預覽焦點／節流中）的請求不延長間隔。`now` 在產品中
 *    為單調時鐘；注入的時鐘若倒退，仍以距離絕對值判斷，不會因此永久鎖住。
 *
 * 後備列（「若沒有開啟，點此：<網址>」）由呼叫端依結果決定：只有通過手勢
 * 門檻（1＋2）的請求——`opened` 或 `throttled`——才更新後備列（`noopener` 的 `window.open`
 * 成功與被擋都回傳 null，無從判斷，所以通過門檻後一律顯示）；`no-activation`／`not-focused`
 * 不更新，免得沒有使用者手勢的偽造請求改寫主頁上的連結。
 *
 * 純模組：不碰 DOM／全域；預設實作（`defaultOpenWindow`、`defaultIsUserActive`）於**呼叫時**
 * 才讀全域，所以測試或 smoke 之後替換 `window.open` 仍會生效。
 */

/** 兩次實際 `window.open` 的最小間隔（ms）。 */
export const OPEN_LINK_MIN_INTERVAL_MS = 1000

/** `window.open` 的 features（PLAN：`noopener,noreferrer`）。 */
export const OPEN_LINK_FEATURES = 'noopener,noreferrer'

export type OpenLinkResult = 'opened' | 'no-activation' | 'not-focused' | 'throttled'

/** 通過手勢門檻（使用者啟動＋焦點在預覽）的結果：只有這兩種要更新後備列。 */
export function passedGestureGate(result: OpenLinkResult): boolean {
  return result === 'opened' || result === 'throttled'
}

export interface LinkOpenerDeps {
  /** 實際開窗；預設 `defaultOpenWindow`。 */
  open(url: string): void
  /** 目前是否有使用者啟動；預設 `defaultIsUserActive`。 */
  isUserActive(): boolean
  /**
   * 主頁焦點是否在目前的預覽 iframe（`document.activeElement === iframe`；bridge 提供）。
   * 不存在、擲錯或回傳非 true 一律視為 false（fail-closed）。
   */
  isPreviewFocused?: () => boolean
  now(): number
  /** 測試用；預設 `OPEN_LINK_MIN_INTERVAL_MS`。 */
  minIntervalMs?: number
}

export interface LinkOpener {
  /** `url` 須已經 `validateExternalUrl`。同步執行（使用者啟動有時效，不得延後到 microtask）。 */
  request(url: string): OpenLinkResult
}

export function createLinkOpener(deps: LinkOpenerDeps): LinkOpener {
  const minInterval = deps.minIntervalMs ?? OPEN_LINK_MIN_INTERVAL_MS
  let lastOpenAt: number | null = null
  return {
    request(url: string): OpenLinkResult {
      let active = false
      try {
        active = deps.isUserActive() === true
      } catch {
        active = false
      }
      if (!active) return 'no-activation'
      let focused = false
      try {
        focused = typeof deps.isPreviewFocused === 'function' && deps.isPreviewFocused() === true
      } catch {
        focused = false
      }
      if (!focused) return 'not-focused'
      const t = deps.now()
      if (lastOpenAt !== null && Math.abs(t - lastOpenAt) < minInterval) return 'throttled'
      lastOpenAt = t
      try {
        deps.open(url)
      } catch {
        // 開窗失敗（例如被封鎖時擲錯的環境）：後備列仍會顯示。
      }
      return 'opened'
    },
  }
}

/** `window.open(url, '_blank', 'noopener,noreferrer')`；於呼叫時讀全域 `window`。 */
export function defaultOpenWindow(url: string): void {
  window.open(url, '_blank', OPEN_LINK_FEATURES)
}

/** `navigator.userActivation.isActive`；API 不存在或擲錯 → false（fail-closed）。 */
export function defaultIsUserActive(): boolean {
  try {
    const ua = (globalThis.navigator as { userActivation?: { isActive?: unknown } } | undefined)?.userActivation
    return ua?.isActive === true
  } catch {
    return false
  }
}
