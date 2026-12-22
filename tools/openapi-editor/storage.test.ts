// @vitest-environment node
/**
 * T1.7（(internal design doc) R6、〈草稿（R6）〉；TASKS.md
 * T1.7）：草稿信封／autosave 偏好／render-pending 哨兵三把 key 的讀寫與
 * `storage` 事件分類。
 *
 * 假 storage 以共用 `Map` 模擬同 origin 的 localStorage：每個「分頁」拿到
 * 各自的 Storage 物件（瀏覽器中每個 window 的 `localStorage` 也是不同物件，
 * `StorageEvent.storageArea` 指向接收端自己的那一個），寫入只在值真的改變
 * 時才廣播，且只送給**其他**分頁——與瀏覽器行為一致，避免兩分頁測試建立在
 * 瀏覽器沒有的行為上。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUTOSAVE_KEY,
  AUTOSAVE_OFF_SENTINEL,
  DRAFT_ENVELOPE_VERSION,
  DRAFT_KEY,
  DRAFT_MAX_UNITS,
  RENDER_PENDING_KEY,
  RENDER_PENDING_SENTINEL,
  classifyStorageEvent,
  createDraftStore,
  parseDraftEnvelope,
  type StorageChange,
  type StorageEventLike,
  type StorageEventSource,
  type StorageLike,
} from './storage.js'

// ── 型別相容（只在 tsc 檢查，不執行）：真實 Window／Storage 可直接注入 ──
export function typeOnlyCompat(w: Window, s: Storage, e: StorageEvent): void {
  const source: StorageEventSource = w
  const storage: StorageLike = s
  const ev: StorageEventLike = e
  void source
  void storage
  void ev
}

// ── 假 storage ──

type Listener = (e: StorageEventLike) => void

interface Faults {
  get?: (key: string) => boolean
  set?: (key: string, value: string) => Error | null
  remove?: (key: string) => boolean
}

interface Tab {
  storage: StorageLike
  source: StorageEventSource
  faults: Faults
  log: string[]
  listenerCount(): number
}

function createBus() {
  const data = new Map<string, string>()
  const tabs: Array<{ storage: StorageLike; listeners: Set<Listener> }> = []

  const broadcast = (origin: StorageLike, key: string | null, oldValue: string | null, newValue: string | null) => {
    for (const t of tabs) {
      if (t.storage === origin) continue
      for (const l of [...t.listeners]) l({ key, oldValue, newValue, storageArea: t.storage })
    }
  }

  function tab(): Tab {
    const faults: Faults = {}
    const log: string[] = []
    const listeners = new Set<Listener>()
    const storage: StorageLike = {
      getItem(key) {
        log.push(`get ${key}`)
        if (faults.get?.(key)) throw new DOMException('denied', 'SecurityError')
        return data.has(key) ? data.get(key)! : null
      },
      setItem(key, value) {
        log.push(`set ${key}`)
        const err = faults.set?.(key, value)
        if (err) throw err
        const old = data.has(key) ? data.get(key)! : null
        data.set(key, String(value))
        if (old !== value) broadcast(storage, key, old, value)
      },
      removeItem(key) {
        log.push(`remove ${key}`)
        if (faults.remove?.(key)) throw new DOMException('denied', 'SecurityError')
        if (!data.has(key)) return
        const old = data.get(key)!
        data.delete(key)
        broadcast(storage, key, old, null)
      },
    }
    const source: StorageEventSource = {
      addEventListener(type, listener) {
        if (type === 'storage') listeners.add(listener)
      },
      removeEventListener(type, listener) {
        if (type === 'storage') listeners.delete(listener)
      },
    }
    tabs.push({ storage, listeners })
    return { storage, source, faults, log, listenerCount: () => listeners.size }
  }

  /** 模擬某分頁呼叫 `localStorage.clear()`：其他分頁收到 key=null。 */
  function clearFrom(origin: Tab) {
    data.clear()
    broadcast(origin.storage, null, null, null)
  }

  return { data, tab, clearFrom }
}

const quota = () => new DOMException('full', 'QuotaExceededError')
const envelope = (v: unknown) => JSON.stringify(v)
const good = { v: 1, name: 'api.yml', text: 'openapi: 3.1.0\n' }

afterEach(() => {
  vi.resetModules()
})

