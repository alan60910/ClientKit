// @vitest-environment node
/**
 * T1.6（(internal design doc)〈Bridge 協定（單一狀態機）〉〈主頁狀態模型〉
 * 〈草稿（R6）〉開機哨兵）：主頁複合狀態機（parse × preview × bridge）。
 *
 * 純函式：`reduce(state, event) → { state, effects }`；時間以事件上的 `now` 注入，
 * 副作用以資料回傳。測試一律把輸入 state 深凍結，證明 reducer 不就地改寫。
 */
import { describe, expect, it } from 'vitest'
import {
  STATE_STRINGS,
  initialState,
  isAutoRenderStopped,
  previewStatus,
  previewView,
  reduce,
  type EditorState,
  type StateEffect,
  type StateEvent,
} from './state.js'
import { HANDSHAKE_TIMEOUT_MS, WATCHDOG_MS, type ClientOutcome, type ParseOutcome } from './types.js'

// ── helpers ─────────────────────────────────────────────────────────────

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k])
  }
  return v
}

/** 依序套用事件；回傳最終 state 與**全部**效果（依發生順序串接）。輸入 state 一律深凍結。 */
function run(state: EditorState, ...events: StateEvent[]): { state: EditorState; effects: StateEffect[] } {
  let s = state
  const effects: StateEffect[] = []
  for (const e of events) {
    const r = reduce(deepFreeze(s), e)
    s = r.state
    effects.push(...r.effects)
  }
  return { state: s, effects }
}

type Renderable = Extract<ParseOutcome, { specJson: string }>

function ok(seqTag = 'a'): Renderable {
  return {
    kind: 'ok',
    source: 'yaml',
    version: { field: 'openapi', raw: '3.0.0' },
    specJson: `{"openapi":"3.0.0","info":{"title":"${seqTag}"}}`,
    unsafeIntegers: [],
    unsafeIntegerTotal: 0,
    degraded: [],
  }
}

function unknownVersion(): Renderable {
  return {
    kind: 'object-unknown-version',
    source: 'json',
    version: null,
    specJson: '{"a":1}',
    unsafeIntegers: [],
    unsafeIntegerTotal: 0,
    degraded: [],
  }
}

function syntax(lines: number[]): ParseOutcome {
  return {
    kind: 'syntax-error',
    source: 'yaml',
    diagnostics: lines.map((line) => ({ severity: 'error' as const, message: 'bad', line, col: 1 })),
  }
}

function rejected(kind: 'empty' | 'not-object' | 'multi-document' | 'normalize-rejected'): ParseOutcome {
  return { kind, source: 'yaml', diagnostics: kind === 'empty' ? [] : [{ severity: 'error', message: kind }] }
}

const timeout: ClientOutcome = { kind: 'worker-timeout', timeoutMs: 10_000 }
const failed: ClientOutcome = { kind: 'worker-failed', reason: 'load' }

/** 排程＋結果（同一 seq）。 */
function parse(seq: number, outcome: ClientOutcome, now = 0): StateEvent[] {
  return [
    { type: 'parse-scheduled', seq },
    { type: 'parse-result', seq, outcome, now },
  ]
}

function rendered(seq: number, now = 0): StateEvent {
  return { type: 'rendered', seq, operationCount: 3, hasErrors: false, blocked: 0, now }
}

/** 已握手完成（idle）的 state。 */
function ready(now = 0, opts?: { manualPreview?: boolean }): EditorState {
  return run(initialState(opts), { type: 'iframe-loaded', now }, { type: 'bridge-ready', now }).state
}

const sends = (fx: StateEffect[]) => fx.filter((e) => e.type === 'send-render')
const announces = (fx: StateEffect[]) => fx.filter((e) => e.type === 'announce')
const has = (fx: StateEffect[], type: StateEffect['type']) => fx.some((e) => e.type === type)

// ── PLAN 指定的三個 seq 序列 ─────────────────────────────────────────────

describe('PLAN〈主頁狀態模型〉三個 seq 序列', () => {
  it('(1) 送 5 → 6 為語法錯誤 → rendered{5} 到達：stale', () => {
    let s = run(ready(), ...parse(5, ok('5'))).state
    expect(s.sentSeq).toBe(5)
    s = run(s, ...parse(6, syntax([2]))).state
    const r = run(s, rendered(5))
    expect(r.state.displayedSeq).toBe(5)
    expect(r.state.bridge).toBe('idle')
    expect(previewStatus(r.state)).toBe('stale')
  })

  it('(2) 連送 5、6 → rendered{5}：維持 rendering', () => {
    let s = run(ready(), ...parse(5, ok('5')), ...parse(6, ok('6'))).state
    expect(s.sentSeq).toBe(6)
    const r = run(s, rendered(5))
    expect(r.state.bridge).toBe('rendering')
    expect(r.state.displayedSeq).toBe(5)
    expect(has(r.effects, 'sentinel-clear')).toBe(false)
    expect(previewStatus(r.state)).toBe('stale')
    // 6 確認後才 idle、current
    const r2 = run(r.state, rendered(6))
    expect(r2.state.bridge).toBe('idle')
    expect(previewStatus(r2.state)).toBe('current')
  })

  it('(3) syntax-error 狀態下 rebuild：重送 last-renderable 5，rendered{5} 後為 stale（絕不為 current）', () => {
    let s = run(ready(), ...parse(5, ok('5')), rendered(5), ...parse(6, syntax([3]))).state
    expect(previewStatus(s)).toBe('stale')
    const statuses: string[] = []
    const steps: StateEvent[] = [
      { type: 'rebuild-requested' },
      { type: 'iframe-loaded', now: 100 },
      { type: 'bridge-ready', now: 200 },
      rendered(5, 300),
    ]
    const allFx: StateEffect[] = []
    for (const e of steps) {
      const r = run(s, e)
      s = r.state
      allFx.push(...r.effects)
      statuses.push(previewStatus(s))
    }
    expect(sends(allFx)).toEqual([{ type: 'send-render', seq: 5, specJson: ok('5').specJson }])
    expect(statuses).not.toContain('current')
    expect(statuses[statuses.length - 1]).toBe('stale')
    expect(s.bridge).toBe('idle')
  })
})

// ── 初始與握手 ──────────────────────────────────────────────────────────

describe('時限（使用者決定的值，以字面值釘住）', () => {
  it('握手 10 s、watchdog 15 s', () => {
    expect(HANDSHAKE_TIMEOUT_MS).toBe(10_000)
    expect(WATCHDOG_MS).toBe(15_000)
  })
})

