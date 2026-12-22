// Retries a Track that fails to load, or is cut off partway, until it plays or
// 5 minutes are over. It works on the player package's own audio element,
// giving it a new stream URL each time, so the package's queue never moves and
// no Track is skipped.
//
// While a Track is being retried the element is kept in its "playing" state
// (play() called, waiting for data). So the player, the lock screen included,
// offers a pause button, and pausing by any of them (or the sleep timer) is an
// ordinary pause event, which ends the retries.
//
// Ending them takes the source off the element, or a retry still loading would
// start to play when it is ready: the package plays whatever becomes playable.
// When play is pressed with no source, the package reports an error, and that
// starts the retries again, from where the Track was.
import { failureDetail } from '../diagnostics/playbackDiagnostics'

const FIRST_DELAY_MS = 3000
const MAX_DELAY_MS = 60 * 1000
const LIMIT_MS = 5 * 60 * 1000
// A retry that neither plays nor fails for this long is given up for the next
const ATTEMPT_MS = 30 * 1000
// A Track that plays on this far past where it failed has recovered. One that
// fails sooner (a broken File, say) goes on with the same retries.
const RECOVERED_SECONDS = 5
// A Track the server is still transcoding can't be moved in, but that is soon
// done. After this many tries it plays from the start instead.
const UNSEEKABLE_TRIES = 3

// The phases of the Track that failed
const WAITING = 'waiting' // for the next retry
const LOADING = 'loading' // a retry under way
const RESUMED = 'resumed' // plays again, but hasn't recovered yet
const STOPPED = 'stopped' // paused, or out of time

