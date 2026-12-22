// Downloads the next Track while the current one plays, and starts it from
// memory, so a slow or dropped connection between two Tracks doesn't stop the
// music. A Track that isn't ready in time streams.
//
// The player package (navidrome-music-player, pinned in package.json) keeps
// its one audio element (ADR-0009). Three of its instance methods are wrapped:
//   handlePlay      moves to the next Track; shuffle would pick it there and
//                   then, so it is given the one picked early
//   audioListsPlay  loads a queued Track; gets the copy in memory as its source
//   _getPlayInfo    works out the current Track's source again whenever Tracks
//                   are added, and a different one would restart it; keeps the
//                   one it has
// trackAhead.test.jsx runs against the real package, so an upgrade that moves
// any of these fails there.
import { useEffect, useRef } from 'react'
import { failureDetail, playbackDiagnostics } from '../diagnostics'
import { downloads } from '../download'
import { checkAudioResponse } from '../download/browserStorage'
import subsonic from '../subsonic'

// How far into the current Track the next one is downloaded, so quick skips
// waste little data
export const START_AT_SECONDS = 10

// The package's own id for each entry in its queue
const KEY = '__PLAYER_KEY__'

// Fetches a queued Track in full, from wherever it would stream
const fetchAudio = async ({ trackId, musicSrc }, signal) => {
  const url = typeof musicSrc === 'function' ? await musicSrc() : musicSrc
  const res = await fetch(url, { signal })
  checkAudioResponse(res, trackId)
  const audio = await res.blob()
  if (!audio.size) throw new Error(`Track ${trackId}: response is empty`)
  return audio
}