describe('初始與握手', () => {
  it('初始為 creating、預覽 none、無 seq', () => {
    const s = initialState()
    expect(s.bridge).toBe('creating')
    expect(s.latestParseSeq).toBe(0)
    expect(previewStatus(s)).toBe('none')
    expect(previewView(s).manualMode).toBe(false)
  })

  it('load#1 → handshaking，並以 HANDSHAKE_TIMEOUT_MS 排程逾時檢查', () => {
    const r = run(initialState(), { type: 'iframe-loaded', now: 1000 })
    expect(r.state.bridge).toBe('handshaking')
    expect(r.effects).toEqual([{ type: 'arm-handshake', deadline: 1000 + HANDSHAKE_TIMEOUT_MS + 1 }])
  })

  it('ready → idle、解除握手計時；非 handshaking 時的 ready 忽略', () => {
    const s = run(initialState(), { type: 'iframe-loaded', now: 0 }).state
    const r = run(s, { type: 'bridge-ready', now: 5 })
    expect(r.state.bridge).toBe('idle')
    expect(r.effects).toEqual([{ type: 'disarm-handshake' }])
    const again = run(r.state, { type: 'bridge-ready', now: 6 })
    expect(again.state).toBe(r.state)
    expect(again.effects).toEqual([])
  })

  it('握手逾時：剛好 10 s 不算（超過才算），超過即 dead＋teardown＋alert，不自動 rebuild', () => {
    const s = run(initialState(), { type: 'iframe-loaded', now: 1000 }).state
    const early = run(s, { type: 'handshake-check', now: 1000 + HANDSHAKE_TIMEOUT_MS })
    expect(early.state.bridge).toBe('handshaking')
    expect(early.effects).toEqual([{ type: 'arm-handshake', deadline: 1000 + HANDSHAKE_TIMEOUT_MS + 1 }])
    const late = run(s, { type: 'handshake-check', now: 1000 + HANDSHAKE_TIMEOUT_MS + 1 })
    expect(late.state.bridge).toBe('dead')
    expect(late.state.deadReason).toBe('handshake-timeout')
    expect(previewStatus(late.state)).toBe('dead')
    expect(has(late.effects, 'teardown-iframe')).toBe(true)
    expect(has(late.effects, 'rebuild-iframe')).toBe(false)
    expect(announces(late.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.handshakeTimeout, mode: 'alert', source: 'preview-dead' }])
  })

  it('非 handshaking 時的 handshake-check（舊計時器）為 no-op', () => {
    const s = ready()
    const r = run(s, { type: 'handshake-check', now: 999_999 })
    expect(r.state).toBe(s)
    expect(r.effects).toEqual([])
  })

  it('待送一格：handshaking 期間只保留最新一份，ready 時送出（哨兵先於 send）', () => {
    let s = run(initialState(), { type: 'iframe-loaded', now: 0 }).state
    const during = run(s, ...parse(1, ok('1')), ...parse(2, ok('2')))
    expect(sends(during.effects)).toEqual([])
    expect(has(during.effects, 'sentinel-set')).toBe(false)
    s = during.state
    const r = run(s, { type: 'bridge-ready', now: 50 })
    expect(r.effects).toEqual([
      { type: 'disarm-handshake' },
      { type: 'sentinel-set' },
      { type: 'send-render', seq: 2, specJson: ok('2').specJson },
      { type: 'arm-watchdog', deadline: 50 + WATCHDOG_MS + 1 },
    ])
    expect(r.state.bridge).toBe('rendering')
  })

  it('待送一格：handshaking 期間若最新結果為 empty，ready 時不送任何東西', () => {
    const s = run(initialState(), { type: 'iframe-loaded', now: 0 }, ...parse(1, ok('1')), ...parse(2, rejected('empty'))).state
    const r = run(s, { type: 'bridge-ready', now: 1 })
    expect(sends(r.effects)).toEqual([])
    expect(r.state.bridge).toBe('idle')
  })
})

// ── parse 結果與 latest-wins ────────────────────────────────────────────

describe('parse 結果', () => {
  it('ok 立即送出（idle → rendering），哨兵先於 send、並啟動 watchdog', () => {
    const r = run(ready(), ...parse(1, ok('1'), 1000))
    expect(r.effects).toEqual([
      { type: 'sentinel-set' },
      { type: 'send-render', seq: 1, specJson: ok('1').specJson },
      { type: 'arm-watchdog', deadline: 1000 + WATCHDOG_MS + 1 },
    ])
    expect(r.state.bridge).toBe('rendering')
  })

  it('object-unknown-version 照送（與 ok 相同）', () => {
    const r = run(ready(), ...parse(1, unknownVersion()))
    expect(sends(r.effects)).toEqual([{ type: 'send-render', seq: 1, specJson: '{"a":1}' }])
    const done = run(r.state, rendered(1))
    expect(previewStatus(done.state)).toBe('current')
  })

  it('較舊的結果（seq < 最新排程）丟棄：不送、不播、不動 last-renderable', () => {
    const s = run(ready(), { type: 'parse-scheduled', seq: 1 }, { type: 'parse-scheduled', seq: 2 }).state
    const r = run(s, { type: 'parse-result', seq: 1, outcome: ok('1'), now: 0 })
    expect(r.state).toBe(s)
    expect(r.effects).toEqual([])
    const r2 = run(s, { type: 'parse-result', seq: 1, outcome: syntax([1]), now: 0 })
    expect(r2.effects).toEqual([])
    const applied = run(s, { type: 'parse-result', seq: 2, outcome: ok('2'), now: 0 })
    expect(sends(applied.effects)).toHaveLength(1)
    expect(applied.state.latest?.seq).toBe(2)
  })

  it('重複的結果與未排程的 seq 皆丟棄；排程 seq 不遞增者忽略', () => {
    const s = run(ready(), ...parse(1, ok('1'))).state
    const dup = run(s, { type: 'parse-result', seq: 1, outcome: ok('1'), now: 0 })
    expect(dup.state).toBe(s)
    const future = run(s, { type: 'parse-result', seq: 9, outcome: ok('9'), now: 0 })
    expect(future.state).toBe(s)
    const back = run(s, { type: 'parse-scheduled', seq: 1 })
    expect(back.state).toBe(s)
  })

  it('排程新 seq 即使尚無結果，預覽也不再是 current（字面判定式），previewView 提供 parsePending 以免徽章閃爍', () => {
    const s = run(ready(), ...parse(1, ok('1')), rendered(1)).state
    expect(previewStatus(s)).toBe('current')
    expect(previewView(s).parsePending).toBe(false)
    const p = run(s, { type: 'parse-scheduled', seq: 2 }).state
    expect(previewStatus(p)).toBe('stale')
    expect(previewView(p).parsePending).toBe(true)
  })

  it('非 parse 結果（worker-timeout／failed）沿用過期規則：有上次成功即 stale', () => {
    const s = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, timeout)).state
    expect(previewStatus(s)).toBe('stale')
    const f = run(s, ...parse(3, failed)).state
    expect(previewStatus(f)).toBe('stale')
  })

  it('沒有上一次成功時，錯誤顯示說明（overlay explain）', () => {
    const s = run(ready(), ...parse(1, syntax([1]))).state
    expect(previewStatus(s)).toBe('none')
    expect(previewView(s).overlay).toBe('explain')
  })
})

// ── empty ───────────────────────────────────────────────────────────────

