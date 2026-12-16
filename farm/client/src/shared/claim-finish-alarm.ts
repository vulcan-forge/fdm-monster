// A single IndexedDB write transaction elects one tab even on HTTP farm origins.
let database: Promise<IDBDatabase> | undefined
const recent = new Set<string>()

function openDatabase() {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('fdmm-finish-alarms', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('jobs').createIndex('time', 'time')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  }
  return database
}

export async function claimFinishAlarm(key: string) {
  if (recent.has(key)) return false
  recent.add(key)
  if (recent.size > 512) recent.delete(recent.values().next().value!)
  try {
    const db = await openDatabase()
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction('jobs', 'readwrite')
      const jobs = tx.objectStore('jobs')
      const existing = jobs.getKey(key)
      let claimed = false
      existing.onsuccess = () => {
        if (existing.result !== undefined) return
        claimed = true
        jobs.put({ time: Date.now() }, key)
        const stale = jobs.index('time').openCursor(IDBKeyRange.upperBound(Date.now() - 86400000))
        stale.onsuccess = () => {
          const cursor = stale.result
          if (cursor) { cursor.delete(); cursor.continue() }
        }
      }
      tx.oncomplete = () => resolve(claimed)
      tx.onabort = () => reject(tx.error)
    })
  } catch {
    // Storage can be denied in private browsing. Still signal once in this tab.
    return true
  }
}
