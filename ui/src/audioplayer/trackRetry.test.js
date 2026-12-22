import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTrackRetry } from './trackRetry'

const SECOND = 1000
const MINUTE = 60 * SECOND

// Stands in for the player package's audio element, as far as loading goes:
// a new source stops playback without a pause event, and forgets the position.
const fakeAudio = () => {
  const audio = new EventTarget()
  const emit = (type) => audio.dispatchEvent(new Event(type))
  let src = null
  const load = () => {
    audio.paused = true
    audio.currentTime = 0
    audio.networkState = src
      ? HTMLMediaElement.NETWORK_IDLE
      : HTMLMediaElement.NETWORK_EMPTY
  }
  return Object.assign(audio, {
    currentTime: 0,
    paused: true,
    networkState: HTMLMediaElement.NETWORK_IDLE,
    seekable: { length: 1, end: () => 300 },
    loaded: [], // every source given to it, in order
    emit,
    load: vi.fn(load),
    getAttribute: () => src,
    setAttribute: (_, value) => {
      src = value
      audio.loaded.push(value)
      load()
    },
    removeAttribute: () => {
      src = null
    },
    play: vi.fn(() => {
      if (audio.paused) {
        audio.paused = false
        emit('play')
      }
      return Promise.resolve()
    }),
    pause: () => {
      if (audio.paused) return
      audio.paused = true
      emit('pause')
    },
  })
}

const lamplight = { uuid: 'u1', trackId: 't1' }
const harbour = { uuid: 'u2', trackId: 't2' }

