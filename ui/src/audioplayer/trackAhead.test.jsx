import React from 'react'
import { Provider, useDispatch, useSelector } from 'react-redux'
import { combineReducers, legacy_createStore as createStore } from 'redux'
import { act, cleanup, render } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import ReactJkMusicPlayer from 'navidrome-music-player/es/index.js'
import { playerReducer } from '../reducers/playerReducer'
import {
  addTracks,
  currentPlaying,
  moveInQueue,
  playFromQueue,
  removeFromQueue,
  setPlayMode,
  syncQueue,
  clearQueue,
} from '../actions'
import { downloads } from '../download'
import { trackAhead, useTrackAhead } from './trackAhead'

// Under Node, sortablejs resolves to a build without the Swap plugin the
// package imports; the browser build has it.
vi.mock('sortablejs', async () => {
  const sortable = await import('sortablejs/modular/sortable.esm.js')
  return { ...sortable, __esModule: true }
})

// The real player package, wired to the store's queue as Player wires it
const WiredPlayer = ({ onAudio }) => {
  const player = useSelector((state) => state.player)
  const dispatch = useDispatch()
  const playerRef = useTrackAhead(player)
  return (
    <ReactJkMusicPlayer
      ref={playerRef}
      mode="full"
      quietUpdate
      loadAudioErrorPlayNext={false}
      playMode={player.mode}
      autoPlay={false}
      audioLists={player.queue.map((item) => item)}
      playIndex={player.playIndex}
      clearPriorAudioLists={player.clear}
      onAudioListsChange={(_, lists, info) => dispatch(syncQueue(info, lists))}
      onAudioPlay={(info) => dispatch(currentPlaying(info))}
      onAudioEnded={(_, lists, info) => dispatch(currentPlaying(info))}
      onPlayModeChange={(mode) => dispatch(setPlayMode(mode))}
      getAudioInstance={onAudio}
    />
  )
}

const queued = (id) => ({
  trackId: id,
  uuid: `u-${id}`,
  name: `Song ${id}`,
  musicSrc: () => {
    decisions.push(id)
    return Promise.resolve(`http://server/stream/${id}`)
  },
})
const radio = {
  ...queued('radio'),
  musicSrc: 'http://elsewhere/radio',
  isRadio: true,
}

let decisions // the Tracks whose stream URL was asked for, in order
let requests // the Tracks downloaded ahead, in order
let memory // object URL -> the Track it holds, until released
let cut // the network is down

const settle = () => act(() => new Promise((r) => setTimeout(r, 5)))

const setup = async (
  queue = ['a', 'b', 'c', 'd'],
  { mode, index = 0 } = {},
) => {
  const store = createStore(combineReducers({ player: playerReducer }), {
    player: {
      queue: queue.map((t) => (typeof t === 'string' ? queued(t) : t)),
      current: {},
      playIndex: index,
      savedPlayIndex: index,
      clear: true,
      volume: 1,
      mode,
    },
  })
  let audio
  const { unmount } = render(
    <Provider store={store}>
      <WiredPlayer onAudio={(a) => (audio = a)} />
    </Provider>,
  )
  const element = { currentTime: 0, paused: true, ended: false, duration: 200 }
  Object.keys(element).forEach((name) =>
    Object.defineProperty(audio, name, {
      get: () => element[name],
      set: (value) => {
        element[name] = value
      },
    }),
  )
  Object.defineProperty(audio, 'networkState', { get: () => 1 })
  const loads = vi.fn()
  audio.load = () => {
    loads()
    Object.assign(element, { currentTime: 0, paused: true, ended: false })
  }
  await settle()

  const fire = async (name) => {
    act(() => {
      audio.dispatchEvent(new Event(name))
    })
    await settle()
  }
  const player = {
    store,
    audio,
    loads,
    unmount,
    fire,
    dispatch: async (action) => {
      act(() => {
        store.dispatch(action)
      })
      await settle()
    },
    // The browser starts the source the package loaded
    start: async () => {
      Object.assign(element, { paused: false, ended: false })
      await fire('play')
    },
    playTo: async (seconds) => {
      element.currentTime = seconds
      await fire('timeupdate')
    },
    end: async () => {
      Object.assign(element, { currentTime: 200, paused: true, ended: true })
      await fire('ended')
    },
    next: async () => {
      act(() => {
        audio.playNext()
      })
      await settle()
    },
    // The Track in the element, and where it comes from
    source: () => {
      const { src } = audio
      return memory.has(src)
        ? { track: memory.get(src), from: 'memory' }
        : { track: src.split('/').pop(), from: 'network' }
    },
  }
  await player.start()
  return player
}

