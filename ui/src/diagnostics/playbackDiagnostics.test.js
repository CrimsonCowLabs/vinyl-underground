import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createEventStore } from './eventStore'
import { createPlaybackDiagnostics } from './playbackDiagnostics'

const SECOND = 1000
const MINUTE = 60 * SECOND

describe('playback diagnostics', () => {
  let server // { batches, answer }
  let connected

  // Lets the (fake) IndexedDB, which runs on real tasks, finish
  const settle = async () => {
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r))
  }
  const pass = async (ms) => {
    await vi.advanceTimersByTimeAsync(ms)
    await settle()
  }
  const accept = (batch) => ({ accepted: batch.events.length, rejected: 0 })

  // The app, opened on the device: once per tab or reload
  const open = ({ limit } = {}) =>
    createPlaybackDiagnostics({
      store: createEventStore({ limit }),
      send: (batch) => {
        server.batches.push({ ...batch, by: localStorage.getItem('userId') })
        return server.answer(batch)
      },
      isConnected: () => connected,
    })
  const sent = () => server.batches.flatMap((batch) => batch.events)
  const sentTracks = () => sent().map((event) => event.trackId)

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', IDBKeyRange)
    localStorage.setItem('userId', 'alice')
    localStorage.removeItem('playbackDiagnostics')
    connected = true
    server = { batches: [], answer: async (batch) => accept(batch) }
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.removeItem('userId')
    localStorage.removeItem('playbackDiagnostics')
  })

  describe('while off', () => {
    it('is off until switched on, and stays on for the device', () => {
      expect(open().isEnabled()).toBe(false)
      open().setEnabled(true)
      expect(open().isEnabled()).toBe(true)
      open().setEnabled(false)
      expect(open().isEnabled()).toBe(false)
    })

    it('records and sends nothing', async () => {
      const diagnostics = open()
      diagnostics.record('playing', { trackId: 't1' })
      await pass(10 * MINUTE)
      diagnostics.setEnabled(true)
      await diagnostics.flush()
      expect(server.batches).toEqual([])
    })

    it('has deleted the events that were not sent yet', async () => {
      const diagnostics = open()
      diagnostics.setEnabled(true)
      connected = false
      diagnostics.record('playing', { trackId: 't1' })
      diagnostics.setEnabled(false)
      await settle()

      connected = true
      diagnostics.setEnabled(true)
      await diagnostics.flush()
      expect(server.batches).toEqual([])
    })
  })

  describe('while on', () => {
    let diagnostics
    beforeEach(() => {
      diagnostics = open()
      diagnostics.setEnabled(true)
    })

    it('sends events in order, with the times they happened at', async () => {
      const start = Date.now()
      diagnostics.record('loadStarted', { trackId: 't1', detail: 'memory' })
      await pass(SECOND)
      diagnostics.record('playing', { trackId: 't1', position: 71.8 })
      await pass(SECOND)
      diagnostics.record('retryStarted', { trackId: 't1', attempt: 2 })
      expect(server.batches).toEqual([])
      await pass(MINUTE)

      expect(server.batches).toHaveLength(1)
      expect(server.batches[0].device).toMatch(/^[0-9a-f-]{36}$/)
      expect(sent()).toEqual([
        {
          seq: 1,
          time: start,
          type: 'loadStarted',
          trackId: 't1',
          detail: 'memory',
        },
        {
          seq: 2,
          time: start + SECOND,
          type: 'playing',
          trackId: 't1',
          position: 71,
        },
        {
          seq: 3,
          time: start + 2 * SECOND,
          type: 'retryStarted',
          trackId: 't1',
          attempt: 2,
        },
      ])
    })

    it('keeps out anything that is not a known event, code or Track ID', async () => {
      diagnostics.record('somethingElse', { trackId: 't1' })
      diagnostics.record('playbackError', {
        trackId: 'http://server/rest/stream?jwt=secret',
        detail: 'Failed to load http://server/rest/stream?jwt=secret',
        url: 'http://server/rest/stream?jwt=secret',
        position: NaN,
      })
      await pass(MINUTE)
      expect(sent()).toEqual([
        { seq: 1, time: expect.any(Number), type: 'playbackError' },
      ])
    })

    it('makes no request while disconnected, and sends what happened meanwhile once connected', async () => {
      connected = false
      for (const trackId of ['t1', 't2', 't3']) {
        diagnostics.record('playing', { trackId })
        await pass(5 * MINUTE)
      }
      expect(server.batches).toEqual([])

      connected = true
      await diagnostics.flush()
      expect(sentTracks()).toEqual(['t1', 't2', 't3'])
      const [first, second] = sent()
      expect(second.time - first.time).toBe(5 * MINUTE)
    })

    it('keeps events over a reload, and goes on as the same device', async () => {
      connected = false
      diagnostics.record('playing', { trackId: 't1' })
      await settle()

      connected = true
      const reloaded = open()
      await reloaded.flush()
      reloaded.record('paused', { trackId: 't1' })
      await reloaded.flush()
      expect(sent().map(({ seq, type }) => [seq, type])).toEqual([
        [1, 'playing'],
        [2, 'paused'],
      ])
      expect(server.batches[0].device).toBe(server.batches[1].device)
    })

    it('sends an accepted event once', async () => {
      diagnostics.record('playing', { trackId: 't1' })
      await diagnostics.flush()
      await diagnostics.flush()
      await pass(10 * MINUTE)
      expect(server.batches).toHaveLength(1)
    })

    it('keeps the newest events when there are too many', async () => {
      const small = open({ limit: 3 })
      connected = false
      for (const trackId of ['t1', 't2', 't3', 't4', 't5']) {
        small.record('playing', { trackId })
      }
      await settle()
      connected = true
      await small.flush()
      expect(sentTracks()).toEqual(['t3', 't4', 't5'])
    })

    it('sends at most 100 events per request', async () => {
      connected = false
      for (let i = 0; i < 230; i++) {
        diagnostics.record('playing', { trackId: `t${i}` })
      }
      await settle()
      connected = true
      await diagnostics.flush()
      expect(server.batches.map((b) => b.events.length)).toEqual([100, 100, 30])
      expect(sentTracks()).toEqual([...Array(230).keys()].map((i) => `t${i}`))
    })

    it.each([
      ['the network fails', () => Promise.reject(new TypeError('failed'))],
      ['the server fails', () => Promise.reject({ status: 503 })],
      ['the login has expired', () => Promise.reject({ status: 401 })],
      ['too many were sent', () => Promise.reject({ status: 429 })],
      ['a proxy refuses them', () => Promise.reject({ status: 400 })],
      ['something else answers', () => Promise.resolve(undefined)],
    ])(
      'keeps events when %s, and asks less and less often',
      async (_, fail) => {
        server.answer = fail
        diagnostics.record('playing', { trackId: 't1' })
        for (let i = 0; i < 60; i++) {
          await pass(MINUTE)
          if (i === 0) diagnostics.record('paused', { trackId: 't1' })
        }
        expect(server.batches.length).toBeGreaterThan(5)
        expect(server.batches.length).toBeLessThan(20)

        server.batches = []
        server.answer = async (batch) => accept(batch)
        await pass(5 * MINUTE)
        expect(sent().map((event) => event.type)).toEqual(['playing', 'paused'])
        await pass(10 * MINUTE)
        expect(server.batches).toHaveLength(1)
      },
    )

    it('drops a batch the server refuses, so later events still arrive', async () => {
      server.answer = () =>
        Promise.reject({ status: 400, body: { refused: true } })
      diagnostics.record('playing', { trackId: 't1' })
      await diagnostics.flush()

      server.batches = []
      server.answer = async (batch) => accept(batch)
      diagnostics.record('playing', { trackId: 't2' })
      await diagnostics.flush()
      expect(sentTracks()).toEqual(['t2'])
    })

    it('keeps events recorded while others are being sent', async () => {
      let answer
      server.answer = (batch) =>
        new Promise((resolve) => (answer = () => resolve(accept(batch))))
      diagnostics.record('playing', { trackId: 't1' })
      const sending = diagnostics.flush()
      await settle()
      diagnostics.record('playing', { trackId: 't2' })
      await settle()
      answer()
      await sending
      expect(sentTracks()).toEqual(['t1'])

      server.answer = async (batch) => accept(batch)
      await pass(MINUTE)
      expect(sentTracks()).toEqual(['t1', 't2'])
    })

    it('gives the events of two tabs one order', async () => {
      const other = open()
      connected = false
      diagnostics.record('playing', { trackId: 't1' })
      await settle()
      other.record('playing', { trackId: 't2' })
      await settle()
      diagnostics.record('playing', { trackId: 't3' })
      await settle()
      connected = true
      await other.flush()
      expect(sent().map(({ seq, trackId }) => [seq, trackId])).toEqual([
        [1, 't1'],
        [2, 't2'],
        [3, 't3'],
      ])
    })

    it('never sends the events of one Listener as another', async () => {
      connected = false
      diagnostics.record('playing', { trackId: 'of-alice' })
      await settle()
      localStorage.setItem('userId', 'bob')
      diagnostics.record('playing', { trackId: 'of-bob' })
      await settle()

      connected = true
      await diagnostics.flush()
      expect(server.batches.map((b) => b.by)).toEqual(['bob'])
      expect(sentTracks()).toEqual(['of-bob'])

      localStorage.setItem('userId', 'alice')
      await diagnostics.flush()
      expect(server.batches[1].by).toBe('alice')
      expect(sentTracks()).toEqual(['of-bob', 'of-alice'])
      expect(JSON.stringify(sent())).not.toContain('listener')
    })

    it('records nothing while nobody is signed in', async () => {
      localStorage.removeItem('userId')
      diagnostics.record('playing', { trackId: 't1' })
      await settle()
      localStorage.setItem('userId', 'alice')
      await diagnostics.flush()
      expect(server.batches).toEqual([])
    })

    it('does no harm when the device cannot store events', async () => {
      vi.stubGlobal('indexedDB', undefined)
      const unable = open()
      expect(() => unable.record('playing', { trackId: 't1' })).not.toThrow()
      await unable.flush()
      unable.setEnabled(false)
      await pass(MINUTE)
      expect(server.batches).toEqual([])
    })
  })
})