describe('track retry', () => {
  let audio, retry, freshUrl, track, playsHeard, events

  // What the player package does with the element's events: it tells the
  // player, with the Track it has.
  const info = () => ({ ...track, currentTime: audio.currentTime })

  // The package gives the element a Track's source
  const choose = (next, position = 0) => {
    track = next
    retry.chosen(next.uuid)
    audio.setAttribute('src', `/old/${next.trackId}`)
    audio.currentTime = position
  }
  const play = (next, position) => {
    choose(next, position)
    audio.play()
  }
  const fail = () => audio.emit('error')
  const offline = () => {
    audio.setAttribute = ((give) => (name, value) => {
      give(name, value)
      setTimeout(() => audio.getAttribute('src') === value && fail())
    })(audio.setAttribute)
  }
  const pass = (ms) => vi.advanceTimersByTimeAsync(ms)
  const retries = () => audio.loaded.filter((url) => url.startsWith('/fresh/'))
  const answer = () => {
    audio.emit('loadedmetadata')
    audio.emit('canplay')
    audio.emit('playing')
  }

  beforeEach(() => {
    vi.useFakeTimers()
    let n = 0
    freshUrl = vi.fn(async (trackId) => `/fresh/${trackId}?${++n}`)
    audio = fakeAudio()
    events = []
    const onEvent = (type, about) => events.push({ type, ...about })
    retry = createTrackRetry({ freshUrl, onEvent })
    retry.attach(audio)
    playsHeard = 0
    audio.addEventListener('error', () => retry.failed(info()))
    audio.addEventListener('pause', () => retry.paused(info()))
    audio.addEventListener('play', () => {
      playsHeard++
      retry.played()
    })
  })
  afterEach(() => {
    retry.attach(null)
    vi.useRealTimers()
  })

  it('tries a Track that failed to start again after 3 seconds, with a fresh stream URL', async () => {
    choose(lamplight)
    fail()
    await pass(2.9 * SECOND)
    expect(retries()).toEqual([])

    await pass(0.1 * SECOND)
    expect(retries()).toEqual(['/fresh/t1?1'])
    expect(audio.paused).toBe(false)
    expect(retry.isRetrying()).toBe(true)

    answer()
    expect(retry.isRetrying()).toBe(false)
    await pass(10 * MINUTE)
    expect(retries()).toHaveLength(1)
  })

  it('tries less and less often, each time with a new stream URL, and stops after 5 minutes', async () => {
    const at = []
    freshUrl.mockImplementation(async () => {
      at.push(Math.round(Date.now() / SECOND))
      return `/fresh/${at.length}`
    })
    offline()
    choose(lamplight)
    await pass(0)
    const start = Math.round(Date.now() / SECOND)
    await pass(20 * MINUTE)

    expect(at.map((t) => t - start)).toEqual([3, 9, 21, 45, 93, 153, 213, 273])
    expect(new Set(audio.loaded).size).toBe(audio.loaded.length)
    expect(retry.isRetrying()).toBe(false)
    expect(audio.paused).toBe(true)
  })

  it('goes on with the pace when a retry hangs, or no stream URL can be had', async () => {
    freshUrl.mockImplementationOnce(() => new Promise(() => {}))
    freshUrl.mockRejectedValueOnce(new Error('offline'))
    choose(lamplight)
    fail()
    await pass(3 * SECOND)
    expect(freshUrl).toHaveBeenCalledTimes(1)
    await pass(30 * SECOND)
    expect(freshUrl).toHaveBeenCalledTimes(2)
    await pass(10 * SECOND)
    expect(retries()).toHaveLength(1)
  })

  it('tries at once when asked to, but not once the 5 minutes are over', async () => {
    offline()
    choose(lamplight)
    await pass(60 * SECOND)
    const before = retries().length
    retry.retryNow()
    await pass(0)
    expect(retries()).toHaveLength(before + 1)
    // and starts over from the short waits
    await pass(3.1 * SECOND)
    expect(retries()).toHaveLength(before + 2)

    // A phone asleep holds timers back: only the clock moved on
    vi.setSystemTime(Date.now() + 5 * MINUTE)
    const last = retries().length
    retry.retryNow()
    await pass(MINUTE)
    expect(retries()).toHaveLength(last)
    expect(audio.paused).toBe(true)
  })

  it('does nothing when asked to try with no Track failed', async () => {
    play(lamplight, 40)
    retry.retryNow()
    await pass(MINUTE)
    expect(retries()).toEqual([])
    expect(audio.paused).toBe(false)
  })

  it('resumes a Track cut off partway from where it stopped', async () => {
    play(lamplight, 83.5)
    fail()
    await pass(3 * SECOND)
    fail() // the first retry fails too
    await pass(6 * SECOND)
    expect(audio.currentTime).toBe(0)
    answer()
    expect(audio.currentTime).toBe(83.5)
    expect(audio.paused).toBe(false)
  })

  it('resumes from where the Listener moved to meanwhile', async () => {
    play(lamplight, 83.5)
    fail()
    audio.currentTime = 120
    await pass(3 * SECOND)
    answer()
    expect(audio.currentTime).toBe(120)
  })

  it('waits for a stream that can be moved in, then settles for the start', async () => {
    play(lamplight, 83.5)
    audio.seekable = { length: 1, end: () => 0 }
    fail()
    await pass(3 * SECOND)
    audio.emit('loadedmetadata')
    expect(audio.getAttribute('src')).toBe(null)
    expect(audio.paused).toBe(false) // so it can still be paused
    await pass(6 * SECOND)
    audio.emit('loadedmetadata')
    await pass(12 * SECOND)
    answer()
    expect(retry.isRetrying()).toBe(false)
    expect(audio.currentTime).toBe(0)
  })

  it('keeps counting when a Track fails again at the same place', async () => {
    play(lamplight, 83.5)
    fail()
    const start = Date.now()
    while (Date.now() - start < 4 * MINUTE) {
      await pass(SECOND)
      if (!retry.isRetrying()) continue
      if (audio.getAttribute('src')?.startsWith('/fresh/')) {
        if (audio.currentTime === 0) {
          answer()
          fail() // a broken File: it plays, then fails again
        }
      }
    }
    expect(retries().length).toBeLessThan(8)
    await pass(2 * MINUTE)
    expect(audio.paused).toBe(true)
  })

  it('tells the player that the Track plays only once it does', async () => {
    choose(lamplight)
    fail()
    await pass(3 * SECOND)
    const during = playsHeard
    const retrying = vi.fn()
    audio.addEventListener('play', () => retrying(retry.isRetrying()))
    answer()
    expect(playsHeard).toBe(during + 1)
    expect(retrying).toHaveBeenCalledWith(false)
  })

  it("keeps the retries' own time updates from the player", async () => {
    const heard = vi.fn()
    play(lamplight, 83.5)
    audio.addEventListener('timeupdate', heard)
    audio.emit('timeupdate')
    fail()
    await pass(3 * SECOND)
    audio.emit('timeupdate')
    expect(heard).toHaveBeenCalledTimes(1)
    answer()
    audio.emit('timeupdate')
    expect(heard).toHaveBeenCalledTimes(2)
  })

  describe('is cancelled', () => {
    const nothingStarts = async () => {
      const { length } = retries()
      retry.retryNow()
      await pass(20 * MINUTE)
      expect(retries()).toHaveLength(length)
      expect(audio.paused).toBe(true)
    }

    it('by a pause before the first retry', async () => {
      choose(lamplight)
      fail()
      audio.pause()
      await nothingStarts()
    })

    it('by a pause while a retry loads, leaving nothing to play by itself', async () => {
      play(lamplight, 83.5)
      fail()
      await pass(3 * SECOND)
      audio.pause()
      expect(audio.getAttribute('src')).toBe(null)
      await nothingStarts()
    })

    it('by a pause while the new stream URL is on its way', async () => {
      let give
      freshUrl.mockImplementation(() => new Promise((r) => (give = r)))
      play(lamplight, 83.5)
      fail()
      await pass(3 * SECOND)
      audio.pause()
      give('/fresh/late')
      await nothingStarts()
    })

    it('by another Track', async () => {
      choose(lamplight)
      fail()
      await pass(3 * SECOND)
      play(harbour)
      await pass(20 * MINUTE)
      expect(audio.getAttribute('src')).toBe('/old/t2')
      expect(retries()).toHaveLength(1)
    })

    it('by the Track leaving the queue', async () => {
      choose(lamplight)
      fail()
      await pass(3 * SECOND)
      retry.queueChanged([harbour, lamplight])
      expect(retry.isRetrying()).toBe(true)
      retry.queueChanged([])
      expect(audio.getAttribute('src')).toBe(null)
      await nothingStarts()
    })
  })

  it('says where a Track paused during its retries was', async () => {
    play(lamplight, 83.5)
    fail()
    await pass(3 * SECOND)
    expect(retry.paused(info())).toBe(83.5)
  })

  it('tries at once, from where it was, when play is pressed after a pause', async () => {
    play(lamplight, 83.5)
    fail()
    await pass(3 * SECOND)
    audio.pause()
    await pass(10 * MINUTE)

    // With no source, the package reports an error on play, not the element
    retry.failed(info())
    await pass(0)
    expect(retries()).toHaveLength(2)
    answer()
    expect(audio.currentTime).toBe(83.5)
  })

  it('starts over with a fresh stream URL when the same Track is chosen again', async () => {
    play(lamplight, 83.5)
    fail()
    await pass(3 * SECOND)
    audio.pause()
    retry.chosen('u1')
    await pass(0)
    expect(audio.getAttribute('src')).toBe('/fresh/t1?2')
    answer()
    expect(audio.currentTime).toBe(0)
    expect(audio.paused).toBe(false)
  })

  it('leaves a Track that fails while paused alone until play is pressed', async () => {
    play(lamplight, 83.5)
    audio.pause()
    fail()
    await pass(MINUTE)
    expect(retries()).toEqual([])
    retry.failed(info())
    await pass(0)
    answer()
    expect(audio.currentTime).toBe(83.5)
  })

  it('retries a Track whose play was pressed while it was still loading', async () => {
    choose(lamplight)
    retry.paused(info()) // as after a reload, or a pause before it loaded
    audio.load() // all the package does on play, with nothing loaded yet
    fail()
    await pass(3 * SECOND)
    expect(retries()).toHaveLength(1)
    expect(audio.paused).toBe(false)
  })

  it('tells of each retry, of those that got no stream URL, and of giving up', async () => {
    choose(lamplight)
    fail()
    freshUrl.mockRejectedValueOnce(new TypeError('no /stream?jwt=secret'))
    await pass(3 * SECOND)
    await pass(6 * SECOND)
    expect(events).toEqual([
      { type: 'retryStarted', trackId: 't1', attempt: 1 },
      { type: 'retryFailed', trackId: 't1', attempt: 1, detail: 'network' },
      { type: 'retryStarted', trackId: 't1', attempt: 2 },
    ])

    // Asking for one at once starts the pace over, but not the count
    retry.retryNow()
    await pass(0)
    expect(events[3]).toEqual({
      type: 'retryStarted',
      trackId: 't1',
      attempt: 3,
    })
    await pass(5 * MINUTE)
    expect(events.at(-1)).toEqual({ type: 'retryGaveUp', trackId: 't1' })
  })

  it('tells when play is pressed with nothing to play', async () => {
    choose(lamplight)
    fail()
    audio.pause()
    await pass(0)
    expect(events).toEqual([])
    retry.failed(info())
    expect(events).toEqual([
      { type: 'playbackError', trackId: 't1', detail: 'noSource' },
      { type: 'retryStarted', trackId: 't1', attempt: 1 },
    ])
  })

  it('leaves Internet Radio alone', async () => {
    choose({ ...lamplight, isRadio: true })
    fail()
    await pass(MINUTE)
    expect(retries()).toEqual([])
  })

  // The package reports every unhandled rejection in the app as an error
  const rejectSomewhere = () => {
    window.dispatchEvent(new Event('unhandledrejection'))
    retry.failed(info())
  }

  it('leaves a Track playing on alone when a request fails elsewhere', async () => {
    play(lamplight, 83.5)
    rejectSomewhere()
    retry.failed(info()) // even if its event went unnoticed
    await pass(MINUTE)
    expect(retries()).toEqual([])
    expect(audio.getAttribute('src')).toBe('/old/t1')
    expect(audio.currentTime).toBe(83.5)
  })

  it('takes no failed request elsewhere for play being pressed', async () => {
    play(lamplight, 83.5)
    fail()
    audio.pause()
    rejectSomewhere()
    await pass(MINUTE)
    expect(retries()).toEqual([])
  })
})