describe('empty', () => {
  it('不送訊息、顯示「尚無內容」覆蓋層、重置 last-success：之後的錯誤顯示說明而非舊畫面', () => {
    let s = run(ready(), ...parse(1, ok('1')), rendered(1)).state
    const e = run(s, ...parse(2, rejected('empty')))
    expect(sends(e.effects)).toEqual([])
    expect(announces(e.effects)).toEqual([])
    expect(previewView(e.state).overlay).toBe('empty')
    expect(previewStatus(e.state)).toBe('none')
    s = run(e.state, ...parse(3, syntax([1]))).state
    expect(previewStatus(s)).toBe('none')
    expect(previewView(s).overlay).toBe('explain')
  })

  it('empty 之後排程新解析（結果未到）：覆蓋層維持 empty，不讓 empty 之前的舊畫面露出', () => {
    const s = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, rejected('empty'))).state
    const p = run(s, { type: 'parse-scheduled', seq: 3 }).state
    expect(previewView(p).parsePending).toBe(true)
    expect(previewView(p).overlay).toBe('empty')
    expect(previewStatus(p)).toBe('none')
  })

  it('empty 之後晚到的 rendered{舊 seq} 仍確認該 seq（idle、清哨兵、解除 watchdog），但不復活 displayedSeq', () => {
    const s = run(ready(), ...parse(1, ok('1')), ...parse(2, rejected('empty'))).state
    expect(s.bridge).toBe('rendering')
    const r = run(s, rendered(1))
    expect(r.state.bridge).toBe('idle')
    expect(r.state.displayedSeq).toBe(0)
    expect(r.effects).toContainEqual({ type: 'sentinel-clear' })
    expect(r.effects).toContainEqual({ type: 'disarm-watchdog' })
    const later = run(r.state, ...parse(3, syntax([1]))).state
    expect(previewStatus(later)).toBe('none')
  })

  it('empty 之後晚到的 error{舊 seq} 仍結束渲染（idle、清哨兵、解除 watchdog），但不留下舊內容的錯誤訊息', () => {
    const s = run(ready(), ...parse(1, ok('1')), ...parse(2, rejected('empty'))).state
    expect(s.bridge).toBe('rendering')
    const r = run(s, { type: 'iframe-error', seq: 1, message: 'boom', now: 0 })
    expect(r.state.bridge).toBe('idle')
    expect(r.effects).toContainEqual({ type: 'sentinel-clear' })
    expect(r.effects).toContainEqual({ type: 'disarm-watchdog' })
    expect(previewView(r.state).error).toBeNull()
    expect(previewView(r.state).overlay).toBe('empty')
    const later = run(r.state, ...parse(3, syntax([1]))).state
    expect(previewView(later).error).toBeNull()
  })

  it('empty 之後 rebuild 不重送 empty 之前的規格', () => {
    const s = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, rejected('empty'))).state
    const r = run(s, { type: 'rebuild-requested' }, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 })
    expect(sends(r.effects)).toEqual([])
  })

  it('empty 之後再有可渲染內容即恢復送出', () => {
    const s = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, rejected('empty'))).state
    const r = run(s, ...parse(3, ok('3')), rendered(3))
    expect(sends(r.effects)).toHaveLength(1)
    expect(previewStatus(r.state)).toBe('current')
  })
})

// ── rendering → idle、哨兵 ─────────────────────────────────────────────

describe('rendering → idle 與開機哨兵', () => {
  it('每次送出前都 sentinel-set；只有最新已送 seq 的 rendered 才 sentinel-clear', () => {
    const r = run(ready(), ...parse(1, ok('1')), ...parse(2, ok('2')))
    const types = r.effects.map((e) => e.type).filter((t) => t === 'sentinel-set' || t === 'send-render')
    expect(types).toEqual(['sentinel-set', 'send-render', 'sentinel-set', 'send-render'])
    const mid = run(r.state, rendered(1))
    expect(has(mid.effects, 'sentinel-clear')).toBe(false)
    const last = run(mid.state, rendered(2))
    expect(last.effects).toContainEqual({ type: 'sentinel-clear' })
  })

  it('最新 seq 的 error 也結束 rendering 並清哨兵；預覽為 error', () => {
    const s = run(ready(), ...parse(1, ok('1'))).state
    const r = run(s, { type: 'iframe-error', seq: 1, message: 'boom', now: 10 })
    expect(r.state.bridge).toBe('idle')
    expect(r.effects).toEqual([{ type: 'disarm-watchdog' }, { type: 'sentinel-clear' }])
    expect(previewStatus(r.state)).toBe('error')
    expect(previewView(r.state).error).toEqual({ seq: 1, message: 'boom' })
    // 之後較新的 rendered 清掉 error
    const fixed = run(r.state, ...parse(2, ok('2')), rendered(2))
    expect(previewStatus(fixed.state)).toBe('current')
    expect(previewView(fixed.state).error).toBeNull()
  })

  describe('error 之後出現不可渲染的結果：回到過期／說明規則', () => {
    const boom = (seq: number): StateEvent => ({ type: 'iframe-error', seq, message: 'boom', now: 0 })

    it.each<[string, ClientOutcome]>([
      ['syntax-error', syntax([1])],
      ['not-object', rejected('not-object')],
      ['worker-timeout', timeout],
      ['worker-failed', failed],
    ])('%s：有上一次成功畫面 → stale；沒有 → none＋explain', (_name, outcome) => {
      const withFrame = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, ok('2')), boom(2)).state
      expect(previewStatus(withFrame)).toBe('error')
      const stale = run(withFrame, ...parse(3, outcome)).state
      expect(previewStatus(stale)).toBe('stale')
      expect(previewView(stale).overlay).toBeNull()
      expect(previewView(stale).error).toEqual({ seq: 2, message: 'boom' }) // 狀態列仍可顯示

      const noFrame = run(ready(), ...parse(1, ok('1')), boom(1), ...parse(2, outcome)).state
      expect(previewStatus(noFrame)).toBe('none')
      expect(previewView(noFrame).overlay).toBe('explain')
    })

    it('次序相反（結果先到、舊 seq 的 error 後到）結論相同', () => {
      const withFrame = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, ok('2')), ...parse(3, syntax([1])), boom(2)).state
      expect(withFrame.bridge).toBe('idle')
      expect(previewStatus(withFrame)).toBe('stale')
      const noFrame = run(ready(), ...parse(1, ok('1')), ...parse(2, syntax([1])), boom(1)).state
      expect(previewStatus(noFrame)).toBe('none')
      expect(previewView(noFrame).overlay).toBe('explain')
    })

    it('之後最新 seq 再回報 error → 仍為 error', () => {
      const s = run(ready(), ...parse(1, ok('1')), boom(1), ...parse(2, syntax([1])), ...parse(3, ok('3')), boom(3)).state
      expect(previewStatus(s)).toBe('error')
      expect(previewView(s).error?.seq).toBe(3)
    })
  })

  it('中間 seq 的 error 不離開 rendering、不清哨兵，只重置 watchdog', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 0), ...parse(2, ok('2'), 0)).state
    const r = run(s, { type: 'iframe-error', seq: 1, message: 'x', now: 4000 })
    expect(r.state.bridge).toBe('rendering')
    expect(r.effects).toEqual([{ type: 'arm-watchdog', deadline: 4000 + WATCHDOG_MS + 1 }])
    expect(previewStatus(r.state)).not.toBe('error')
  })

  it('小於已顯示 seq 的 rendered 丟棄（不倒退 displayedSeq）', () => {
    const s = run(ready(), ...parse(1, ok('1')), ...parse(2, ok('2')), rendered(2)).state
    const r = run(s, rendered(1))
    expect(r.state.displayedSeq).toBe(2)
  })

  it('未送過的 seq 的 rendered 不採信', () => {
    const s = run(ready(), ...parse(1, ok('1'))).state
    const r = run(s, rendered(7))
    expect(r.state.displayedSeq).toBe(0)
    expect(r.state.bridge).toBe('rendering')
  })

  it('creating／handshaking／dead 時的 rendered、error、iframe-message 一律忽略', () => {
    const creating = initialState()
    const handshaking = run(creating, { type: 'iframe-loaded', now: 0 }).state
    const dead = run(handshaking, { type: 'handshake-check', now: 1e9 }).state
    for (const s of [creating, handshaking, dead]) {
      for (const e of [rendered(1), { type: 'iframe-error', seq: 1, message: 'm', now: 0 } as StateEvent, { type: 'iframe-message', now: 0 } as StateEvent]) {
        const r = run(s, e)
        expect(r.state).toBe(s)
        expect(r.effects).toEqual([])
      }
    }
  })

  it('sentinelPending 鏡像哨兵效果：送出後 true；最新 seq 的 rendered／error 後 false', () => {
    expect(initialState().sentinelPending).toBe(false)
    const sent = run(ready(), ...parse(1, ok('1')), ...parse(2, ok('2'))).state
    expect(sent.sentinelPending).toBe(true)
    expect(run(sent, rendered(1)).state.sentinelPending).toBe(true)
    expect(run(sent, rendered(2)).state.sentinelPending).toBe(false)
    expect(run(sent, { type: 'iframe-error', seq: 2, message: 'x', now: 0 }).state.sentinelPending).toBe(false)
  })

  it('sentinelPending：卡住致死（watchdog／navigated）不清哨兵 → 經 rebuild、握手期間仍為 true，直到下一次確認', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 0)).state
    const dead = run(s, { type: 'watchdog-check', now: WATCHDOG_MS + 1 })
    expect(has(dead.effects, 'sentinel-clear')).toBe(false)
    expect(dead.state.bridge).toBe('creating')
    expect(dead.state.sentinelPending).toBe(true)
    const nav = run(s, { type: 'iframe-navigated' })
    expect(nav.state.sentinelPending).toBe(true)
    // 新內容在新 iframe 確認後才清
    const after = run(dead.state, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 }, ...parse(2, ok('2')))
    expect(after.state.sentinelPending).toBe(true)
    expect(run(after.state, rendered(2)).state.sentinelPending).toBe(false)
  })

  it('sentinelPending：沒有送出（M2 creating、手動預覽模式）一律 false', () => {
    expect(run(initialState(), ...parse(1, ok('1'))).state.sentinelPending).toBe(false)
    expect(run(ready(0, { manualPreview: true }), ...parse(1, ok('1'))).state.sentinelPending).toBe(false)
  })

  it('rendered 帶回的統計供狀態列使用', () => {
    const s = run(ready(), ...parse(1, ok('1'))).state
    const r = run(s, { type: 'rendered', seq: 1, operationCount: 12, hasErrors: true, blocked: 2, now: 0 })
    expect(previewView(r.state).renderInfo).toEqual({ seq: 1, operationCount: 12, hasErrors: true, blocked: 2 })
  })
})

