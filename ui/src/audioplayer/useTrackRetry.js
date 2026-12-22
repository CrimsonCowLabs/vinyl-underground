import { useEffect, useState } from 'react'
import { useSelector } from 'react-redux'
import { playbackDiagnostics } from '../diagnostics'
import { serverReachability } from '../download'
import { makeMusicSrc } from '../reducers/playerReducer'
import { decisionService } from '../transcode'
import { createTrackRetry } from './trackRetry'

// A stream URL carries a token that expires, so a retry asks for a new one
const freshUrl = async (trackId) => {
  decisionService.invalidate(trackId)
  const src = makeMusicSrc(trackId)
  return typeof src === 'function' ? src() : src
}

// useTrackRetry retries a Track that fails to load on the player's audio
// element: at its own pace, and at once when the connection or the server is
// back, or the app is shown again. The Player tells what it returns
// (createTrackRetry) what the player package reports.
export const useTrackRetry = (audioInstance) => {
  const { queue, savedPlayIndex } = useSelector((state) => state.player)
  const [retry] = useState(() => {
    const created = createTrackRetry({
      freshUrl,
      onEvent: playbackDiagnostics.record,
    })
    // A Track restored at a reload waits for the Listener to press play
    created.paused({ uuid: queue[savedPlayIndex || 0]?.uuid })
    return created
  })

  useEffect(() => {
    retry.attach(audioInstance)
    return () => retry.attach(null)
  }, [retry, audioInstance])

  useEffect(() => {
    retry.queueChanged(queue)
  }, [retry, queue])

  useEffect(() => {
    const onOnline = () => retry.retryNow()
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        retry.retryNow({ restart: false })
      }
    }
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    const unsubscribe = serverReachability.subscribe(() => {
      if (serverReachability.isReachable()) retry.retryNow({ restart: false })
    })
    return () => {
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
      unsubscribe()
    }
  }, [retry])

  return retry
}