// onEvent(type, about) hears what becomes of each download, for playback
// diagnostics.
export const createTrackAhead = ({ isOnDevice, onEvent = () => {} }) => {
  let detach = null
  let player = null // the package's component instance

  // The next Track's copy, and the current Track's if it plays from one:
  // { trackId, controller, url (once ready), failed, unusable }
  const copies = new Set()
  const copyOf = (trackId) =>
    [...copies].find((copy) => copy.trackId === trackId && !copy.unusable)
  const isPlaying = (copy) => !!copy.url && copy.url === player.state.musicSrc

  // Shuffle's next queue entry, picked while the entry `from` plays
  let pick = null // { from, key }

  const release = (copy) => {
    copies.delete(copy)
    copy.controller.abort()
    const { trackId, url, failed } = copy
    if (url) URL.revokeObjectURL(url)
    else if (!failed) onEvent('downloadAheadCancelled', { trackId })
  }

  // Where a queued Track can start from without asking the server, if anywhere
  const readySource = ({ trackId, isRadio }) => {
    if (isRadio) return undefined
    // The service worker answers a stored Track's stream URL. One queued
    // before it was stored would ask for a transcode decision first.
    if (isOnDevice(trackId)) return subsonic.streamUrl(trackId)
    return copyOf(trackId)?.url
  }

  const start = async (track) => {
    const { trackId } = track
    const copy = { trackId, controller: new AbortController() }
    copies.add(copy)
    onEvent('downloadAheadStarted', { trackId })
    try {
      const audio = await fetchAudio(track, copy.controller.signal)
      if (!copies.has(copy)) return
      copy.url = URL.createObjectURL(audio)
      onEvent('downloadAheadReady', { trackId })
    } catch (error) {
      copy.failed = true
      if (!copies.has(copy)) return // cancelled
      onEvent('downloadAheadFailed', { trackId, detail: failureDetail(error) })
    }
  }

  const entry = (key) => player.state.audioLists.find((t) => t[KEY] === key)

  const pickedTrack = () => {
    const { playId, playMode } = player.state
    if (playMode !== 'shufflePlay' || pick?.from !== playId) return undefined
    return entry(pick.key)
  }

  const pickNext = () => {
    const { audioLists, playId } = player.state
    const others = audioLists.filter((track) => track[KEY] !== playId)
    const choices = others.length ? others : audioLists
    const track = choices[Math.floor(Math.random() * choices.length)]
    pick = { from: playId, key: track[KEY] }
    return track
  }

  // The Track the package goes to when the current one ends (see its
  // handlePlay), if that is known yet
  const nextTrack = (due) => {
    const { audioLists, playId, playMode } = player.state
    const index = audioLists.findIndex((track) => track[KEY] === playId)
    if (index < 0 || audioLists[index].isRadio) return undefined
    switch (playMode) {
      case 'order':
        return audioLists[index + 1]
      case 'orderLoop':
        return audioLists[index + 1] || audioLists[0]
      case 'singleLoop':
        return audioLists[index]
      case 'shufflePlay':
        return pickedTrack() || (due ? pickNext() : undefined)
      default:
        return undefined
    }
  }

  // Brings the copies in line with the queue, the play mode and the current
  // Track
  const update = () => {
    if (!player) return
    const { audio } = player
    const due = !audio.paused && audio.currentTime >= START_AT_SECONDS
    if (!pickedTrack()) pick = null
    const next = nextTrack(due)
    copies.forEach((copy) => {
      const isNext = copy.trackId === next?.trackId && !copy.unusable
      if (!isNext && !isPlaying(copy)) release(copy)
    })
    if (
      due &&
      next &&
      !next.isRadio &&
      !copyOf(next.trackId) &&
      !isOnDevice(next.trackId)
    ) {
      start(next)
    }
  }

  // A copy the browser can't play isn't used again
  const onError = () => {
    copies.forEach((copy) => {
      if (isPlaying(copy)) copy.unusable = true
    })
  }

  const wrap = (instance) => {
    const { handlePlay, audioListsPlay, _getPlayInfo } = instance

    instance.handlePlay = (playMode, isNext) => {
      const picked = pickedTrack()
      return picked
        ? instance.audioListsPlay(picked[KEY], true)
        : handlePlay(playMode, isNext)
    }

    instance.audioListsPlay = (key, ignore, state = instance.state) => {
      const track = state.audioLists.find((t) => t[KEY] === key)
      const url = track && readySource(track)
      // One that failed to download gets another go the next time round
      copies.forEach((copy) => copy.failed && release(copy))
      if (!url) return audioListsPlay(key, ignore, state)
      return audioListsPlay(
        key,
        // A queue of one, looping: without this the package replays the
        // source it has
        ignore || instance.audio.ended,
        {
          ...state,
          audioLists: state.audioLists.map((t) =>
            t === track ? { ...t, musicSrc: url } : t,
          ),
        },
      )
    }

    instance._getPlayInfo = (audioLists) => {
      const info = _getPlayInfo(audioLists)
      const { playId, musicSrc } = instance.state
      const stays = musicSrc && info.audioLists.some((t) => t[KEY] === playId)
      return stays ? { ...info, musicSrc } : info
    }

    return () =>
      Object.assign(instance, { handlePlay, audioListsPlay, _getPlayInfo })
  }

  return {
    // Hands over the player package's component instance, or null once it is
    // gone.
    attach(instance) {
      detach?.()
      detach = null
      player = instance
      if (!player) return
      const { audio } = player
      const unwrap = wrap(player)
      audio.addEventListener('timeupdate', update)
      audio.addEventListener('emptied', update)
      audio.addEventListener('error', onError)
      detach = () => {
        audio.removeEventListener('timeupdate', update)
        audio.removeEventListener('emptied', update)
        audio.removeEventListener('error', onError)
        unwrap()
        copies.forEach(release)
        pick = null
      }
    },

    // Call when the queue, the play mode or the current Track may have
    // changed, so an outdated copy goes at once, even while paused.
    update,

    // The format Tracks stream in changed: the next one is downloaded again.
    formatChanged() {
      copies.forEach((copy) => (copy.unusable = true))
      update()
    },
  }
}

export const trackAhead = createTrackAhead({
  isOnDevice: (trackId) => downloads.isTrackDownloaded(trackId),
  onEvent: (type, about) => playbackDiagnostics.record(type, about),
})

// useTrackAhead downloads the next Track ahead for the player package. Returns
// the ref to give it.
export const useTrackAhead = (playerState) => {
  const playerRef = useRef(null)
  useEffect(() => {
    trackAhead.attach(playerRef.current)
    return () => trackAhead.attach(null)
  }, [])
  useEffect(() => trackAhead.update(), [playerState])
  return playerRef
}
