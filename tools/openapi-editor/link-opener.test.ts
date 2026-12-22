// @vitest-environment node
/**
 * sprint 19 T3.6（PLAN〈Bridge 協定〉連結（r4）主頁代開、〈M3 交接〉6）：外部連結代開政策。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OPEN_LINK_FEATURES,
  OPEN_LINK_MIN_INTERVAL_MS,
  createLinkOpener,
  defaultIsUserActive,
  defaultOpenWindow,
  passedGestureGate,
  type LinkOpenerDeps,
} from './link-opener.js'

function harness(
  opts: { active?: () => boolean; focused?: LinkOpenerDeps['isPreviewFocused'] | 'omit'; open?: (u: string) => void } = {},
) {
  let t = 0
  const opened: string[] = []
  const deps: LinkOpenerDeps = {
    open: opts.open ?? ((u) => opened.push(u)),
    isUserActive: opts.active ?? (() => true),
    now: () => t,
  }
  if (opts.focused !== 'omit') deps.isPreviewFocused = opts.focused ?? (() => true)
  const opener = createLinkOpener(deps)
  return {
    opener,
    opened,
    at(ms: number) {
      t = ms
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createLinkOpener', () => {
  it('節流值為 1000 ms，features 為 noopener,noreferrer', () => {
    expect(OPEN_LINK_MIN_INTERVAL_MS).toBe(1000)
    expect(OPEN_LINK_FEATURES).toBe('noopener,noreferrer')
  })

  it('有使用者啟動且不在節流期：開窗', () => {
    const h = harness()
    expect(h.opener.request('https://a/')).toBe('opened')
    expect(h.opened).toEqual(['https://a/'])
  })

  it('沒有使用者啟動：不開窗；isUserActive 擲錯或回傳非 true 也視為沒有', () => {
    for (const active of [() => false, () => 1 as unknown as boolean, () => { throw new Error('x') }]) {
      const h = harness({ active })
      expect(h.opener.request('https://a/')).toBe('no-activation')
      expect(h.opened).toEqual([])
    }
  })

  it('🟡-1 焦點不在預覽 iframe（例如主頁按鍵帶來的啟動）：不開窗，回 not-focused', () => {
    const h = harness({ focused: () => false })
    expect(h.opener.request('https://a/')).toBe('not-focused')
    expect(h.opened).toEqual([])
  })

  it('🟡-1 isPreviewFocused 缺漏、擲錯或回傳非 true：fail-closed（not-focused）', () => {
    const cases: Array<NonNullable<LinkOpenerDeps['isPreviewFocused']> | 'omit'> = [
      'omit',
      () => 1 as unknown as boolean,
      () => 'true' as unknown as boolean,
      () => {
        throw new Error('x')
      },
      'not a function' as unknown as () => boolean,
    ]
    for (const focused of cases) {
      const h = harness({ focused })
      expect(h.opener.request('https://a/')).toBe('not-focused')
      expect(h.opened).toEqual([])
    }
  })

  it('沒有啟動時先回 no-activation（不讀焦點）；兩者皆失敗也是 no-activation', () => {
    const focused = vi.fn(() => false)
    const h = harness({ active: () => false, focused })
    expect(h.opener.request('https://a/')).toBe('no-activation')
    expect(focused).not.toHaveBeenCalled()
  })

  it('not-focused 不佔節流額度', () => {
    let focused = false
    const h = harness({ focused: () => focused })
    h.at(0)
    expect(h.opener.request('https://a/')).toBe('not-focused')
    focused = true
    h.at(10)
    expect(h.opener.request('https://b/')).toBe('opened')
    h.at(1009)
    expect(h.opener.request('https://c/')).toBe('throttled')
    expect(h.opened).toEqual(['https://b/'])
  })

  it('N-5 passedGestureGate：只有 opened／throttled 通過手勢門檻（才更新後備列）', () => {
    expect(passedGestureGate('opened')).toBe(true)
    expect(passedGestureGate('throttled')).toBe(true)
    expect(passedGestureGate('no-activation')).toBe(false)
    expect(passedGestureGate('not-focused')).toBe(false)
  })

  it('兩次實際開窗至少間隔 1000 ms（剛好 1000 放行）', () => {
    const h = harness()
    h.at(5000)
    expect(h.opener.request('https://a/')).toBe('opened')
    h.at(5999)
    expect(h.opener.request('https://b/')).toBe('throttled')
    h.at(6000)
    expect(h.opener.request('https://c/')).toBe('opened')
    expect(h.opened).toEqual(['https://a/', 'https://c/'])
  })

  it('被拒的請求不佔節流額度（只有實際開窗才計時）', () => {
    let active = false
    const h = harness({ active: () => active })
    h.at(0)
    expect(h.opener.request('https://a/')).toBe('no-activation')
    active = true
    h.at(10)
    expect(h.opener.request('https://b/')).toBe('opened')
    h.at(500)
    expect(h.opener.request('https://c/')).toBe('throttled')
    h.at(1009)
    expect(h.opener.request('https://d/')).toBe('throttled') // 從 10 起算，不從 500 起算
    h.at(1010)
    expect(h.opener.request('https://e/')).toBe('opened')
  })

  it('時鐘倒退：以距離絕對值判斷，不會永久鎖住', () => {
    const h = harness()
    h.at(1_000_000)
    expect(h.opener.request('https://a/')).toBe('opened')
    h.at(999_500)
    expect(h.opener.request('https://b/')).toBe('throttled')
    h.at(0)
    expect(h.opener.request('https://c/')).toBe('opened')
  })

  it('open 擲錯：吞下，仍回報 opened 並佔用額度', () => {
    const h = harness({
      open: () => {
        throw new Error('blocked')
      },
    })
    expect(h.opener.request('https://a/')).toBe('opened')
    expect(h.opener.request('https://b/')).toBe('throttled')
  })
})

describe('預設實作（呼叫時才讀全域）', () => {
  it('defaultIsUserActive：navigator 或 userActivation 不存在 → false；isActive 為 true 才 true', () => {
    vi.stubGlobal('navigator', undefined)
    expect(defaultIsUserActive()).toBe(false)
    vi.stubGlobal('navigator', {})
    expect(defaultIsUserActive()).toBe(false)
    vi.stubGlobal('navigator', { userActivation: { isActive: false } })
    expect(defaultIsUserActive()).toBe(false)
    vi.stubGlobal('navigator', { userActivation: { isActive: 'yes' } })
    expect(defaultIsUserActive()).toBe(false)
    vi.stubGlobal('navigator', { userActivation: { isActive: true } })
    expect(defaultIsUserActive()).toBe(true)
    vi.stubGlobal('navigator', {
      get userActivation(): never {
        throw new Error('denied')
      },
    })
    expect(defaultIsUserActive()).toBe(false)
  })

  it('defaultOpenWindow：window.open(url, "_blank", "noopener,noreferrer")，於呼叫時讀 window', () => {
    const first = vi.fn()
    vi.stubGlobal('window', { open: first })
    defaultOpenWindow('https://a/')
    const later = vi.fn()
    vi.stubGlobal('window', { open: later })
    defaultOpenWindow('https://b/')
    expect(first).toHaveBeenCalledWith('https://a/', '_blank', 'noopener,noreferrer')
    expect(later).toHaveBeenCalledWith('https://b/', '_blank', 'noopener,noreferrer')
    expect(first).toHaveBeenCalledTimes(1)
  })
})