describe('key 常數與 sentinel', () => {
  it('字面值', () => {
    expect(DRAFT_KEY).toBe('clientkit-openapi-editor-draft')
    expect(AUTOSAVE_KEY).toBe('clientkit-openapi-editor-autosave')
    expect(RENDER_PENDING_KEY).toBe('clientkit-openapi-editor-render-pending')
    expect(AUTOSAVE_OFF_SENTINEL).toBe('0')
    expect(RENDER_PENDING_SENTINEL).toBe('1')
    expect(DRAFT_ENVELOPE_VERSION).toBe(1)
    expect(DRAFT_MAX_UNITS).toBe(1_000_000)
  })
})

describe('parseDraftEnvelope：讀取端不可信，白名單驗證', () => {
  it('合法信封 → 全新 { base, yml, text } 物件', () => {
    const draft = parseDraftEnvelope(envelope(good))
    expect(draft).toEqual({ base: 'api', yml: true, text: 'openapi: 3.1.0\n' })
    expect(Object.keys(draft!)).toEqual(['base', 'yml', 'text'])
  })

  it('name 讀回再過 sanitizeBasename', () => {
    expect(parseDraftEnvelope(envelope({ v: 1, name: 'C:\\x\\CON.backup.yml', text: '' }))).toEqual({
      base: 'CON_.backup',
      yml: true,
      text: '',
    })
    expect(parseDraftEnvelope(envelope({ v: 1, name: '\u202E<>', text: 'a' }))).toEqual({
      base: 'openapi',
      yml: false,
      text: 'a',
    })
    expect(parseDraftEnvelope(envelope({ v: 1, name: 'x'.repeat(5000), text: 'a' }))!.base).toBe('x'.repeat(100))
  })

  it('text 長度恰為上限可接受，超過一個 unit 拒絕', () => {
    const atCap = 'a'.repeat(DRAFT_MAX_UNITS)
    expect(parseDraftEnvelope(envelope({ v: 1, name: 'a.yaml', text: atCap }))?.text.length).toBe(DRAFT_MAX_UNITS)
    expect(parseDraftEnvelope(envelope({ v: 1, name: 'a.yaml', text: atCap + 'a' }))).toBeNull()
  })

  const BAD: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['數字', 123],
    ['物件（非字串）', good],
    ['空字串', ''],
    ['非 JSON', 'not json'],
    ['截斷 JSON', '{"v":1,"name":"a"'],
    ['JSON null', 'null'],
    ['JSON 陣列', '[]'],
    ['JSON 陣列含信封', envelope([good])],
    ['JSON 字串', '"str"'],
    ['JSON 數字', '1'],
    ['JSON true', 'true'],
    ['v:2', envelope({ ...good, v: 2 })],
    ['v:0', envelope({ ...good, v: 0 })],
    ["v:'1'", envelope({ ...good, v: '1' })],
    ['v:1.5', envelope({ ...good, v: 1.5 })],
    ['v:true', envelope({ ...good, v: true })],
    ['v:null', envelope({ ...good, v: null })],
    ['缺 v', envelope({ name: 'a', text: 'b' })],
    ['缺 name', envelope({ v: 1, text: 'b' })],
    ['缺 text', envelope({ v: 1, name: 'a' })],
    ['name 數字', envelope({ ...good, name: 5 })],
    ['name null', envelope({ ...good, name: null })],
    ['name 陣列', envelope({ ...good, name: ['a'] })],
    ['text null', envelope({ ...good, text: null })],
    ['text 物件', envelope({ ...good, text: {} })],
    ['text 數字', envelope({ ...good, text: 1 })],
    ['多餘欄位', envelope({ ...good, extra: 1 })],
    ['__proto__ 欄位（前）', '{"__proto__":{"polluted":1},"v":1,"name":"a","text":"b"}'],
    ['__proto__ 欄位（後）', '{"v":1,"name":"a","text":"b","__proto__":{"v":1}}'],
    ['constructor 欄位', '{"v":1,"name":"a","text":"b","constructor":{"prototype":{"polluted":1}}}'],
    ['text 超長', envelope({ ...good, text: 'a'.repeat(DRAFT_MAX_UNITS + 1) })],
  ]

  it.each(BAD)('%s → null', (_label, raw) => {
    expect(parseDraftEnvelope(raw)).toBeNull()
  })

  it('__proto__ 信封不污染 Object.prototype', () => {
    parseDraftEnvelope('{"__proto__":{"polluted":1},"v":1,"name":"a","text":"b"}')
    parseDraftEnvelope('{"v":1,"name":"a","text":"b","constructor":{"prototype":{"polluted":1}}}')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('autosave 偏好：fail-open（只有 "0" 是關閉）', () => {
  it.each([
    ['缺失', null, true],
    ["'0'", '0', false],
    ["'1'", '1', true],
    ["''", '', true],
    ["' 0'", ' 0', true],
    ["'00'", '00', true],
    ["'false'", 'false', true],
    ["'off'", 'off', true],
  ] as const)('%s → on=%s', (_label, value, on) => {
    const bus = createBus()
    const t = bus.tab()
    if (value !== null) bus.data.set(AUTOSAVE_KEY, value)
    expect(createDraftStore(t.storage).isAutosaveOn()).toBe(on)
  })

  it('getItem 擲錯 → 開啟', () => {
    const t = createBus().tab()
    t.faults.get = () => true
    expect(createDraftStore(t.storage).isAutosaveOn()).toBe(true)
  })

  it('storage 不可用（null）→ 開啟', () => {
    expect(createDraftStore(null).isAutosaveOn()).toBe(true)
  })
})

describe('setAutosave', () => {
  it('關閉：先寫 "0" 再刪草稿，回報已持久化', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(DRAFT_KEY, envelope(good))
    const store = createDraftStore(t.storage)
    t.log.length = 0
    expect(store.setAutosave(false)).toBe(true)
    expect(bus.data.get(AUTOSAVE_KEY)).toBe('0')
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
    expect(t.log.indexOf(`set ${AUTOSAVE_KEY}`)).toBeLessThan(t.log.indexOf(`remove ${DRAFT_KEY}`))
  })

  it('關閉：連帶刪哨兵（T3.0，review N9：之後的新草稿不得沿用殘留的 \'1\'）', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(DRAFT_KEY, envelope(good))
    bus.data.set(RENDER_PENDING_KEY, '1')
    const store = createDraftStore(t.storage)
    t.log.length = 0
    expect(store.setAutosave(false)).toBe(true)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
    expect(t.log.indexOf(`remove ${DRAFT_KEY}`)).toBeLessThan(t.log.indexOf(`remove ${RENDER_PENDING_KEY}`))
    // 重新開啟後寫入新草稿：沒有哨兵
    store.setAutosave(true)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'new' })).toBe('saved')
    expect(store.isRenderPending()).toBe(false)
  })

  it('關閉：配額滿導致第一次寫 "0" 失敗 → 刪草稿釋出空間後重試成功', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(DRAFT_KEY, envelope(good))
    t.faults.set = () => (bus.data.has(DRAFT_KEY) ? quota() : null)
    const store = createDraftStore(t.storage)
    expect(store.setAutosave(false)).toBe(true)
    expect(bus.data.get(AUTOSAVE_KEY)).toBe('0')
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
  })

  it('關閉：寫入恆失敗 → 回報未持久化，但草稿仍被刪除', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(DRAFT_KEY, envelope(good))
    t.faults.set = () => quota()
    expect(createDraftStore(t.storage).setAutosave(false)).toBe(false)
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
    expect(bus.data.has(AUTOSAVE_KEY)).toBe(false)
  })

  it('關閉：removeItem 也擲錯 → 不拋出', () => {
    const bus = createBus()
    const t = bus.tab()
    t.faults.remove = () => true
    expect(createDraftStore(t.storage).setAutosave(false)).toBe(true)
  })

  it('開啟：移除 key（不寫任何值），草稿不動', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(AUTOSAVE_KEY, '0')
    bus.data.set(DRAFT_KEY, 'x')
    const store = createDraftStore(t.storage)
    t.log.length = 0
    expect(store.setAutosave(true)).toBe(true)
    expect(bus.data.has(AUTOSAVE_KEY)).toBe(false)
    expect(bus.data.get(DRAFT_KEY)).toBe('x')
    expect(t.log).toEqual([`remove ${AUTOSAVE_KEY}`])
  })

  it('開啟：removeItem 擲錯 → false', () => {
    const t = createBus().tab()
    t.faults.remove = () => true
    expect(createDraftStore(t.storage).setAutosave(true)).toBe(false)
  })

  it('storage null → false', () => {
    expect(createDraftStore(null).setAutosave(false)).toBe(false)
    expect(createDraftStore(null).setAutosave(true)).toBe(false)
  })
})

