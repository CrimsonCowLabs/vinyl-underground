import React from 'react'
import { Provider } from 'react-redux'
import { combineReducers, legacy_createStore as createStore } from 'redux'
import { AuthContext, DataProviderContext, adminReducer } from 'react-admin'
import { DndProvider } from 'react-dnd'
import { HTML5Backend } from 'react-dnd-html5-backend'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, render } from '@testing-library/react'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  activityReducer,
  libraryReducer,
  playerReducer,
  replayGainReducer,
  settingsReducer,
  themeReducer,
  transcodingReducer,
} from '../reducers'
import { stationReducer } from '../station/stationState'
import { nowPlayingReducer } from '../nowPlaying/nowPlayingState'
import { playTracks } from '../actions'
import { playbackDiagnostics } from '../diagnostics'
import { serverReachability } from '../download'
import subsonic from '../subsonic'
import { httpClient } from '../dataProvider'
import { Player } from './Player'

// Under Node, sortablejs resolves to a build without the Swap plugin the
// package imports; the browser build has it.
vi.mock('sortablejs', async () => {
  const sortable = await import('sortablejs/modular/sortable.esm.js')
  return { ...sortable, __esModule: true }
})
vi.mock('navidrome-music-player', async () => {
  const player = await import('navidrome-music-player/es/index.js')
  return { ...player, __esModule: true }
})
vi.mock('../dataProvider', async (original) => ({
  ...(await original()),
  httpClient: vi.fn(),
}))

const song = (id) => ({ id, title: id, artist: 'The Quiet', duration: 240 })
const auth = {
  checkAuth: () => Promise.resolve(),
  checkError: () => Promise.resolve(),
  getPermissions: () => Promise.resolve(),
}

