import { v4 as uuidv4 } from 'uuid'
import subsonic from '../subsonic'
import { decisionService } from '../transcode'
import { downloads } from '../download'
import {
  PLAYER_ADD_TRACKS,
  PLAYER_CLEAR_QUEUE,
  PLAYER_CURRENT,
  PLAYER_PLAY_NEXT,
  PLAYER_PLAY_TRACKS,
  PLAYER_SET_TRACK,
  PLAYER_SET_VOLUME,
  PLAYER_SYNC_QUEUE,
  PLAYER_SET_MODE,
  PLAYER_REFRESH_QUEUE,
  PLAYER_PLAY_FROM_QUEUE,
  PLAYER_MOVE_IN_QUEUE,
  PLAYER_REMOVE_FROM_QUEUE,
} from '../actions'
import config from '../config'

const initialState = {
  queue: [],
  current: {},
  clear: false,
  volume: config.defaultUIVolume / 100,
  savedPlayIndex: 0,
}

const pad = (value) => {
  const str = value.toString()
  if (str.length === 1) {
    return `0${str}`
  } else {
    return str
  }
}

// A downloaded Track skips the transcode decision, which needs the server:
// the service worker answers its stream URL from the device.
export const makeMusicSrc = (trackId) =>
  downloads.isTrackDownloaded(trackId)
    ? subsonic.streamUrl(trackId)
    : decisionService.getProfile()
      ? () =>
          decisionService
            .resolveStreamUrl(trackId)
            .catch(() => subsonic.streamUrl(trackId))
      : subsonic.streamUrl(trackId)

const mapToAudioLists = (item) => {
  // If item comes from a playlist, trackId is mediaFileId
  const trackId = item.mediaFileId || item.id

  if (item.isRadio) {
    return {
      trackId,
      uuid: uuidv4(),
      name: item.name,
      song: item,
      musicSrc: item.streamUrl,
      cover: item.cover,
      isRadio: true,
    }
  }

  const { lyrics } = item
  let lyricText = ''

  if (lyrics) {
    const structured = JSON.parse(lyrics)
    for (const structuredLyric of structured) {
      if (structuredLyric.synced) {
        for (const line of structuredLyric.line) {
          let time = Math.floor(line.start / 10)
          const ms = time % 100
          time = Math.floor(time / 100)
          const sec = time % 60
          time = Math.floor(time / 60)
          const min = time % 60

          ms.toString()
          lyricText += `[${pad(min)}:${pad(sec)}.${pad(ms)}] ${line.value}\n`
        }
      }
    }
  }

  return {
    trackId,
    uuid: uuidv4(),
    song: item,
    name: item.title,
    lyric: lyricText,
    singer: item.artist,
    duration: item.duration,
    musicSrc: makeMusicSrc(trackId),
    cover: subsonic.getCoverArtUrl(
      {
        id: trackId,
        updatedAt: item.updatedAt,
        album: item.album,
      },
      300,
    ),
  }
}

const reduceClearQueue = () => ({ ...initialState, clear: true })

const reducePlayTracks = (state, { data, id }) => {
  let playIndex = 0
  const queue = Object.keys(data).map((key, idx) => {
    if (key === id) {
      playIndex = idx
    }
    return mapToAudioLists(data[key])
  })
  return {
    ...state,
    queue,
    playIndex,
    clear: true,
  }
}

const reduceSetTrack = (state, { data }) => {
  return {
    ...state,
    queue: [mapToAudioLists(data)],
    playIndex: 0,
    clear: true,
  }
}

const reduceAddTracks = (state, { data }) => {
  const queue = state.queue
  Object.keys(data).forEach((id) => {
    queue.push(mapToAudioLists(data[id]))
  })
  return { ...state, queue, clear: false }
}

const reducePlayNext = (state, { data }) => {
  const newTracks = Object.keys(data).map((id) => mapToAudioLists(data[id]))
  const newQueue = []
  const current = state.current || {}
  let foundPos = false
  state.queue.forEach((item) => {
    newQueue.push(item)
    if (item.uuid === current.uuid) {
      foundPos = true
      newQueue.push(...newTracks)
    }
  })
  if (!foundPos) {
    newQueue.push(...newTracks)
  }

  return {
    ...state,
    queue: newQueue,
    clear: true,
  }
}

const reduceSetVolume = (state, { data: { volume } }) => {
  return {
    ...state,
    volume,
  }
}

const reduceSyncQueue = (state, { data: { audioInfo, audioLists } }) => {
  // Keep clear and playIndex alive when there is a pending track switch.
  // A switch is pending when playIndex is set AND either:
  //   - playIndex differs from savedPlayIndex, OR
  //   - clear is true (a new queue was loaded, e.g. after clearQueue + playTracks)
  // The clear check handles the edge case where both playIndex and
  // savedPlayIndex are 0 (close player then play a new album from track 1).
  const hasPendingSwitch =
    state.playIndex != null &&
    (state.clear || state.playIndex !== state.savedPlayIndex)
  return {
    ...state,
    queue: audioLists,
    clear: hasPendingSwitch ? state.clear : false,
    playIndex: hasPendingSwitch ? state.playIndex : undefined,
  }
}