describe('writeDraft／readDraft／deleteDraft', () => {
  it('寫入信封 { v:1, name: draftName, text } 並可讀回', () => {
    const bus = createBus()
    const store = createDraftStore(bus.tab().storage)
    expect(store.writeDraft({ base: 'Pet Store', yml: true, text: 'a: 1\n' })).toBe('saved')
    expect(JSON.parse(bus.data.get(DRAFT_KEY)!)).toEqual({ v: 1, name: 'Pet Store.yml', text: 'a: 1\n' })
    expect(store.readDraft()).toEqual({ base: 'Pet Store', yml: true, text: 'a: 1\n' })
    expect(store.writeDraft({ base: 'a.yaml', yml: false, text: '{}' })).toBe('saved')
    expect(store.readDraft()).toEqual({ base: 'a.yaml', yml: false, text: '{}' })
  })

  it('每次寫入前重讀 autosave：讀到 "0" 不寫並回報 autosave-off', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(AUTOSAVE_KEY, '0')
    const store = createDraftStore(t.storage)
    t.log.length = 0
    expect(store.writeDraft({ base: 'a', yml: false, text: 'x' })).toBe('autosave-off')
    expect(t.log).toEqual([`get ${AUTOSAVE_KEY}`])
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
  })

  it('兩次寫入之間偏好被（其他分頁）改成 "0" → 第二次不寫', () => {
    const bus = createBus()
    const store = createDraftStore(bus.tab().storage)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'v1' })).toBe('saved')
    bus.data.set(AUTOSAVE_KEY, '0')
    bus.data.delete(DRAFT_KEY)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'v2' })).toBe('autosave-off')
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
  })

  it('偏好讀取擲錯 → fail-open 照寫', () => {
    const bus = createBus()
    const t = bus.tab()
    t.faults.get = (key) => key === AUTOSAVE_KEY
    expect(createDraftStore(t.storage).writeDraft({ base: 'a', yml: false, text: 'x' })).toBe('saved')
    expect(bus.data.has(DRAFT_KEY)).toBe(true)
  })

  it('text 恰為上限 → saved；超過 → 刪舊草稿並回報 too-large', () => {
    const bus = createBus()
    const store = createDraftStore(bus.tab().storage)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'a'.repeat(DRAFT_MAX_UNITS) })).toBe('saved')
    expect(store.readDraft()?.text.length).toBe(DRAFT_MAX_UNITS)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'b'.repeat(DRAFT_MAX_UNITS + 1) })).toBe('too-large')
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
    expect(store.readDraft()).toBeNull()
  })

  it.each([
    ['QuotaExceededError', quota],
    ['SecurityError', () => new DOMException('denied', 'SecurityError')],
    ['一般 Error', () => new Error('boom')],
  ] as const)('setItem 擲 %s → 刪舊草稿並回報 failed', (_label, make) => {
    const bus = createBus()
    const t = bus.tab()
    const store = createDraftStore(t.storage)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'old' })).toBe('saved')
    t.faults.set = (key) => (key === DRAFT_KEY ? make() : null)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'new' })).toBe('failed')
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
    expect(store.readDraft()).toBeNull()
  })

  it('setItem 與 removeItem 都擲錯 → failed、不拋出', () => {
    const t = createBus().tab()
    t.faults.set = () => quota()
    t.faults.remove = () => true
    expect(createDraftStore(t.storage).writeDraft({ base: 'a', yml: false, text: 'x' })).toBe('failed')
  })

  it('storage null → failed／readDraft null／deleteDraft false', () => {
    const store = createDraftStore(null)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'x' })).toBe('failed')
    expect(store.readDraft()).toBeNull()
    expect(store.deleteDraft()).toBe(false)
    expect(store.hasDraft()).toBe(false)
  })

  it('readDraft：壞信封視為無草稿且不改動 storage', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(DRAFT_KEY, envelope({ ...good, v: 2 }))
    const store = createDraftStore(t.storage)
    t.log.length = 0
    expect(store.readDraft()).toBeNull()
    expect(t.log).toEqual([`get ${DRAFT_KEY}`])
    expect(bus.data.has(DRAFT_KEY)).toBe(true)
  })

  it('readDraft：getItem 擲錯 → null', () => {
    const t = createBus().tab()
    t.faults.get = () => true
    expect(createDraftStore(t.storage).readDraft()).toBeNull()
  })

  it('deleteDraft（清空）：刪草稿，連帶刪哨兵（T3.0，review N9）；不動偏好', () => {
    const bus = createBus()
    const store = createDraftStore(bus.tab().storage)
    store.writeDraft({ base: 'a', yml: false, text: 'x' })
    bus.data.set(RENDER_PENDING_KEY, '1')
    bus.data.set(AUTOSAVE_KEY, 'whatever')
    expect(store.deleteDraft()).toBe(true)
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
    expect(bus.data.get(AUTOSAVE_KEY)).toBe('whatever')
  })

  it('deleteDraft：草稿本來就不存在也刪哨兵（殘留的哨兵沒有對象）', () => {
    const bus = createBus()
    bus.data.set(RENDER_PENDING_KEY, '1')
    expect(createDraftStore(bus.tab().storage).deleteDraft()).toBe(true)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('deleteDraft：草稿 removeItem 擲錯 → 不刪哨兵（草稿還在，哨兵仍是它的）', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(DRAFT_KEY, envelope(good))
    bus.data.set(RENDER_PENDING_KEY, '1')
    t.faults.remove = (key) => key === DRAFT_KEY
    expect(createDraftStore(t.storage).deleteDraft()).toBe(false)
    expect(bus.data.get(RENDER_PENDING_KEY)).toBe('1')
  })

  it('writeDraft 失敗刪舊草稿（too-large、failed）時同樣刪哨兵', () => {
    const bus = createBus()
    const t = bus.tab()
    const store = createDraftStore(t.storage)
    store.writeDraft({ base: 'a', yml: false, text: 'x' })
    bus.data.set(RENDER_PENDING_KEY, '1')
    expect(store.writeDraft({ base: 'a', yml: false, text: 'b'.repeat(DRAFT_MAX_UNITS + 1) })).toBe('too-large')
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)

    store.writeDraft({ base: 'a', yml: false, text: 'x' })
    bus.data.set(RENDER_PENDING_KEY, '1')
    t.faults.set = (key) => (key === DRAFT_KEY ? quota() : null)
    expect(store.writeDraft({ base: 'a', yml: false, text: 'y' })).toBe('failed')
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('deleteDraft：removeItem 擲錯 → false', () => {
    const t = createBus().tab()
    t.faults.remove = () => true
    expect(createDraftStore(t.storage).deleteDraft()).toBe(false)
  })

  it('hasDraft 只看 key 是否存在；getItem 擲錯 → false', () => {
    const bus = createBus()
    const t = bus.tab()
    const store = createDraftStore(t.storage)
    expect(store.hasDraft()).toBe(false)
    bus.data.set(DRAFT_KEY, 'garbage')
    expect(store.hasDraft()).toBe(true)
    t.faults.get = () => true
    expect(store.hasDraft()).toBe(false)
  })
})

