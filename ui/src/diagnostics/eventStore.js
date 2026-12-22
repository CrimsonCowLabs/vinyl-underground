// Keeps player events on this device until the server has them. IndexedDB, as
// its transactions keep one order and one limit across the app's tabs.
import { v4 as uuidv4 } from 'uuid'

const DATABASE = 'playbackDiagnostics'
const EVENTS = 'events' // by seq, a number the browser never gives out twice
const DEVICE = 'device'

export const createEventStore = ({ limit = 1000 } = {}) => {
  let opening = null

  const open = () => {
    if (opening) return opening
    opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE, 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore(EVENTS, {
          keyPath: 'seq',
          autoIncrement: true,
        })
        request.result.createObjectStore(DEVICE)
      }
      request.onsuccess = () => {
        // The browser may close it, e.g. when the site's data is cleared
        request.result.onclose = () => (opening = null)
        resolve(request.result)
      }
      request.onerror = () => reject(request.error)
    })
    opening.catch(() => (opening = null))
    return opening
  }

  // Runs work(objectStore, done) in a transaction. Resolves with what done was
  // given, once it is stored.
  const transact = async (name, mode, work) => {
    const database = await open()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(name, mode)
      let result
      transaction.oncomplete = () => resolve(result)
      transaction.onabort = () => reject(transaction.error)
      work(transaction.objectStore(name), (value) => (result = value))
    })
  }

  return {
    // Adds an event, dropping the oldest ones over the limit
    add: (event) =>
      transact(EVENTS, 'readwrite', (events) => {
        events.add(event)
        events.count().onsuccess = ({ target }) => {
          const excess = target.result - limit
          if (excess <= 0) return
          events.getAllKeys(null, excess).onsuccess = ({ target }) =>
            events.delete(IDBKeyRange.upperBound(target.result[excess - 1]))
        }
      }),

    // The Listener's oldest events, each with its seq
    oldest: (listener, count) =>
      transact(EVENTS, 'readonly', (events, done) => {
        events.getAll().onsuccess = ({ target }) =>
          done(
            target.result
              .filter((event) => event.listener === listener)
              .slice(0, count),
          )
      }),

    remove: (removed) =>
      transact(EVENTS, 'readwrite', (events) =>
        removed.forEach(({ seq }) => events.delete(seq)),
      ),

    clear: () => transact(EVENTS, 'readwrite', (events) => events.clear()),

    // A random ID for this device. It goes when the site's data is cleared, as
    // the events and their numbering do.
    deviceId: () =>
      transact(DEVICE, 'readwrite', (device, done) => {
        device.get('id').onsuccess = ({ target }) => {
          const id = target.result || uuidv4()
          if (!target.result) device.put(id, 'id')
          done(id)
        }
      }),
  }
}