// ── error{seq:0}（NO_RENDER_SEQ） ──────────────────────────────────────

describe('error{seq:0}', () => {
  it('握手期：dead（vendor-error）＋teardown＋alert，不 poison、不清哨兵、不自動 rebuild', () => {
    const s = run(initialState(), { type: 'iframe-loaded', now: 0 }).state
    const r = run(s, { type: 'iframe-error', seq: 0, message: 'vendor', now: 1 })
    expect(r.state.bridge).toBe('dead')
    expect(r.state.deadReason).toBe('vendor-error')
    expect(r.state.poisonedSeq).toBeNull()
    expect(r.effects).toEqual([
      { type: 'disarm-handshake' },
      { type: 'teardown-iframe' },
      { type: 'announce', text: STATE_STRINGS.vendorError, mode: 'alert', source: 'preview-dead' },
    ])
  })

  it('rendering 中：同樣視為 bridge 失效 → dead，不視為任何 render 的回覆（不清哨兵、不 poison）', () => {
    const s = run(ready(), ...parse(3, ok('3'))).state
    const r = run(s, { type: 'iframe-error', seq: 0, message: 'x', now: 1 })
    expect(r.state.bridge).toBe('dead')
    expect(has(r.effects, 'sentinel-clear')).toBe(false)
    expect(has(r.effects, 'rebuild-iframe')).toBe(false)
    expect(r.state.poisonedSeq).toBeNull()
    expect(previewStatus(r.state)).toBe('dead')
    // 手動重新載入後重送 last-renderable
    const back = run(r.state, { type: 'rebuild-requested' }, { type: 'iframe-loaded', now: 2 }, { type: 'bridge-ready', now: 3 })
    expect(sends(back.effects)).toEqual([{ type: 'send-render', seq: 3, specJson: ok('3').specJson }])
  })
})

describe('preview-unavailable（T3.6，決策 14）', () => {
  it('creating → dead(unavailable)＋teardown＋專屬 alert（不叫使用者重新載入），不 poison、不 rebuild、無計時器', () => {
    const s = run(initialState(), ...parse(1, ok('1'))).state
    const r = run(s, { type: 'preview-unavailable' })
    expect(r.state.bridge).toBe('dead')
    expect(r.state.deadReason).toBe('unavailable')
    expect(r.state.poisonedSeq).toBeNull()
    expect(r.effects).toEqual([
      { type: 'teardown-iframe' },
      { type: 'announce', text: STATE_STRINGS.previewUnavailable, mode: 'alert', source: 'preview-dead' },
    ])
    expect(STATE_STRINGS.previewUnavailable).not.toContain(STATE_STRINGS.reloadPreview)
    expect(previewView(r.state).deadReason).toBe('unavailable')
    expect(previewStatus(r.state)).toBe('dead')
    // 待送格保留（日後若可用仍會送出），但 dead 期間不送
    expect(r.state.lastRenderable?.seq).toBe(1)
    expect(sends(r.effects)).toEqual([])
  })

  it('creating 以外一律 no-op（同一 state 物件）', () => {
    const handshaking = run(initialState(), { type: 'iframe-loaded', now: 0 }).state
    const idle = ready()
    const rendering = run(ready(), ...parse(1, ok('1'))).state
    const dead = run(initialState(), { type: 'preview-unavailable' }).state
    for (const s of [handshaking, idle, rendering, dead]) {
      const r = reduce(deepFreeze(s), { type: 'preview-unavailable' })
      expect(r.state).toBe(s)
      expect(r.effects).toEqual([])
    }
  })

  it('手動重新載入：rebuild → creating，再收到 preview-unavailable 仍 dead(unavailable)', () => {
    const dead = run(initialState(), { type: 'preview-unavailable' }).state
    const r = run(dead, { type: 'rebuild-requested' })
    expect(r.effects).toEqual([{ type: 'rebuild-iframe' }])
    expect(r.state.bridge).toBe('creating')
    const again = run(r.state, { type: 'preview-unavailable' })
    expect(again.state.deadReason).toBe('unavailable')
  })
})