beforeEach(() => {
  // Without these, Tracks added to the queue get no stream URL
  localStorage.setItem('subsonic-token', 'token')
  localStorage.setItem('subsonic-salt', 'salt')
  decisions = []
  requests = []
  memory = new Map()
  cut = false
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

  // What each blob holds can't be read back in jsdom, so it is noted here
  const heldBy = new WeakMap()
  let urls = 0
  URL.createObjectURL = (blob) => {
    const url = `blob:http://localhost/${++urls}`
    memory.set(url, heldBy.get(blob))
    return url
  }
  URL.revokeObjectURL = (url) => memory.delete(url)
  vi.stubGlobal(
    'fetch',
    vi.fn((url, { signal }) => {
      const track = String(url).split('/').pop()
      const request = { track, signal }
      requests.push(request)
      return new Promise((resolve, reject) => {
        if (cut || signal.aborted) reject(new TypeError('Failed to fetch'))
        signal.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        )
        request.fail = () => reject(new TypeError('Failed to fetch'))
        request.finish = async ({
          type = 'audio/ogg',
          body = 'audio',
          status = 200,
        } = {}) => {
          const blob = new Blob([body], { type })
          heldBy.set(blob, track)
          resolve({
            ok: status < 300,
            status,
            headers: new Headers({ 'Content-Type': type }),
            blob: async () => blob,
          })
          await settle()
        }
      })
    }),
  )
})

// The package sets up its list's drag sorting again 200ms after a change,
// which must happen before it is unmounted
afterEach(async () => {
  await act(() => new Promise((r) => setTimeout(r, 250)))
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// The Tracks downloaded ahead and not dropped since
const downloading = () =>
  requests.filter((r) => !r.signal.aborted).map((r) => r.track)
const held = () => [...memory.values()]

describe('the next Track, downloaded ahead', () => {
  it('plays from memory when the current one ends, with the network cut', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    decisions = []
    cut = true

    await player.end()

    expect(player.source()).toEqual({ track: 'b', from: 'memory' })
    expect(player.loads).toHaveBeenCalledTimes(1)
    expect(decisions).toEqual([])
    expect(requests).toHaveLength(1)
  })

  it('is the only one, and not before 10 seconds of the current one', async () => {
    const player = await setup()
    await player.playTo(9.9)
    expect(requests).toEqual([])

    await player.playTo(10)
    expect(downloading()).toEqual(['b'])
    await requests[0].finish()
    await player.playTo(150)
    expect(requests).toHaveLength(1)

    await player.end()
    await player.start()
    await player.playTo(9)
    expect(requests).toHaveLength(1)
    await player.playTo(11)
    expect(downloading()).toEqual(['b', 'c'])
  })

  it('waits while playback is paused', async () => {
    const player = await setup()
    player.audio.paused = true
    await player.playTo(60)
    expect(requests).toEqual([])
  })

  it('is asked for at the URL it would stream from', async () => {
    const player = await setup()
    await player.playTo(10)
    expect(fetch.mock.calls[0][0]).toBe('http://server/stream/b')
  })

  it('leaves memory once the Track after it plays', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    await player.end()
    await player.start()
    await player.playTo(10)
    await requests[1].finish()
    expect(held()).toEqual(['b', 'c'])

    await player.end()
    await player.fire('emptied')
    expect(player.source()).toEqual({ track: 'c', from: 'memory' })
    expect(held()).toEqual(['c'])
  })

  it('leaves memory when the queue is cleared, and when the player goes', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    await player.dispatch(clearQueue())
    expect(held()).toEqual([])

    const other = await setup()
    await other.playTo(10)
    await requests[1].finish()
    expect(held()).toEqual(['b'])
    other.unmount()
    expect(held()).toEqual([])
  })
})

