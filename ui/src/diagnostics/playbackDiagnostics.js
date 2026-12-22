// Records what the player does and sends it to the server's log, for playback
// problems on a phone no debugger is connected to. Only while the "Playback
// diagnostics" switch is on: it is kept per device, and turning it off deletes
// what wasn't sent yet.
//
// Events only ever hold a known type, a detail from a fixed set, numbers and a
// Track ID. Never pass on an error's message: a browser may put the stream URL,
// and so the token in it, there.

// The event types, each with the details it may carry. The server refuses any
// other (playbackEventDetails in server/nativeapi/playback_diagnostics.go).
const EVENT_DETAILS = {
  trackEnded: [],
  downloadAheadStarted: [],
  downloadAheadReady: [],
  downloadAheadFailed: ['network', 'response'],
  downloadAheadCancelled: [],
  loadStarted: ['memory', 'download', 'network'],
  playing: [],
  paused: [],
  stalled: ['waiting', 'slow'], // ran out of audio; none is coming in
  playbackError: ['aborted', 'network', 'decode', 'notSupported', 'noSource'],
  retryStarted: [],
  retryFailed: ['network', 'response'],
  retryGaveUp: [],
  connectionLost: ['device', 'server'],
  connectionReturned: ['device', 'server'],
  screenHidden: [],
  screenShown: [],
}
// As the server's diagnosticsTrackID. No dots, so a token is never taken for one
const TRACK_ID = /^[A-Za-z0-9_-]{1,36}$/

const SWITCH = 'playbackDiagnostics'
const MAX_BATCH = 100 // the server's limit
// Events are sent together, this long after the first
const SEND_DELAY_MS = 10 * 1000
const FIRST_RETRY_MS = 30 * 1000
const MAX_RETRY_MS = 5 * 60 * 1000
// Why a request for audio failed, as an event's detail: fetch rejects with a
// TypeError when no answer came
export const failureDetail = (error) =>
  error instanceof TypeError ? 'network' : 'response'

// send(batch) must read the login token before it returns its Promise.
// alone(fn) runs fn unless another tab is sending, and resolves with false then.
export const createPlaybackDiagnostics = ({
  store,
  send,
  isConnected,
  alone = (fn) => fn(),
}) => {
  let timer = null
  let sending = false
  let failures = 0

  // Read each time, so every tab follows the switch at once
  const isEnabled = () => localStorage.getItem(SWITCH) === 'true'
  const currentListener = () => localStorage.getItem('userId')

  const sendIn = (ms) => {
    if (!timer) timer = setTimeout(flush, ms)
  }

  // Sends the oldest events. Resolves with whether there may be more.
  const sendBatch = async () => {
    const listener = currentListener()
    if (!listener) return false
    const events = await store.oldest(listener, MAX_BATCH)
    if (!events.length) return false
    const device = await store.deviceId()
    // Another Listener may have signed in, or the switch been turned off
    if (currentListener() !== listener || !isEnabled() || !isConnected()) {
      return false
    }
    try {
      const answer = await send({
        device,
        events: events.map(({ listener: _, ...event }) => event),
      })
      // Something else may answer in the server's place, e.g. a Wi-Fi login page
      if (typeof answer?.accepted !== 'number') throw new Error('not accepted')
    } catch (error) {
      // The server will never take these. A proxy's refusal says nothing.
      if (error?.body?.refused !== true) throw error
    }
    await store.remove(events)
    return events.length === MAX_BATCH
  }

  const sendAll = async () => {
    while (await sendBatch());
    return true
  }

  // Sends every event of the Listener signed in, if the server can be reached.
  // Call it when that may have changed.
  const flush = async () => {
    clearTimeout(timer)
    timer = null
    if (!isEnabled() || !isConnected()) return
    if (sending) {
      sendIn(SEND_DELAY_MS)
      return
    }
    sending = true
    try {
      const sent = await alone(sendAll)
      failures = 0
      if (!sent) sendIn(SEND_DELAY_MS)
    } catch {
      clearTimeout(timer)
      timer = null
      sendIn(Math.min(FIRST_RETRY_MS * 2 ** failures++, MAX_RETRY_MS))
    } finally {
      sending = false
    }
  }

  return {
    isEnabled,

    setEnabled(enabled) {
      if (enabled) {
        localStorage.setItem(SWITCH, 'true')
        return
      }
      localStorage.removeItem(SWITCH)
      clearTimeout(timer)
      timer = null
      store.clear().catch(() => {})
    },

    // Records an event of a known type, now. `about` may have a trackId, a
    // detail, an attempt and a position in seconds; anything else is left out.
    record(type, { trackId, detail, attempt, position } = {}) {
      const listener = currentListener()
      if (!isEnabled() || !listener || !EVENT_DETAILS[type]) return
      const event = { listener, time: Date.now(), type }
      if (TRACK_ID.test(trackId)) event.trackId = trackId
      if (EVENT_DETAILS[type].includes(detail)) event.detail = detail
      if (attempt) event.attempt = attempt
      if (position >= 0) event.position = Math.floor(position)
      store.add(event).catch(() => {})
      sendIn(SEND_DELAY_MS)
    },

    flush,
  }
}