describe('render-pending 開機哨兵', () => {
  it('無草稿 → 不寫', () => {
    const bus = createBus()
    const store = createDraftStore(bus.tab().storage)
    expect(store.markRenderPending()).toBe(false)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('有草稿且 autosave 開 → 寫 "1"', () => {
    const bus = createBus()
    const store = createDraftStore(bus.tab().storage)
    store.writeDraft({ base: 'a', yml: false, text: 'x' })
    expect(store.markRenderPending()).toBe(true)
    expect(bus.data.get(RENDER_PENDING_KEY)).toBe('1')
    expect(store.isRenderPending()).toBe(true)
  })

  it('有草稿但 autosave 關 → 不寫', () => {
    const bus = createBus()
    bus.data.set(DRAFT_KEY, envelope(good))
    bus.data.set(AUTOSAVE_KEY, '0')
    const store = createDraftStore(bus.tab().storage)
    expect(store.markRenderPending()).toBe(false)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('autosave 關閉後草稿被刪 → 之後不再寫哨兵', () => {
    const bus = createBus()
    const store = createDraftStore(bus.tab().storage)
    store.writeDraft({ base: 'a', yml: false, text: 'x' })
    store.setAutosave(false)
    expect(store.markRenderPending()).toBe(false)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
  })

  it('setItem 擲錯 → false、不拋出', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(DRAFT_KEY, envelope(good))
    t.faults.set = () => quota()
    expect(createDraftStore(t.storage).markRenderPending()).toBe(false)
  })

  it('clearRenderPending 無條件 removeItem（autosave 關、無草稿亦然）', () => {
    const bus = createBus()
    const t = bus.tab()
    bus.data.set(RENDER_PENDING_KEY, '1')
    bus.data.set(AUTOSAVE_KEY, '0')
    const store = createDraftStore(t.storage)
    t.log.length = 0
    store.clearRenderPending()
    expect(t.log).toEqual([`remove ${RENDER_PENDING_KEY}`])
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
    t.faults.remove = () => true
    expect(() => store.clearRenderPending()).not.toThrow()
    expect(() => createDraftStore(null).clearRenderPending()).not.toThrow()
  })

  it.each([
    ['缺失', null, false],
    ["'1'", '1', true],
    ["'0'", '0', false],
    ["'true'", 'true', false],
    ["' 1'", ' 1', false],
  ] as const)('isRenderPending %s → %s', (_label, value, pending) => {
    const bus = createBus()
    if (value !== null) bus.data.set(RENDER_PENDING_KEY, value)
    expect(createDraftStore(bus.tab().storage).isRenderPending()).toBe(pending)
  })

  it('isRenderPending：讀取擲錯或 storage 不可用 → true（保守：不自動渲染）', () => {
    const t = createBus().tab()
    t.faults.get = () => true
    expect(createDraftStore(t.storage).isRenderPending()).toBe(true)
    expect(createDraftStore(null).isRenderPending()).toBe(true)
  })
})

describe('classifyStorageEvent', () => {
  const area: StorageLike = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  const other: StorageLike = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  const ev = (key: string | null, newValue: string | null, storageArea: unknown = area): StorageEventLike => ({
    key,
    newValue,
    storageArea,
  })

  it.each<[string, StorageEventLike, StorageChange | null]>([
    ['autosave → "0"', ev(AUTOSAVE_KEY, '0'), { kind: 'autosave', on: false }],
    ['autosave 移除', ev(AUTOSAVE_KEY, null), { kind: 'autosave', on: true }],
    ['autosave 怪值', ev(AUTOSAVE_KEY, 'off'), { kind: 'autosave', on: true }],
    ['draft 寫入', ev(DRAFT_KEY, envelope(good)), { kind: 'draft-changed' }],
    ['draft 寫入壞值', ev(DRAFT_KEY, 'garbage'), { kind: 'draft-changed' }],
    ['draft 移除', ev(DRAFT_KEY, null), { kind: 'draft-removed' }],
    ['clear()（key=null）', ev(null, null), { kind: 'cleared' }],
    ['render-pending 忽略', ev(RENDER_PENDING_KEY, '1'), null],
    ['其他 key 忽略', ev('clientkit-theme', 'dark'), null],
    ['其他 storageArea 忽略', ev(DRAFT_KEY, null, other), null],
    ['storageArea null 忽略', ev(AUTOSAVE_KEY, '0', null), null],
    ['clear() 但來自其他 storageArea 忽略', ev(null, null, other), null],
  ])('%s', (_label, e, expected) => {
    expect(classifyStorageEvent(e, area)).toEqual(expected)
  })
})

describe('subscribe：注入事件源', () => {
  it('只回報與本 storage 相關的分類結果；退訂後不再回報', () => {
    const bus = createBus()
    const a = bus.tab()
    const b = bus.tab()
    const storeB = createDraftStore(b.storage)
    const seen: StorageChange[] = []
    const off = storeB.subscribe(b.source, (c) => seen.push(c))
    expect(b.listenerCount()).toBe(1)

    a.storage.setItem('clientkit-theme', 'dark')
    a.storage.setItem(RENDER_PENDING_KEY, '1')
    a.storage.setItem(DRAFT_KEY, 'x')
    a.storage.removeItem(DRAFT_KEY)
    expect(seen).toEqual([{ kind: 'draft-changed' }, { kind: 'draft-removed' }])

    off()
    expect(b.listenerCount()).toBe(0)
    a.storage.setItem(DRAFT_KEY, 'y')
    expect(seen).toHaveLength(2)
  })

  it('storage null → 仍可訂閱（不會收到任何回報），退訂不拋出', () => {
    const t = createBus().tab()
    const cb = vi.fn()
    const off = createDraftStore(null).subscribe(t.source, cb)
    off()
    expect(cb).not.toHaveBeenCalled()
  })

  it('事件源 addEventListener 擲錯 → 不拋出', () => {
    const source: StorageEventSource = {
      addEventListener: () => {
        throw new Error('nope')
      },
      removeEventListener: () => {
        throw new Error('nope')
      },
    }
    const off = createDraftStore(createBus().tab().storage).subscribe(source, () => {})
    expect(() => off()).not.toThrow()
  })
})

describe('兩分頁（兩個模組實例共用一份 storage 與事件匯流排）', () => {
  async function freshModule() {
    vi.resetModules()
    return import('./storage.js')
  }

  async function twoTabs() {
    const bus = createBus()
    const modA = await freshModule()
    const modB = await freshModule()
    expect(modA).not.toBe(modB)
    const a = bus.tab()
    const b = bus.tab()
    const storeA = modA.createDraftStore(a.storage)
    const storeB = modB.createDraftStore(b.storage)
    const seenA: StorageChange[] = []
    const seenB: StorageChange[] = []
    storeA.subscribe(a.source, (c) => seenA.push(c))
    storeB.subscribe(b.source, (c) => seenB.push(c))
    return { bus, storeA, storeB, seenA, seenB, a, b }
  }

  it('last-writer-wins；對方收到 draft-changed，自己的寫入不回報給自己', async () => {
    const { storeA, storeB, seenA, seenB } = await twoTabs()
    expect(storeA.writeDraft({ base: 'a', yml: false, text: 'from A' })).toBe('saved')
    expect(seenB).toEqual([{ kind: 'draft-changed' }])
    expect(seenA).toEqual([])
    expect(storeB.writeDraft({ base: 'b', yml: true, text: 'from B' })).toBe('saved')
    expect(seenA).toEqual([{ kind: 'draft-changed' }])
    expect(storeA.readDraft()).toEqual({ base: 'b', yml: true, text: 'from B' })
  })

  it('A 關閉 autosave → B 收到 off 與 draft-removed，之後 B 永不寫回草稿', async () => {
    const { bus, storeA, storeB, seenB } = await twoTabs()
    storeB.writeDraft({ base: 'b', yml: false, text: 'B v1' })
    seenB.length = 0

    expect(storeA.setAutosave(false)).toBe(true)
    expect(seenB).toEqual([{ kind: 'autosave', on: false }, { kind: 'draft-removed' }])
    expect(bus.data.has(DRAFT_KEY)).toBe(false)

    // 即使 B 的 UI 沒處理事件、debounce／pagehide 仍觸發寫入，寫入前重讀也會擋下。
    for (let i = 0; i < 5; i += 1) {
      expect(storeB.writeDraft({ base: 'b', yml: false, text: `B v${i + 2}` })).toBe('autosave-off')
    }
    expect(storeB.markRenderPending()).toBe(false)
    expect(bus.data.has(DRAFT_KEY)).toBe(false)
    expect(bus.data.has(RENDER_PENDING_KEY)).toBe(false)
    expect(storeB.isAutosaveOn()).toBe(false)
  })

  it('A 重新開啟 autosave → B 收到 on，B 的寫入恢復', async () => {
    const { storeA, storeB, seenB } = await twoTabs()
    storeA.setAutosave(false)
    seenB.length = 0
    expect(storeA.setAutosave(true)).toBe(true)
    expect(seenB).toEqual([{ kind: 'autosave', on: true }])
    expect(storeB.writeDraft({ base: 'b', yml: false, text: 'again' })).toBe('saved')
  })

  it('A 寫入失敗（配額）刪除草稿 → B 收到 draft-removed', async () => {
    const { a, storeA, storeB, seenB } = await twoTabs()
    storeB.writeDraft({ base: 'b', yml: false, text: 'B' })
    seenB.length = 0
    a.faults.set = (key) => (key === DRAFT_KEY ? quota() : null)
    expect(storeA.writeDraft({ base: 'a', yml: false, text: 'A' })).toBe('failed')
    expect(seenB).toEqual([{ kind: 'draft-removed' }])
    expect(storeB.readDraft()).toBeNull()
  })

  it('A 呼叫 localStorage.clear() → B 收到 cleared', async () => {
    const { bus, a, seenB, storeB } = await twoTabs()
    bus.clearFrom(a)
    expect(seenB).toEqual([{ kind: 'cleared' }])
    expect(storeB.isAutosaveOn()).toBe(true)
  })
})