// ── watchdog ─────────────────────────────────────────────────────────────

describe('watchdog', () => {
  it('起點為 idle → rendering 的送出時刻；剛好 WATCHDOG_MS 不算，超過才 dead', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 1000)).state
    const edge = run(s, { type: 'watchdog-check', now: 1000 + WATCHDOG_MS })
    expect(edge.state.bridge).toBe('rendering')
    expect(edge.effects).toEqual([{ type: 'arm-watchdog', deadline: 1000 + WATCHDOG_MS + 1 }])
    const over = run(s, { type: 'watchdog-check', now: 1000 + WATCHDOG_MS + 1 })
    expect(over.state.poisonedSeq).toBe(1)
    expect(over.state.poisonReason).toBe('watchdog')
  })

  it('閒置很久後送出不會立刻判死（起點不是上一則 iframe 訊息）', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 0), rendered(1, 100)).state
    const r = run(s, ...parse(2, ok('2'), 100_000), { type: 'watchdog-check', now: 100_001 })
    expect(r.state.bridge).toBe('rendering')
  })

  it('持續打字（rendering 中再送）不重置計時', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 1000)).state
    const typed = run(s, ...parse(2, ok('2'), 5000), ...parse(3, ok('3'), 9000))
    expect(has(typed.effects, 'arm-watchdog')).toBe(false)
    const r = run(typed.state, { type: 'watchdog-check', now: 1000 + WATCHDOG_MS + 1 })
    expect(r.state.poisonedSeq).toBe(3)
  })

  it('中間 seq 的 rendered 與其他 iframe 訊息都重置計時', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 1000), ...parse(2, ok('2'), 2000)).state
    const mid = run(s, rendered(1, 10_000))
    expect(mid.effects).toEqual([{ type: 'arm-watchdog', deadline: 10_000 + WATCHDOG_MS + 1 }])
    const notYet = run(mid.state, { type: 'watchdog-check', now: 1000 + WATCHDOG_MS + 1 })
    expect(notYet.state.bridge).toBe('rendering')
    const msg = run(mid.state, { type: 'iframe-message', now: 20_000 })
    expect(msg.effects).toEqual([{ type: 'arm-watchdog', deadline: 20_000 + WATCHDOG_MS + 1 }])
    const stillAlive = run(msg.state, { type: 'watchdog-check', now: 10_000 + WATCHDOG_MS + 1 })
    expect(stillAlive.state.bridge).toBe('rendering')
  })

  it('最新 seq 確認後 disarm；idle 時的 watchdog-check（舊計時器）為 no-op', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 0)).state
    const r = run(s, rendered(1, 10))
    expect(r.effects).toContainEqual({ type: 'disarm-watchdog' })
    expect(has(r.effects, 'arm-watchdog')).toBe(false)
    const stale = run(r.state, { type: 'watchdog-check', now: 1e9 })
    expect(stale.state).toBe(r.state)
    expect(stale.effects).toEqual([])
  })

  it('watchdog dead：poison 最新已送 seq、自動 rebuild 一次、alert；rebuild 後不重送它', () => {
    const s = run(ready(0), ...parse(1, ok('1'), 0)).state
    const r = run(s, { type: 'watchdog-check', now: WATCHDOG_MS + 1 })
    expect(r.effects).toEqual([
      { type: 'disarm-watchdog' },
      { type: 'rebuild-iframe' },
      { type: 'announce', text: STATE_STRINGS.poisonedWatchdog, mode: 'alert', source: 'preview-poison' },
    ])
    expect(r.state.bridge).toBe('creating')
    const after = run(r.state, { type: 'iframe-loaded', now: 1 }, { type: 'bridge-ready', now: 2 })
    expect(sends(after.effects)).toEqual([])
    expect(isAutoRenderStopped(after.state)).toBe(true)
    expect(previewView(after.state).poisonReason).toBe('watchdog')
  })
})

// ── poisoned seq（load#2） ─────────────────────────────────────────────

