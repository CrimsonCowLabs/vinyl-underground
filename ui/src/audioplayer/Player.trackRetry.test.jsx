import React from 'react'
import { Provider } from 'react-redux'
import { combineReducers, legacy_createStore as createStore } from 'redux'
import { AuthContext, DataProviderContext, adminReducer } from 'react-admin'
import { DndProvider } from 'react-dnd'
import { HTML5Backend } from 'react-dnd-html5-backend'
import { MemoryRouter } from 'react-router-dom'
import { act, cleanup, render } from '@testing-library/react'
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
} from 'vitest'
import {
  activityReducer,
  libraryReducer,
  playerReducer,
  replayGainReducer,
  settingsReducer,
  themeReducer,
  transcodingReducer,
} from '../reducers'
import { stationReducer, startStation } from '../station/stationState'
import { nowPlayingReducer } from '../nowPlaying/nowPlayingState'
import { clearQueue } from '../actions'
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
  getPermissions: () => Promise.resolve(),
}

// The Player with the real player package, playing a Station whose first Track
// fails to load
describe('Player, when a Track of a Station fails to load', () => {
  let store, audio, refills
  const pass = (ms) => act(() => vi.advanceTimersByTimeAsync(ms))
  const emit = (type) =>
    act(async () => void audio.dispatchEvent(new Event(type)))
  const trackLoaded = () => /[?&](?:mediaId|id)=(\w+)/.exec(audio.src)?.[1]
  const current = () => store.getState().player.current.trackId
  const reported = () => subsonic.reportPlayback.mock.calls.map((c) => c[2])

  beforeAll(() => {
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    })
    // As in a browser: loading stops playback without a pause event
    const paused = new WeakMap()
    const proto = HTMLMediaElement.prototype
    Object.defineProperty(proto, 'paused', {
      configurable: true,
      get() {
        return paused.get(this) ?? true
      },
    })
    proto.load = function () {
      paused.set(this, true)
    }
    proto.play = function () {
      if (this.paused) {
        paused.set(this, false)
        setTimeout(() => this.dispatchEvent(new Event('play')))
      }
      return Promise.resolve()
    }
    proto.pause = function () {
      if (this.paused) return
      paused.set(this, true)
      setTimeout(() => this.dispatchEvent(new Event('pause')))
    }
  })

  beforeEach(async () => {
    vi.useFakeTimers()
    localStorage.setItem('subsonic-token', 't')
    localStorage.setItem('subsonic-salt', 's')
    vi.spyOn(subsonic, 'reportPlayback').mockResolvedValue({})
    refills = 0
    httpClient.mockImplementation(async (url) => {
      if (!url.includes('station/next')) throw new Error('offline')
      const id = `refill${++refills}`
      return { json: { tracks: [song(id)] } }
    })
    store = createStore(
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
            <DataProviderContext.Provider value={{}}>
              <DndProvider backend={HTML5Backend}>
                <Player />
              </DndProvider>
            </DataProviderContext.Provider>
          </AuthContext.Provider>
        </MemoryRouter>
      </Provider>,
    )
    const first = ['t1', 't2', 't3', 't4'].map(song)
    act(() => void store.dispatch(startStation('dj1', first)))
    await pass(300)
    audio = document.querySelector('audio')
    expect(trackLoaded()).toBe('t1')
    await emit('error')
    await pass(10)
  })
  afterEach(async () => {
    await pass(300)
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('stays on that Track, the Station on air, and says it plays once it does', async () => {
    await pass(3000)
    await emit('error')
    await pass(6000)
    expect(trackLoaded()).toBe('t1')
    expect(current()).toBe('t1')
    expect(store.getState().station.djId).toBe('dj1')
    expect(reported()).toEqual([])

    await emit('canplay')
    await emit('playing')
    await pass(10)
    expect(trackLoaded()).toBe('t1')
    expect(audio.paused).toBe(false)
    expect(reported()).toEqual(['starting', 'playing'])
  })

  it('keeps refilling the Station afterwards', async () => {
    await pass(3000)
    await emit('playing')
    expect(refills).toBe(0)
    act(() => audio.playNext())
    await pass(10)
    await emit('canplay')
    await pass(10)
    expect(current()).toBe('t2')
    expect(refills).toBeGreaterThan(0)
    expect(store.getState().player.queue.length).toBeGreaterThan(4)
  })

  it('tries at once when the connection is back, or the app is shown', async () => {
    const load = vi.spyOn(audio, 'setAttribute')
    act(() => void window.dispatchEvent(new Event('online')))
    await pass(0)
    expect(load).toHaveBeenCalledTimes(1)
    await emit('error')
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    await pass(0)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('stops for good when the Listener pauses', async () => {
    await pass(3000)
    act(() => audio.togglePlay())
    await pass(500) // the package fades out first
    expect(audio.paused).toBe(true)
    act(() => void window.dispatchEvent(new Event('online')))
    await pass(60000)
    expect(audio.getAttribute('src')).toBe(null)
    expect(audio.paused).toBe(true)

    act(() => audio.togglePlay())
    await pass(10)
    expect(trackLoaded()).toBe('t1')
    expect(audio.paused).toBe(false)
  })

  it('stops for good when the queue is cleared', async () => {
    await pass(3000)
    act(() => void store.dispatch(clearQueue()))
    await pass(10)
    act(() => void window.dispatchEvent(new Event('online')))
    await pass(60000)
    expect(audio.getAttribute('src')).toBeFalsy()
    expect(audio.paused).toBe(true)
  })
})