// The Player with the real player package, playing t1, t2 and t3 with the
// screen off, and what reaches the server
describe('Player, with Playback diagnostics on', () => {
  let audio, element, received, download, onLine, visibility

  const settle = () =>
    act(async () => {
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r))
    })
  const pass = async (ms) => {
    await act(() => vi.advanceTimersByTimeAsync(ms))
    await settle()
  }
  const emit = async (type, state = {}) => {
    Object.assign(element, state)
    await act(async () => void audio.dispatchEvent(new Event(type)))
  }
  const starts = async () => {
    await emit('loadstart')
    await emit('play', { paused: false })
    await emit('playing')
  }
  const connection = async (on) => {
    onLine = on
    await act(
      async () =>
        void window.dispatchEvent(new Event(on ? 'online' : 'offline')),
    )
    await settle()
  }
  const show = async (state) => {
    visibility = state
    await act(
      async () => void document.dispatchEvent(new Event('visibilitychange')),
    )
    await settle()
  }
  // Each event as the server gets it, without its number and time
  const story = () =>
    received.map(({ type, trackId, detail, attempt }) =>
      [type, trackId, detail, attempt].filter(Boolean).join(' '),
    )

  const start = async (tracks = { t1: song('t1'), t2: song('t2') }) => {
    const store = createStore(
      combineReducers({
        admin: adminReducer,
        activity: activityReducer,
        library: libraryReducer,
        nowPlaying: nowPlayingReducer,
        player: playerReducer,
        replayGain: replayGainReducer,
        settings: settingsReducer,
        station: stationReducer,
        theme: themeReducer,
        transcoding: transcodingReducer,
      }),
    )
    render(
      <Provider store={store}>
        <MemoryRouter>
          <AuthContext.Provider value={auth}>
            <DataProviderContext.Provider
              value={{
                getOne: (_, { id }) => Promise.resolve({ data: { id } }),
              }}
            >
              <DndProvider backend={HTML5Backend}>
                <Player />
              </DndProvider>
            </DataProviderContext.Provider>
          </AuthContext.Provider>
        </MemoryRouter>
      </Provider>,
    )
    act(() => void store.dispatch(playTracks(tracks)))
    await pass(300)
    audio = document.querySelector('audio')
    element = {
      currentTime: 0,
      paused: true,
      ended: false,
      seeking: false,
      error: null,
      networkState: 1,
    }
    Object.keys(element).forEach((name) =>
      Object.defineProperty(audio, name, {
        configurable: true,
        get: () => element[name],
        set: (value) => {
          element[name] = value
        },
      }),
    )
  }

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'Date',
      ],
    })
    vi.stubGlobal('indexedDB', new IDBFactory())
    vi.stubGlobal('IDBKeyRange', IDBKeyRange)
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise((...settled) => (download = settled))),
    )
    URL.createObjectURL = () => 'blob:http://localhost/1'
    URL.revokeObjectURL = () => {}
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    })
    HTMLMediaElement.prototype.load = vi.fn()
    HTMLMediaElement.prototype.pause = vi.fn()
    HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve())
    onLine = true
    visibility = 'visible'
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onLine)
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(
      () => visibility,
    )
    vi.spyOn(subsonic, 'reportPlayback').mockResolvedValue({})
    localStorage.setItem('userId', 'u1')
    localStorage.setItem('subsonic-token', 'secret-token')
    localStorage.setItem('subsonic-salt', 'secret-salt')
    received = []
    httpClient.mockImplementation(async (url, { body } = {}) => {
      if (!url.endsWith('/playbackDiagnostics')) throw new Error('no decision')
      const { events } = JSON.parse(body)
      received.push(...events)
      return { json: { accepted: events.length, rejected: 0 } }
    })
    playbackDiagnostics.setEnabled(true)
  })
  afterEach(async () => {
    await pass(300)
    cleanup()
    playbackDiagnostics.setEnabled(false)
    localStorage.removeItem('userId')
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('tells a session with the screen off step by step', async () => {
    await start()
    await starts()
    await show('hidden')
    await emit('timeupdate', { currentTime: 12 })
    await settle()
    download[0]({
      ok: true,
      headers: new Headers({ 'Content-Type': 'audio/ogg' }),
      blob: async () => new Blob(['audio']),
    })
    await settle()
    await emit('pause', { currentTime: 240, paused: true, ended: true })
    await emit('ended')
    element.ended = false
    element.currentTime = 0
    await pass(10)
    await starts()
    await emit('waiting', { currentTime: 30 })
    await emit('error', { error: { code: 2, message: 'at http://x/?jwt=s' } })
    await pass(3000)
    await emit('loadstart', { error: null })
    await emit('playing')
    await emit('pause', { paused: true })
    await show('visible')
    await pass(60 * 1000)

    expect(story()).toEqual([
      'loadStarted t1 network',
      'playing t1',
      'screenHidden',
      'downloadAheadStarted t2',
      'downloadAheadReady t2',
      'trackEnded t1',
      'loadStarted t2 memory',
      'playing t2',
      'stalled t2 waiting',
      'playbackError t2 network',
      'retryStarted t2 1',
      'loadStarted t2 network',
      'playing t2',
      'paused t2',
      'screenShown',
    ])
    expect(JSON.stringify(received)).not.toMatch(/http|jwt|secret|blob/)
  })

  it('sends what happened offline once the connection is back', async () => {
    await start()
    await starts()
    await pass(10 * 1000)
    await connection(false)
    const lostAt = Date.now()
    await emit('timeupdate', { currentTime: 12 })
    await settle()
    download[1](new TypeError('Failed to fetch http://x/?jwt=s'))
    await pass(5 * 60 * 1000)
    expect(story()).toEqual(['loadStarted t1 network', 'playing t1'])

    await connection(true)
    expect(story().slice(2)).toEqual([
      'connectionLost device',
      'downloadAheadStarted t2',
      'downloadAheadFailed t2 network',
      'connectionReturned device',
    ])
    expect(received[2].time).toBe(lostAt)
    expect(received[5].time).toBe(Date.now())
  })

  it('tells when the server stops answering, and answers again', async () => {
    await start()
    act(() => serverReachability.markUnreachable())
    await pass(12 * 1000)
    expect(received).toEqual([])
    act(() => serverReachability.markReachable())
    await settle()
    expect(story()).toEqual([
      'connectionLost server',
      'connectionReturned server',
    ])
  })

  it('leaves out Internet Radio, and a request that fails elsewhere', async () => {
    const radio = { ...song('r1'), isRadio: true, streamUrl: 'http://radio/' }
    await start({ r1: radio })
    await starts()
    await act(
      async () => void window.dispatchEvent(new Event('unhandledrejection')),
    )
    await pass(60 * 1000)
    expect(received).toEqual([])
  })

  it('records nothing while the switch is off', async () => {
    playbackDiagnostics.setEnabled(false)
    await start()
    await starts()
    await show('hidden')
    await pass(60 * 1000)
    playbackDiagnostics.setEnabled(true)
    await playbackDiagnostics.flush()
    expect(received).toEqual([])
  })
})
