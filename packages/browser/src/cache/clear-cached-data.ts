import { hasIndexedDB } from './helpers'
import { clearedExposures } from './indexeddb-assignment-cache'
import { openDB, STORE_NAME } from './indexeddb-store'

const EXPOSURE_KEY_PREFIX = 'assignments-'

/**
 * Deletes the stored entries that `matches` selects, in one transaction. An exposure entry keeps an empty list with a
 * new generation instead, so that open tabs do not write their old exposures back. Rejects when storage fails.
 */
export async function clearStoredEntries(matches: (key: string) => boolean): Promise<void> {
  if (!hasIndexedDB()) return
  const db = await openDB()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite')
      const request = transaction.objectStore(STORE_NAME).openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        const key = cursor.key
        if (typeof key === 'string' && matches(key)) {
          if (key.startsWith(EXPOSURE_KEY_PREFIX)) cursor.update(clearedExposures(cursor.value))
          else cursor.delete()
        }
        cursor.continue()
      }
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    db.close()
  }
}
