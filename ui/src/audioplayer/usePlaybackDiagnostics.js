import { useEffect } from 'react'
import { playbackDiagnostics } from '../diagnostics'
import { downloads, serverReachability } from '../download'

const { record, flush } = playbackDiagnostics

// By MediaError code. Its message is left out: it may have the stream URL in it.
const ERRORS = {
  1: 'aborted',
  2: 'network',
  3: 'decode',
  4: 'notSupported',
}

// Where the element loads the Track from
const sourceOf = (audio, trackId) => {
  if (audio.src.startsWith('blob:')) return 'memory' // see trackAhead.js
  return downloads.isTrackDownloaded(trackId) ? 'download' : 'network'
}

// The media events recorded, each with what is recorded for it, if anything
const MEDIA_EVENTS = {
  loadstart: (audio, trackId) =>
    audio.getAttribute('src') && [
      'loadStarted',
      { detail: sourceOf(audio, trackId), position: undefined },
    ],
  playing: () => ['playing'],
  // A browser also pauses a Track that ends
  pause: (audio) => !audio.ended && ['paused'],
  ended: () => ['trackEnded'],
  // Every Track waits for data at its start, and after a seek
  waiting: (audio) =>
    audio.currentTime > 0 &&
    !audio.seeking && ['stalled', { detail: 'waiting' }],
  // Nothing arrives, though there may be enough to play on
  stalled: () => ['stalled', { detail: 'slow' }],
  error: (audio) => ['playbackError', { detail: ERRORS[audio.error?.code] }],
}

// usePlaybackDiagnostics records what the player's audio element, the
// connection and the screen do while Playback diagnostics is on, and sends it
// when the server may be reached again. trackAhead.js and trackRetry.js record
// their own part. playerRef holds the player package's component instance.
export const usePlaybackDiagnostics = (
  audioInstance,
  playerRef,
  authenticated,
) => {
  useEffect(() => {
    if (!audioInstance) return undefined
    const onMediaEvent = ({ type }) => {
      const { audioLists, playId } = playerRef.current?.state || {}
      const track = audioLists?.find((t) => t.__PLAYER_KEY__ === playId)
      if (!track || track.isRadio) return
      const { trackId } = track
      const event = MEDIA_EVENTS[type](audioInstance, trackId)
      if (!event) return
      const [name, about] = event
      record(name, { trackId, position: audioInstance.currentTime, ...about })
    }
    // Capture listeners run before the package's, which move to the next Track
    const types = Object.keys(MEDIA_EVENTS)
    types.forEach((type) =>
      audioInstance.addEventListener(type, onMediaEvent, true),
    )
    return () =>
      types.forEach((type) =>
        audioInstance.removeEventListener(type, onMediaEvent, true),
      )
  }, [audioInstance, playerRef])

  useEffect(() => {
    const onOnline = () => {
      record('connectionReturned', { detail: 'device' })
      flush()
    }
    const onOffline = () => record('connectionLost', { detail: 'device' })
    const onServer = () => {
      const type = serverReachability.isReachable()
        ? 'connectionReturned'
        : 'connectionLost'
      record(type, { detail: 'server' })
      flush()
    }
    // A hidden page may be suspended any time, so what there is goes now
    const onVisibility = () => {
      const hidden = document.visibilityState === 'hidden'
      record(hidden ? 'screenHidden' : 'screenShown')
      flush()
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    document.addEventListener('visibilitychange', onVisibility)
    const unsubscribe = serverReachability.subscribe(onServer)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      document.removeEventListener('visibilitychange', onVisibility)
      unsubscribe()
    }
  }, [])

  // What an earlier visit left
  useEffect(() => {
    if (authenticated) flush()
  }, [authenticated])
}