const reduceCurrent = (state, { data }) => {
  const current = data.ended ? {} : data
  const savedPlayIndex = state.queue.findIndex(
    (item) => item.uuid === current.uuid,
  )
  // When a track selection is pending (playIndex is set), keep it alive
  // until the music player confirms it actually switched to the requested
  // track. Without this, a premature onAudioPlay callback for the
  // still-playing old track would overwrite the pending selection.
  const pending = state.playIndex != null && savedPlayIndex !== state.playIndex
  return {
    ...state,
    current,
    playIndex: pending ? state.playIndex : undefined,
    clear: pending ? state.clear : false,
    savedPlayIndex: pending ? state.savedPlayIndex : savedPlayIndex,
    volume: data.volume,
  }
}

const reduceMode = (state, { data: { mode } }) => {
  return {
    ...state,
    mode,
  }
}

// The queue edits from Now Playing (#92). The player package takes a new list
// in place of its own when clear is set: with quietUpdate it keeps playing the
// Track it has if that Track is still in the list (matched by uuid), so an
// edit never restarts it. Without clear it would only append what's new.

const reducePlayFromQueue = (state, { data: { index } }) => ({
  ...state,
  playIndex: index,
})

// indexOf finds the queued Track with the uuid in queue, or undefined
const indexOf = (queue, uuid) => {
  const i = uuid ? queue.findIndex((track) => track.uuid === uuid) : -1
  return i < 0 ? undefined : i
}

// playingIndex is the index in the queue of the Track playing or, before
// playback starts after a reload, of the one queued to play.
export const playingIndex = ({ queue, current, savedPlayIndex }) =>
  indexOf(queue, current?.uuid) ?? savedPlayIndex ?? 0

// editQueue gives state a new queue, keeping the Track playing (or, before
// anything plays, queued to play) and any switch pending pointed at the same
// Tracks they were.
const editQueue = (state, queue) => {
  const queued = state.queue[state.savedPlayIndex || 0]
  const pending = state.playIndex != null && state.queue[state.playIndex]
  return {
    ...state,
    queue,
    clear: true,
    savedPlayIndex: indexOf(queue, state.current?.uuid || queued?.uuid) ?? 0,
    playIndex: pending ? indexOf(queue, pending.uuid) : undefined,
  }
}

const reduceMoveInQueue = (state, { data: { from, to } }) => {
  if (from === to) return state
  const queue = [...state.queue]
  queue.splice(to, 0, ...queue.splice(from, 1))
  return editQueue(state, queue)
}

const reduceRemoveFromQueue = (state, { data: { index } }) => {
  if (state.queue.length <= 1) return state
  const queue = state.queue.filter((_, i) => i !== index)
  // The Track in play is the one a switch under way goes to, if any
  if (index !== (state.playIndex ?? playingIndex(state))) {
    return editQueue(state, queue)
  }
  // It's gone: the one after it (or, at the end, the one before) takes its
  // place
  const next = Math.min(index, queue.length - 1)
  return {
    ...state,
    queue,
    clear: true,
    savedPlayIndex: next,
    playIndex: next,
  }
}

// The player state as restored from localStorage at a reload. A stream URL
// that was a function (a transcode decision fetched when played) isn't kept
// there, so a restored Track would have none: the player loads the current
// Track before PLAYER_REFRESH_QUEUE brings resolved URLs, and with quietUpdate
// it keeps that Track's (missing) source, so play did nothing until the Track
// was picked again. Each Track gets its direct stream URL back (the refresh
// swaps in transcoded ones for the Tracks after it), and nothing starts
// playing by itself.
export const restoredPlayer = (player) => {
  if (!player?.queue) return player
  return {
    ...player,
    queue: player.queue.map((item) =>
      item.musicSrc || item.isRadio
        ? item
        : { ...item, musicSrc: subsonic.streamUrl(item.trackId) },
    ),
    autoPlay: false,
  }
}

export const playerReducer = (previousState = initialState, payload) => {
  const { type } = payload
  switch (type) {
    case PLAYER_CLEAR_QUEUE:
      return reduceClearQueue()
    case PLAYER_PLAY_TRACKS:
      return reducePlayTracks(previousState, payload)
    case PLAYER_SET_TRACK:
      return reduceSetTrack(previousState, payload)
    case PLAYER_ADD_TRACKS:
      return reduceAddTracks(previousState, payload)
    case PLAYER_PLAY_NEXT:
      return reducePlayNext(previousState, payload)
    case PLAYER_SET_VOLUME:
      return reduceSetVolume(previousState, payload)
    case PLAYER_SYNC_QUEUE:
      return reduceSyncQueue(previousState, payload)
    case PLAYER_CURRENT:
      return reduceCurrent(previousState, payload)
    case PLAYER_SET_MODE:
      return reduceMode(previousState, payload)
    case PLAYER_PLAY_FROM_QUEUE:
      return reducePlayFromQueue(previousState, payload)
    case PLAYER_MOVE_IN_QUEUE:
      return reduceMoveInQueue(previousState, payload)
    case PLAYER_REMOVE_FROM_QUEUE:
      return reduceRemoveFromQueue(previousState, payload)
    case PLAYER_REFRESH_QUEUE: {
      const resolvedUrls = payload.data || {}
      return {
        ...previousState,
        queue: previousState.queue.map((item) => ({
          ...item,
          musicSrc: item.isRadio
            ? item.musicSrc
            : resolvedUrls[item.trackId] || subsonic.streamUrl(item.trackId),
        })),
        clear: true,
        autoPlay: false,
        playIndex:
          previousState.savedPlayIndex >= 0 ? previousState.savedPlayIndex : 0,
      }
    }
    default:
      return previousState
  }
}