describe('poisoned seq', () => {
  function poisoned(): EditorState {
    return run(
      ready(),
      ...parse(1, ok('1')),
      { type: 'iframe-navigated' },
      { type: 'iframe-loaded', now: 0 },
      { type: 'bridge-ready', now: 0 },
    ).state
  }

  it('load#2：teardown＋自動 rebuild 一次＋alert，poison 最新已送 seq，rebuild 後不重送', () => {
    const s = run(ready(), ...parse(1, ok('1'))).state
    const r = run(s, { type: 'iframe-navigated' })
    expect(r.effects).toEqual([
      { type: 'disarm-watchdog' },
      { type: 'rebuild-iframe' },
      { type: 'announce', text: STATE_STRINGS.poisonedNavigated, mode: 'alert', source: 'preview-poison' },
    ])
    expect(r.state.poisonedSeq).toBe(1)
    const p = poisoned()
    expect(p.bridge).toBe('idle')
    expect(p.sentSeq).toBe(0)
    expect(isAutoRenderStopped(p)).toBe(true)
    expect(previewView(p).autoRenderStopped).toBe(true)
  })

  it('同一 poisoned seq 只自動 rebuild 一次：新 iframe 再被導航（未送任何東西）→ dead、teardown、手動', () => {
    const r = run(poisoned(), { type: 'iframe-navigated' })
    expect(r.state.bridge).toBe('dead')
    expect(r.state.deadReason).toBe('navigated')
    expect(r.effects).toEqual([
      { type: 'teardown-iframe' },
      { type: 'announce', text: STATE_STRINGS.deadManual, mode: 'alert', source: 'preview-dead' },
    ])
  })

  it('仍要渲染：送出 poisoned seq；再次致死時不再自動 rebuild', () => {
    const forced = run(poisoned(), { type: 'force-render', now: 0 })
    expect(forced.effects.slice(0, 2)).toEqual([
      { type: 'sentinel-set' },
      { type: 'send-render', seq: 1, specJson: ok('1').specJson },
    ])
    expect(isAutoRenderStopped(forced.state)).toBe(false)
    const again = run(forced.state, { type: 'iframe-navigated' })
    expect(again.state.bridge).toBe('dead')
    expect(has(again.effects, 'rebuild-iframe')).toBe(false)
    expect(has(again.effects, 'teardown-iframe')).toBe(true)
    // 手動重新載入後，poisoned seq 仍不自動重送
    const reload = run(again.state, { type: 'rebuild-requested' }, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 })
    expect(sends(reload.effects)).toEqual([])
    expect(isAutoRenderStopped(reload.state)).toBe(true)
  })

  it('仍要渲染後尚未確認就手動重新載入：放行作廢，ready 後不重送 poisoned seq', () => {
    const r = run(poisoned(), { type: 'force-render', now: 0 }, { type: 'rebuild-requested' })
    const after = run(r.state, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 })
    expect(sends(after.effects)).toEqual([])
    expect(isAutoRenderStopped(after.state)).toBe(true)
  })

  it('rendering 中已轉 empty 再被導航：沒有可停止的內容，不播「已停止自動渲染」', () => {
    const s = run(ready(), ...parse(1, ok('1')), ...parse(2, rejected('empty'))).state
    const r = run(s, { type: 'iframe-navigated' })
    expect(has(r.effects, 'rebuild-iframe')).toBe(true)
    expect(announces(r.effects)).toEqual([])
    expect(isAutoRenderStopped(r.state)).toBe(false)
  })

  it('仍要渲染成功確認後解除 poison（預覽 current）', () => {
    const r = run(poisoned(), { type: 'force-render', now: 0 }, rendered(1))
    expect(r.state.poisonedSeq).toBeNull()
    expect(previewStatus(r.state)).toBe('current')
  })

  it('仍要渲染：未停止時為 no-op；dead 時先 rebuild、ready 後送出', () => {
    const s = ready()
    const r = run(s, { type: 'force-render', now: 0 })
    expect(r.state).toBe(s)
    expect(r.effects).toEqual([])
    // 造出「dead 且停止」：poisoned → force → 再死
    const dead = run(poisoned(), { type: 'force-render', now: 0 }, { type: 'iframe-navigated' }).state
    // 手動重建後停止中，再按仍要渲染
    const viaDead = run(dead, { type: 'force-render', now: 0 })
    expect(viaDead.effects).toEqual([{ type: 'rebuild-iframe' }])
    expect(viaDead.state.bridge).toBe('creating')
    const sent = run(viaDead.state, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 })
    expect(sends(sent.effects)).toEqual([{ type: 'send-render', seq: 1, specJson: ok('1').specJson }])
  })

  it('只有新 seq（使用者再編輯）恢復自動渲染；不可渲染的新 seq 不恢復', () => {
    const p = poisoned()
    const err = run(p, ...parse(2, syntax([1])))
    expect(sends(err.effects)).toEqual([])
    expect(isAutoRenderStopped(err.state)).toBe(true)
    const r = run(err.state, ...parse(3, ok('3')))
    expect(sends(r.effects)).toEqual([{ type: 'send-render', seq: 3, specJson: ok('3').specJson }])
    expect(isAutoRenderStopped(r.state)).toBe(false)
  })

  it('新 seq 送出後若再被導航，可再自動 rebuild 一次（budget 以新 seq 重新給）', () => {
    const s = run(poisoned(), ...parse(2, ok('2'))).state
    const r = run(s, { type: 'iframe-navigated' })
    expect(has(r.effects, 'rebuild-iframe')).toBe(true)
    expect(r.state.poisonedSeq).toBe(2)
  })

  it('從未送出任何 seq 時的 load#2：自動 rebuild 一次（不 poison、不播），第二次即 dead', () => {
    const s = ready()
    const r = run(s, { type: 'iframe-navigated' })
    expect(r.effects).toEqual([{ type: 'rebuild-iframe' }])
    expect(r.state.poisonedSeq).toBeNull()
    const r2 = run(r.state, { type: 'iframe-loaded', now: 0 }, { type: 'iframe-navigated' })
    expect(r2.state.bridge).toBe('dead')
    expect(has(r2.effects, 'rebuild-iframe')).toBe(false)
  })

  it('creating 或 dead 時的 iframe-navigated 忽略', () => {
    for (const s of [initialState(), run(initialState(), { type: 'iframe-loaded', now: 0 }, { type: 'handshake-check', now: 1e9 }).state]) {
      const r = run(s, { type: 'iframe-navigated' })
      expect(r.state).toBe(s)
      expect(r.effects).toEqual([])
    }
  })
})

// ── rebuild 與 last-renderable ───────────────────────────────────────────

describe('rebuild 與 last-renderable', () => {
  it('手動 rebuild 重送最新的可渲染 spec（不一定是目前內容）', () => {
    const s = run(ready(), ...parse(1, ok('1')), ...parse(2, ok('2')), rendered(2), ...parse(3, rejected('not-object'))).state
    const r = run(s, { type: 'rebuild-requested' }, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 })
    expect(sends(r.effects)).toEqual([{ type: 'send-render', seq: 2, specJson: ok('2').specJson }])
  })

  it('rendering 中 rebuild：解除 watchdog、sentSeq 歸零、新 iframe 重新握手', () => {
    const s = run(ready(), ...parse(1, ok('1'))).state
    const r = run(s, { type: 'rebuild-requested' })
    expect(r.effects).toEqual([{ type: 'disarm-watchdog' }, { type: 'rebuild-iframe' }])
    expect(r.state.bridge).toBe('creating')
    expect(r.state.sentSeq).toBe(0)
    expect(r.state.displayedSeq).toBe(0)
  })

  it('dead（握手逾時）時新的可渲染結果只進待送格，手動重新載入後送出', () => {
    const dead = run(initialState(), { type: 'iframe-loaded', now: 0 }, { type: 'handshake-check', now: 1e9 }).state
    const r = run(dead, ...parse(1, ok('1')))
    expect(sends(r.effects)).toEqual([])
    const back = run(r.state, { type: 'rebuild-requested' }, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 })
    expect(sends(back.effects)).toHaveLength(1)
  })
})

// ── 手動預覽模式 ─────────────────────────────────────────────────────────

describe('手動預覽模式（開機哨兵為 1）', () => {
  it('不自動渲染、打字不退出；按下預覽才送最新的可渲染 spec', () => {
    let s = ready(0, { manualPreview: true })
    expect(previewView(s).manualMode).toBe(true)
    const typed = run(s, ...parse(1, ok('1')), ...parse(2, ok('2')), ...parse(3, ok('3')))
    expect(sends(typed.effects)).toEqual([])
    expect(has(typed.effects, 'sentinel-set')).toBe(false)
    s = typed.state
    expect(previewView(s).manualMode).toBe(true)
    const r = run(s, { type: 'manual-preview', now: 100 })
    expect(r.effects).toEqual([
      { type: 'sentinel-set' },
      { type: 'send-render', seq: 3, specJson: ok('3').specJson },
      { type: 'arm-watchdog', deadline: 100 + WATCHDOG_MS + 1 },
    ])
    expect(previewView(r.state).manualMode).toBe(false)
    // 退出後恢復自動
    const auto = run(r.state, ...parse(4, ok('4')))
    expect(sends(auto.effects)).toHaveLength(1)
  })

  it('手動模式下 rebuild 也不自動送', () => {
    const s = run(ready(0, { manualPreview: true }), ...parse(1, ok('1'))).state
    const r = run(s, { type: 'rebuild-requested' }, { type: 'iframe-loaded', now: 0 }, { type: 'bridge-ready', now: 0 })
    expect(sends(r.effects)).toEqual([])
  })

  it('握手前按下預覽：退出模式，ready 時送出', () => {
    const s = run(initialState({ manualPreview: true }), { type: 'iframe-loaded', now: 0 }, ...parse(1, ok('1'))).state
    const pressed = run(s, { type: 'manual-preview', now: 0 })
    expect(sends(pressed.effects)).toEqual([])
    expect(previewView(pressed.state).manualMode).toBe(false)
    const r = run(pressed.state, { type: 'bridge-ready', now: 0 })
    expect(sends(r.effects)).toHaveLength(1)
  })

  it('非手動模式時 manual-preview 為 no-op', () => {
    const s = ready()
    const r = run(s, { type: 'manual-preview', now: 0 })
    expect(r.state).toBe(s)
    expect(r.effects).toEqual([])
  })
})