describe('when what comes next changes', () => {
  it('a reorder replaces a finished download', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()

    await player.dispatch(moveInQueue(3, 1))
    expect(held()).toEqual([])
    await player.playTo(12)
    await requests[1].finish()
    await player.end()
    expect(player.source()).toEqual({ track: 'd', from: 'memory' })
  })

  it('a removal cancels a download under way', async () => {
    const player = await setup()
    await player.playTo(10)

    await player.dispatch(removeFromQueue(1))
    expect(requests[0].signal.aborted).toBe(true)
    await requests[0].finish()
    expect(held()).toEqual([])
    await player.playTo(12)
    expect(downloading()).toEqual(['c'])
    await player.end()
    expect(player.source()).toEqual({ track: 'c', from: 'network' })
  })

  it('an outdated download goes even while paused', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    player.audio.paused = true
    await player.dispatch(removeFromQueue(1))
    expect(held()).toEqual([])
  })

  it('jumping to another Track drops it', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()

    await player.dispatch(playFromQueue(3))
    await player.start()
    expect(player.source()).toEqual({ track: 'd', from: 'network' })
    expect(held()).toEqual([])
  })

  it('jumping to the next Track plays it from memory', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    await player.dispatch(playFromQueue(1))
    expect(player.source()).toEqual({ track: 'b', from: 'memory' })
  })

  it('a Station refill keeps it, and keeps the current Track playing', async () => {
    const player = await setup(['a', 'b'])
    const refill = (id) => addTracks({ [id]: { id, title: `Song ${id}` } })
    await player.playTo(10)
    await requests[0].finish()
    await player.dispatch(refill('x'))
    expect(held()).toEqual(['b'])

    await player.end()
    await player.start()
    const { src } = player.audio
    player.loads.mockClear()
    await player.dispatch(refill('y'))
    expect(player.audio.src).toBe(src)
    expect(player.loads).not.toHaveBeenCalled()
    await player.playTo(10)
    expect(String(fetch.mock.lastCall[0])).toContain('id=x')
  })

  it('a Station refill keeps a streaming Track playing, whatever its URL is now', async () => {
    let asked = 0
    const a = {
      ...queued('a'),
      musicSrc: async () => `http://server/${++asked}/stream/a`,
    }
    const player = await setup([a, 'b'])
    const { src } = player.audio
    await player.dispatch(addTracks({ x: { id: 'x', title: 'Song x' } }))
    expect(player.audio.src).toBe(src)
  })

  it('a change of format downloads it again, the current one playing on', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    await player.end()
    await player.start()
    await player.playTo(10)
    await requests[1].finish()
    const { src } = player.audio

    act(() => trackAhead.formatChanged())
    expect(held()).toEqual(['b'])
    await player.playTo(12)
    expect(downloading()).toEqual(['b', 'c'])
    expect(requests).toHaveLength(3)
    await player.dispatch(addTracks({ x: { id: 'x', title: 'Song x' } }))
    expect(player.audio.src).toBe(src)
  })
})

describe('in each play mode', () => {
  it('in order, nothing follows the last Track', async () => {
    const player = await setup(['a', 'b'], { mode: 'order', index: 1 })
    await player.playTo(10)
    expect(requests).toEqual([])
  })

  it('looping the queue, the first Track follows the last', async () => {
    const player = await setup(['a', 'b'], { mode: 'orderLoop', index: 1 })
    await player.playTo(10)
    await requests[0].finish()
    await player.end()
    expect(player.source()).toEqual({ track: 'a', from: 'memory' })
  })

  it.each(['orderLoop', 'shufflePlay'])(
    'a queue of one repeats from memory in %s',
    async (mode) => {
      const player = await setup(['a'], { mode })
      await player.playTo(10)
      await requests[0].finish()
      await player.end()
      expect(player.source()).toEqual({ track: 'a', from: 'memory' })
      expect(player.loads).toHaveBeenCalledTimes(1)
    },
  )

  it('looping one Track, it is downloaded once and repeats from memory', async () => {
    const player = await setup(undefined, { mode: 'singleLoop' })
    await player.playTo(10)
    await requests[0].finish()
    for (let i = 0; i < 2; i++) {
      await player.end()
      await player.start()
      expect(player.source()).toEqual({ track: 'a', from: 'memory' })
      await player.playTo(20)
    }
    expect(downloading()).toEqual(['a'])
  })

  it('a change of play mode replaces it', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    await player.dispatch(setPlayMode('singleLoop'))
    expect(held()).toEqual([])
    await player.playTo(12)
    expect(requests.map((r) => r.track)).toEqual(['b', 'a'])
  })
})