// onEvent(type, about) hears of what the element doesn't tell, for playback
// diagnostics.
export const createTrackRetry = ({ freshUrl, onEvent = () => {} }) => {
  let audio = null
  // The Track that failed: { uuid, trackId, position, phase, startedAt,
  // failures, attempts, unseekable }
  let failedTrack = null
  let elementLoad = null // the element's own load(), see attach
  let timer = null
  let turn = 0 // changes to disown a retry still waiting for its stream URL
  let pausedUuid = null // the queued Track the Listener paused
  let reporting = null // the event an error the package reports comes from

  const isRetrying = () =>
    failedTrack?.phase === WAITING || failedTrack?.phase === LOADING

  const halt = () => {
    clearTimeout(timer)
    turn++
  }

  // Takes the source off the element
  const unload = () => {
    audio.removeAttribute('src')
    elementLoad.call(audio)
  }

  // Asks the element to play. With no source yet, it plays once it has one.
  const play = () => audio.play()?.catch(() => {})

  const stop = () => {
    halt()
    failedTrack.phase = STOPPED
    unload()
  }

  const forget = () => {
    if (!failedTrack) return
    halt()
    if (failedTrack.phase === LOADING) unload()
    failedTrack = null
  }

  const giveUp = () => {
    halt()
    onEvent('retryGaveUp', { trackId: failedTrack.trackId })
    // The pause event is what stops the retries, as when the Listener pauses
    if (audio.paused) stop()
    else audio.pause()
  }

  const outOfTime = () => Date.now() - failedTrack.startedAt >= LIMIT_MS

  const waitFor = (ms) => {
    clearTimeout(timer)
    const left = failedTrack.startedAt + LIMIT_MS - Date.now()
    timer = setTimeout(attempt, Math.max(0, Math.min(ms, left)))
  }

  const waitForNext = () => {
    halt()
    failedTrack.phase = WAITING
    waitFor(Math.min(FIRST_DELAY_MS * 2 ** failedTrack.failures, MAX_DELAY_MS))
    failedTrack.failures++
  }

  const attempt = async () => {
    if (outOfTime()) {
      giveUp()
      return
    }
    halt()
    const mine = turn
    // The Listener may have moved elsewhere in the Track meanwhile
    if (audio.currentTime > 0) failedTrack.position = audio.currentTime
    failedTrack.phase = LOADING
    waitFor(ATTEMPT_MS)
    const { trackId } = failedTrack
    const number = ++failedTrack.attempts
    onEvent('retryStarted', { trackId, attempt: number })
    let url
    try {
      url = await freshUrl(trackId)
    } catch (error) {
      if (mine !== turn) return
      onEvent('retryFailed', {
        trackId,
        attempt: number,
        detail: failureDetail(error),
      })
      waitForNext()
      return
    }
    if (mine !== turn) return
    audio.setAttribute('src', url)
    play()
  }

  const begin = ({ uuid, trackId, position }) => {
    failedTrack = {
      uuid,
      trackId,
      position,
      phase: STOPPED,
      startedAt: Date.now(),
      failures: 0,
      attempts: 0,
      unseekable: 0,
    }
  }

  // No source, or one that couldn't be loaded
  const nothingToPlay = () =>
    [
      HTMLMediaElement.NETWORK_EMPTY,
      HTMLMediaElement.NETWORK_NO_SOURCE,
    ].includes(audio.networkState)

  const onLoadedMetadata = () => {
    if (
      failedTrack?.phase !== LOADING ||
      !failedTrack.position ||
      audio.currentTime > 0
    ) {
      return
    }
    const { seekable } = audio
    const end = seekable.length ? seekable.end(seekable.length - 1) : 0
    if (end >= failedTrack.position) {
      audio.currentTime = failedTrack.position
    } else if (++failedTrack.unseekable < UNSEEKABLE_TRIES) {
      waitForNext()
      unload()
      play()
    }
  }

  const onPlaying = () => {
    if (failedTrack?.phase !== LOADING) return
    halt()
    failedTrack.phase = RESUMED
    failedTrack.position = audio.currentTime
    // The element has been "playing" since the retry began, so it won't say so
    // now: this is where the player takes the Track as started
    audio.dispatchEvent(new Event('play'))
  }

  // A retry starts the element from 0 and waits for data. The package would
  // take the first for the Track's position, and the second for a reason to
  // show it as not playing.
  const hideFromPackage = (event) => {
    if (isRetrying() || failedTrack?.phase === STOPPED) {
      event.stopImmediatePropagation()
    }
  }

  const noteRecovery = () => {
    if (
      failedTrack?.phase === RESUMED &&
      audio.currentTime > failedTrack.position + RECOVERED_SECONDS
    ) {
      failedTrack = null
    }
  }

  // The package reports three things as errors: the element's own, any
  // unhandled rejection in the app (a failed request while a Track plays on,
  // say), and play pressed with nothing to play. It doesn't say which, but the
  // first two come while their event is handled.
  const noteEvent = ({ type }) => {
    reporting = type
    setTimeout(() => (reporting = null))
  }

  // Capture listeners run before the package's
  const listeners = [
    ['error', noteEvent, true],
    ['timeupdate', hideFromPackage, true],
    ['waiting', hideFromPackage, true],
    ['timeupdate', noteRecovery],
    ['loadedmetadata', onLoadedMetadata],
    ['playing', onPlaying],
  ]

  return {
    // Hands the retries the player's audio element, or null to end them.
    attach(newElement) {
      if (newElement === audio) return
      if (audio) {
        forget()
        listeners.forEach((args) => audio.removeEventListener(...args))
        window.removeEventListener('unhandledrejection', noteEvent, true)
        audio.load = elementLoad
      }
      audio = newElement
      if (audio) {
        listeners.forEach((args) => audio.addEventListener(...args))
        window.addEventListener('unhandledrejection', noteEvent, true)
        // The package calls load() only for a Track it is to play. When play
        // is pressed on one still loading, it does nothing else to tell.
        elementLoad = audio.load
        audio.load = () => {
          pausedUuid = null
          elementLoad.call(audio)
        }
      }
    },

    // Whether a Track failed and is being retried, so isn't playing even if
    // the element says it is.
    isRetrying,

    // The package reported an error, with the Track it has.
    failed(info) {
      if (!audio || info.isRadio || !info.uuid) return
      const playPressed = !reporting && nothingToPlay()
      if (!playPressed && reporting !== 'error') return
      if (failedTrack?.uuid !== info.uuid) {
        forget()
        begin({ ...info, position: info.currentTime || 0 })
      } else if (failedTrack.phase === RESUMED) {
        failedTrack.position = info.currentTime || failedTrack.position
      } else if (failedTrack.phase === STOPPED) {
        begin(failedTrack)
      }

      if (playPressed) {
        onEvent('playbackError', { trackId: info.trackId, detail: 'noSource' })
        pausedUuid = null
        attempt()
      } else if (audio.paused && pausedUuid === info.uuid) {
        stop()
      } else {
        waitForNext()
        // Not playing if it failed to start (nor, in Chrome, once cut off)
        if (audio.paused) {
          unload()
          play()
        }
      }
    },

    // The connection is back, or the app is shown again: tries at once.
    // Unless restart is set, a retry already under way is left to finish.
    retryNow({ restart = true } = {}) {
      if (!isRetrying() || (failedTrack.phase === LOADING && !restart)) return
      failedTrack.failures = 0
      attempt()
    },

    // The package started to play.
    played() {
      pausedUuid = null
      if (failedTrack?.phase === STOPPED) failedTrack = null
    },

    // The package paused. Returns where the Track is, in seconds: while it is
    // retried, or after, the element itself doesn't know.
    paused(info) {
      if (info.uuid) pausedUuid = info.uuid
      if (isRetrying()) stop()
      if (failedTrack?.phase === STOPPED) return failedTrack.position
      failedTrack = null
      return info.currentTime
    },

    // The package goes to the queued Track with the uuid, maybe the same one.
    chosen(uuid) {
      pausedUuid = null
      const again = failedTrack?.uuid === uuid && failedTrack.phase !== RESUMED
      if (!again) {
        forget()
        return
      }
      // The package may give the element the source it last had, which React
      // takes as set already, so nothing would load: loads a fresh one
      halt()
      unload()
      begin({ ...failedTrack, position: 0 })
      attempt()
    },

    // The queue is now this one. A Track no longer in it isn't retried.
    queueChanged(queue) {
      if (failedTrack && !queue.some(({ uuid }) => uuid === failedTrack.uuid))
        forget()
    },
  }
}