// ── 播報規則 ─────────────────────────────────────────────────────────────

describe('播報規則', () => {
  it('syntax-error：進入時播；錯誤數與第一個錯誤行號不變不播；任一改變再播', () => {
    const s0 = ready()
    const a = run(s0, ...parse(1, syntax([3, 7])))
    expect(announces(a.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.syntaxError(2, 3), mode: 'polite' }])
    const same = run(a.state, ...parse(2, syntax([3, 9])))
    expect(announces(same.effects)).toEqual([])
    const count = run(same.state, ...parse(3, syntax([3, 9, 10])))
    expect(announces(count.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.syntaxError(3, 3), mode: 'polite' }])
    const line = run(count.state, ...parse(4, syntax([4, 9, 10])))
    expect(announces(line.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.syntaxError(3, 4), mode: 'polite' }])
  })

  it('syntax-error 的錯誤數只計 severity error；沒有行號時文字不含行號', () => {
    const o: ParseOutcome = {
      kind: 'syntax-error',
      source: 'json',
      diagnostics: [
        { severity: 'warning', message: 'w', line: 1 },
        { severity: 'error', message: 'e' },
      ],
    }
    const r = run(ready(), ...parse(1, o))
    expect(announces(r.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.syntaxError(1, undefined), mode: 'polite' }])
    expect(STATE_STRINGS.syntaxError(1, undefined)).not.toContain('行')
  })

  it('empty 永不播', () => {
    const r = run(ready(), ...parse(1, syntax([1])), ...parse(2, rejected('empty')), ...parse(3, rejected('empty')))
    expect(announces(r.effects)).toHaveLength(1) // 只有 syntax-error 那次
  })

  it.each([
    ['not-object', STATE_STRINGS.notObject],
    ['multi-document', STATE_STRINGS.multiDocument],
    ['normalize-rejected', STATE_STRINGS.normalizeRejected],
  ] as const)('%s：進入時播一次，持續同類不重播，離開再進入再播', (kind, text) => {
    const r = run(ready(), ...parse(1, rejected(kind)), ...parse(2, rejected(kind)))
    expect(announces(r.effects)).toEqual([{ type: 'announce', text, mode: 'polite' }])
    const again = run(r.state, ...parse(3, ok('3')), ...parse(4, rejected(kind)))
    expect(announces(again.effects)).toEqual([{ type: 'announce', text, mode: 'polite' }])
  })

  it('object-unknown-version：播一次提示', () => {
    const r = run(ready(), ...parse(1, unknownVersion()), ...parse(2, unknownVersion()))
    expect(announces(r.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.unknownVersion, mode: 'polite' }])
  })

  it('worker-timeout 播一次（polite）；worker-failed 以 alert 播一次', () => {
    const t = run(ready(), ...parse(1, timeout), ...parse(2, timeout))
    expect(announces(t.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.workerTimeout, mode: 'polite' }])
    const f = run(t.state, ...parse(3, failed), ...parse(4, failed))
    expect(announces(f.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.workerFailed, mode: 'alert', source: 'parse' }])
  })

  it('T3.0：request-rejected（Worker 拒收超長內容）播一次「內容超過上限，無法解析」（polite，不是 alert）；過期規則；恢復時播「預覽已更新」', () => {
    const rejected: ClientOutcome = { kind: 'request-rejected' }
    const base = run(ready(), ...parse(1, ok('1')), rendered(1)).state
    const r = run(base, ...parse(2, rejected), ...parse(3, rejected))
    expect(announces(r.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.requestRejected, mode: 'polite' }])
    expect(STATE_STRINGS.requestRejected).toBe('內容超過上限，無法解析')
    expect(previewStatus(r.state)).toBe('stale')
    expect(has(r.effects, 'send-render')).toBe(false)
    const back = run(r.state, ...parse(4, ok('4')), rendered(4))
    expect(announces(back.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.previewUpdated, mode: 'polite' }])
    // 沒有上一次成功時顯示說明
    expect(previewView(run(ready(), ...parse(1, rejected)).state).overlay).toBe('explain')
  })

  describe('T3.8（U18）：specJson 超過預覽上限', () => {
    function big(units = 16_000_001, kind: 'ok' | 'object-unknown-version' = 'ok'): ParseOutcome {
      return {
        kind,
        source: 'yaml',
        version: kind === 'ok' ? { field: 'openapi', raw: '3.0.0' } : null,
        previewTooLarge: { units, maxUnits: 16_000_000 },
        unsafeIntegers: [],
        unsafeIntegerTotal: 0,
        degraded: [],
      }
    }
    const tooLargeText = (units: number) => STATE_STRINGS.previewTooLarge(units, 16_000_000)

    it('idle：不送 render、不設哨兵、不武裝 watchdog、bridge 留 idle、不 poison；保留上一次成功畫面（stale）；polite 播一次（大小改變不重播）', () => {
      const base = run(ready(), ...parse(1, ok('1')), rendered(1)).state
      const r = run(base, ...parse(2, big(16_000_001)), ...parse(3, big(20_000_000)))
      expect(sends(r.effects)).toEqual([])
      expect(has(r.effects, 'sentinel-set')).toBe(false)
      expect(has(r.effects, 'arm-watchdog')).toBe(false)
      expect(r.state.bridge).toBe('idle')
      expect(r.state.watchdogBase).toBeNull()
      expect(r.state.poisonedSeq).toBeNull()
      expect(r.state.lastRenderable?.seq).toBe(1)
      expect(r.state.displayedSeq).toBe(1)
      expect(previewStatus(r.state)).toBe('stale')
      expect(announces(r.effects)).toEqual([{ type: 'announce', text: tooLargeText(16_000_001), mode: 'polite' }])
      const v = previewView(r.state)
      expect(v.overlay).toBeNull()
      expect(v.tooLarge).toEqual({ units: 20_000_000, maxUnits: 16_000_000 })
    })

    it('ok → 太大 → ok：太大時播報；恢復為可預覽的 ok 後在 current 時播「預覽已更新」', () => {
      const base = run(ready(), ...parse(1, ok('1')), rendered(1)).state
      const tooBig = run(base, ...parse(2, big()))
      expect(announces(tooBig.effects)).toEqual([{ type: 'announce', text: tooLargeText(16_000_001), mode: 'polite' }])
      const back = run(tooBig.state, ...parse(3, ok('3')))
      expect(sends(back.effects)).toEqual([{ type: 'send-render', seq: 3, specJson: ok('3').specJson }])
      expect(announces(back.effects)).toEqual([])
      const done = run(back.state, rendered(3))
      expect(announces(done.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.previewUpdated, mode: 'polite' }])
      expect(previewView(done.state).tooLarge).toBeNull()
    })

    it('語法錯誤 → 太大：不武裝「預覽已更新」（太大不是可預覽的恢復）', () => {
      const base = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, syntax([1]))).state
      const r = run(base, ...parse(3, big()))
      expect(r.state.announceOnCurrent).toBe(false)
      expect(announces(r.effects)).toEqual([{ type: 'announce', text: tooLargeText(16_000_001), mode: 'polite' }])
    })

    it('沒有上一次成功畫面：none＋explain 覆蓋層；object-unknown-version 亦同（播太大，不播缺版本）', () => {
      const r = run(ready(), ...parse(1, big(16_000_001, 'object-unknown-version')))
      expect(previewStatus(r.state)).toBe('none')
      expect(previewView(r.state).overlay).toBe('explain')
      expect(previewView(r.state).tooLarge).toEqual({ units: 16_000_001, maxUnits: 16_000_000 })
      expect(announces(r.effects)).toEqual([{ type: 'announce', text: tooLargeText(16_000_001), mode: 'polite' }])
      expect(sends(r.effects)).toEqual([])
    })

    it('rendering 舊 seq 時到達：不重設 watchdog、不送；舊 seq 的 rendered 照常收尾 → idle、stale', () => {
      const s = run(ready(), ...parse(1, ok('1'))).state
      expect(s.bridge).toBe('rendering')
      const r = run(s, ...parse(2, big(16_000_001, 'ok'), 500))
      expect(r.effects.filter((e) => e.type === 'arm-watchdog' || e.type === 'send-render')).toEqual([])
      expect(r.state.watchdogBase).toBe(s.watchdogBase)
      const done = run(r.state, rendered(1, 600))
      expect(done.state.bridge).toBe('idle')
      expect(previewStatus(done.state)).toBe('stale')
      expect(done.state.poisonedSeq).toBeNull()
    })

    it('太大狀態下手動重新載入：只重送上一次可渲染的 seq（不是太大者）；之後 stale、tooLarge 仍在、不 poison', () => {
      const base = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, big())).state
      const r = run(base, { type: 'rebuild-requested' }, { type: 'iframe-loaded', now: 1 }, { type: 'bridge-ready', now: 1 })
      expect(sends(r.effects)).toEqual([{ type: 'send-render', seq: 1, specJson: ok('1').specJson }])
      const done = run(r.state, rendered(1, 2))
      expect(previewStatus(done.state)).toBe('stale')
      expect(previewView(done.state).tooLarge).toEqual({ units: 16_000_001, maxUnits: 16_000_000 })
      expect(done.state.poisonedSeq).toBeNull()
    })

    it('handshaking 期間到達：ready 時沒有可送的（太大者不進待送格）', () => {
      const s = run(initialState(), { type: 'iframe-loaded', now: 0 }, ...parse(1, big())).state
      const r = run(s, { type: 'bridge-ready', now: 1 })
      expect(sends(r.effects)).toEqual([])
      expect(r.state.bridge).toBe('idle')
    })
  })

  it('ok：正常更新不播；從錯誤恢復時在預覽確認為 current 時播「預覽已更新」', () => {
    const plain = run(ready(), ...parse(1, ok('1')), rendered(1), ...parse(2, ok('2')), rendered(2))
    expect(announces(plain.effects)).toEqual([])
    const err = run(plain.state, ...parse(3, syntax([1]))).state
    const fixedParse = run(err, ...parse(4, ok('4')))
    expect(announces(fixedParse.effects)).toEqual([]) // parse 當下不播（尚未更新）
    const done = run(fixedParse.state, rendered(4))
    expect(announces(done.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.previewUpdated, mode: 'polite' }])
    // 只播一次
    const next = run(done.state, ...parse(5, ok('5')), rendered(5))
    expect(announces(next.effects)).toEqual([])
  })

  it('恢復期間連打多個 ok：最後確認為 current 時播一次；確認的是舊 seq（stale）不播', () => {
    const err = run(ready(), ...parse(1, syntax([1]))).state
    const r = run(err, ...parse(2, ok('2')), ...parse(3, ok('3')), rendered(2))
    expect(announces(r.effects)).toEqual([])
    const r2 = run(r.state, rendered(3))
    expect(announces(r2.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.previewUpdated, mode: 'polite' }])
  })

  it('恢復後又進入錯誤：不播「預覽已更新」', () => {
    const err = run(ready(), ...parse(1, syntax([1]))).state
    const r = run(err, ...parse(2, ok('2')), ...parse(3, syntax([5])), rendered(2))
    expect(announces(r.effects).map((e) => (e.type === 'announce' ? e.text : ''))).toEqual([STATE_STRINGS.syntaxError(1, 5)])
  })

  it('從 worker 失敗恢復也算從錯誤恢復；從 empty 恢復不算', () => {
    const fromFail = run(ready(), ...parse(1, timeout), ...parse(2, ok('2')), rendered(2))
    expect(announces(fromFail.effects).at(-1)).toEqual({ type: 'announce', text: STATE_STRINGS.previewUpdated, mode: 'polite' })
    const fromEmpty = run(ready(), ...parse(1, rejected('empty')), ...parse(2, ok('2')), rendered(2))
    expect(announces(fromEmpty.effects)).toEqual([])
  })

  it('too-long：播一次；內容未變（未再排程解析）前重複不播，排程後再發生再播', () => {
    const r = run(ready(), { type: 'too-long' }, { type: 'too-long' })
    expect(announces(r.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.tooLong, mode: 'polite' }])
    const later = run(r.state, { type: 'parse-scheduled', seq: 1 }, { type: 'too-long' })
    expect(announces(later.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.tooLong, mode: 'polite' }])
  })

  it('language-off 播一次、language-on 不播；再次關閉再播', () => {
    const r = run(ready(), { type: 'language-off' }, { type: 'language-off' }, { type: 'language-on' }, { type: 'language-on' })
    expect(announces(r.effects)).toEqual([{ type: 'announce', text: STATE_STRINGS.languageOff, mode: 'polite' }])
    const again = run(r.state, { type: 'language-off' })
    expect(announces(again.effects)).toHaveLength(1)
  })

  it('too-long／language 事件不影響預覽狀態', () => {
    const s = run(ready(), ...parse(1, ok('1')), rendered(1)).state
    const r = run(s, { type: 'too-long' }, { type: 'language-off' }, { type: 'language-on' })
    expect(previewStatus(r.state)).toBe('current')
    expect(sends(r.effects)).toEqual([])
  })

  it('使用者可見字串集中於 STATE_STRINGS（PLAN 原文者逐字）', () => {
    expect(STATE_STRINGS.previewUpdated).toBe('預覽已更新')
    expect(STATE_STRINGS.tooLong).toBe('內容超過上限，變更未套用')
    expect(STATE_STRINGS.languageOff).toBe('文件較大，已關閉語法高亮')
    expect(STATE_STRINGS.staleBadge).toBe('預覽已過期')
    expect(STATE_STRINGS.emptyOverlay).toBe('尚無內容')
    expect(STATE_STRINGS.forceRender).toBe('仍要渲染')
    expect(STATE_STRINGS.reloadPreview).toBe('重新載入預覽')
    expect(STATE_STRINGS.manualHint).toBe('按下預覽以渲染')
  })
})

// ── 純度 ─────────────────────────────────────────────────────────────────

describe('純度', () => {
  it('不改寫輸入 state（深凍結下可運作），同一輸入得同一輸出', () => {
    const s = deepFreeze(run(ready(), ...parse(1, ok('1'))).state)
    const e: StateEvent = rendered(1, 5)
    const a = reduce(s, e)
    const b = reduce(s, e)
    expect(a).toEqual(b)
  })
})