describe('shuffle', () => {
  const tracks = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
  // The package draws again when the Track ends; that draw must not count
  const draw = (value) => vi.spyOn(Math, 'random').mockReturnValue(value)

  it('plays the Track it picked early', async () => {
    const player = await setup(tracks, { mode: 'shufflePlay' })
    draw(0.5)
    await player.playTo(10)
    expect(downloading()).toEqual(['f'])
    await requests[0].finish()
    draw(0.95)
    await player.playTo(100)
    expect(requests).toHaveLength(1)

    await player.end()
    expect(player.source()).toEqual({ track: 'f', from: 'memory' })
  })

  it('plays its pick when skipping, and streams it if it is not ready', async () => {
    const player = await setup(tracks, { mode: 'shufflePlay' })
    draw(0.5)
    await player.playTo(10)
    draw(0.95)
    await player.next()
    expect(player.source()).toEqual({ track: 'f', from: 'network' })
    await player.fire('emptied')
    expect(requests[0].signal.aborted).toBe(true)
  })

  it('keeps its pick when Tracks are added or moved', async () => {
    const player = await setup(tracks, { mode: 'shufflePlay' })
    draw(0.5)
    await player.playTo(10)
    await requests[0].finish()
    draw(0.95)
    await player.dispatch(addTracks({ x: { id: 'x', title: 'Song x' } }))
    await player.dispatch(moveInQueue(5, 1))
    await player.end()
    expect(player.source()).toEqual({ track: 'f', from: 'memory' })
  })

  it('picks again when its pick is removed', async () => {
    const player = await setup(tracks, { mode: 'shufflePlay' })
    draw(0.5)
    await player.playTo(10)
    await requests[0].finish()
    await player.dispatch(removeFromQueue(5))
    expect(held()).toEqual([])
    draw(0)
    await player.playTo(12)
    await requests.at(-1).finish()
    await player.end()
    expect(player.source().from).toBe('memory')
    expect(player.source().track).not.toBe('f')
  })

  it('picks for itself when a Track is skipped before 10 seconds', async () => {
    const player = await setup(tracks, { mode: 'shufflePlay' })
    await player.playTo(5)
    draw(0.95)
    await player.next()
    expect(player.source()).toEqual({ track: 'j', from: 'network' })
  })
})

describe('what is not downloaded ahead', () => {
  it('a Track stored since it was queued starts without a decision', async () => {
    const player = await setup()
    vi.spyOn(downloads, 'isTrackDownloaded').mockImplementation(
      (trackId) => trackId === 'b',
    )
    await player.playTo(10)
    decisions = []
    await player.end()
    expect(decisions).toEqual([])
    expect(player.audio.src).toContain('/rest/stream?')
    expect(player.audio.src).toContain('id=b')
  })

  it('a Track that belongs to a Download', async () => {
    vi.spyOn(downloads, 'isTrackDownloaded').mockImplementation(
      (trackId) => trackId === 'b',
    )
    const player = await setup()
    await player.playTo(10)
    expect(requests).toEqual([])
    await player.end()
    await player.start()
    await player.playTo(10)
    expect(downloading()).toEqual(['c'])
  })

  it('Internet Radio, playing or next', async () => {
    const player = await setup(['a', radio, 'b'])
    await player.playTo(10)
    await player.end()
    await player.start()
    expect(player.source()).toEqual({ track: 'radio', from: 'network' })
    await player.playTo(60)
    expect(requests).toEqual([])
  })
})

describe('when the download is no use', () => {
  it('streams a Track not finished in time, and cancels its download', async () => {
    const player = await setup()
    await player.playTo(10)
    await player.end()
    await player.fire('emptied')
    expect(player.source()).toEqual({ track: 'b', from: 'network' })
    expect(player.loads).toHaveBeenCalledTimes(1)
    expect(requests[0].signal.aborted).toBe(true)
  })

  it.each([
    ['fails', (r) => r.fail()],
    ['is refused', (r) => r.finish({ status: 410 })],
    ['is an error message', (r) => r.finish({ type: 'application/json' })],
    ['is empty', (r) => r.finish({ body: '' })],
  ])('streams a Track whose download %s', async (_, outcome) => {
    const player = await setup()
    await player.playTo(10)
    await outcome(requests[0])
    await settle()
    await player.playTo(20)
    expect(requests).toHaveLength(1)
    await player.end()
    expect(player.source()).toEqual({ track: 'b', from: 'network' })
    expect(held()).toEqual([])
  })

  it('streams a Track the browser could not play from memory', async () => {
    const player = await setup()
    await player.playTo(10)
    await requests[0].finish()
    await player.end()
    await player.fire('error')
    await player.dispatch(playFromQueue(0))
    await player.start()
    await player.dispatch(playFromQueue(1))
    expect(player.source()).toEqual({ track: 'b', from: 'network' })
  })
})
