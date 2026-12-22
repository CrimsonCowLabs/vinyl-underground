import { httpClient } from '../dataProvider'
import { isOnline, serverReachability } from '../download'
import { createEventStore } from './eventStore'
import { createPlaybackDiagnostics } from './playbackDiagnostics'

export { failureDetail } from './playbackDiagnostics'

const SEND_TIMEOUT_MS = 30 * 1000

// Without the data provider, so a failure neither signs the Listener out nor
// shows the app as offline. The timeout keeps a request that hangs from
// holding up the next ones.
const send = async (batch) => {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), SEND_TIMEOUT_MS)
  try {
    const { json } = await httpClient('/api/playbackDiagnostics', {
      method: 'POST',
      body: JSON.stringify(batch),
      priority: 'low', // than the audio
      signal: timeout.signal,
    })
    return json
  } finally {
    clearTimeout(timer)
  }
}

// One tab sends at a time. Where the browser has no locks (over plain HTTP),
// the server leaves out what it already has.
const alone = (fn) =>
  navigator.locks
    ? navigator.locks.request(
        'playbackDiagnostics',
        { ifAvailable: true },
        (lock) => (lock ? fn() : false),
      )
    : fn()

export const playbackDiagnostics = createPlaybackDiagnostics({
  store: createEventStore(),
  send,
  alone,
  isConnected: () => isOnline() && serverReachability.isReachable(),
})
