import { defineStore } from 'pinia'
import { ref } from 'vue'
import { ChangeLogService, type ChangeLogSnapshot } from '@/backend/change-log.service'
import { changeLogEntries, type ChangeLogEntry } from '@/data/change-log'

export const useChangeLogStore = defineStore('change-log', () => {
  const entries = ref<readonly ChangeLogEntry[]>([...changeLogEntries])
  const loaded = ref(false)
  const loading = ref(false)
  const error = ref(false)
  const revision = ref('')
  const updatedAt = ref('')
  const lastCheckedAt = ref('')
  const monitorStatus = ref<ChangeLogSnapshot['monitorStatus']>('starting')
  const lastSuccessfulCheckAt = ref<string | null>(null)
  const unreadCount = ref<number | null>(null)
  const readEntryIds = ref<string[]>([])
  const markingRead = ref(false)
  const readError = ref(false)
  const snapshotVersion = ref(0)
  const sessionIdentity = ref<string | null>(null)
  let generation = 0
  let controller: AbortController | undefined
  let lastRequestStartedAt = 0

  function applySnapshot(snapshot: ChangeLogSnapshot) {
    if (lastCheckedAt.value && Date.parse(snapshot.lastCheckedAt) < Date.parse(lastCheckedAt.value)) return
    entries.value = snapshot.entries
    revision.value = snapshot.revision
    updatedAt.value = snapshot.updatedAt
    lastCheckedAt.value = snapshot.lastCheckedAt
    monitorStatus.value = snapshot.monitorStatus
    lastSuccessfulCheckAt.value = snapshot.lastSuccessfulCheckAt
    // Reading is monotonic within one account. Merge only server-confirmed receipts,
    // including those saved on another device; an older cache cannot undo them.
    const confirmedReadIds = new Set([...readEntryIds.value, ...snapshot.readEntryIds])
    readEntryIds.value = snapshot.unreadCount === null ? [] : snapshot.entries.filter(entry => confirmedReadIds.has(entry.id)).map(entry => entry.id)
    unreadCount.value = snapshot.unreadCount === null ? null : snapshot.entries.length - readEntryIds.value.length
    loaded.value = true
    error.value = false
    snapshotVersion.value++
  }

  async function refresh(onlyIfStale = false) {
    // Serialize history and receipt requests; a pre-receipt GET must not restore unread badges.
    if (loading.value || markingRead.value || (onlyIfStale && Date.now() - lastRequestStartedAt < 2000)) return
    loading.value = true
    lastRequestStartedAt = Date.now()
    const requestGeneration = generation
    const requestController = new AbortController()
    controller = requestController
    try {
      const snapshot = await ChangeLogService.state(requestController.signal)
      if (generation !== requestGeneration) return
      applySnapshot(snapshot)
      readError.value = false
    } catch {
      if (generation === requestGeneration) error.value = true
    } finally {
      if (generation === requestGeneration) {
        loading.value = false
        controller = undefined
      }
    }
  }

  async function markRead(displayedIds: string[]) {
    if (!loaded.value || error.value || unreadCount.value === null || loading.value || markingRead.value) return false
    const currentIds = new Set(entries.value.map(entry => entry.id))
    const alreadyRead = new Set(readEntryIds.value)
    const entryIds = [...new Set(displayedIds)].filter(id => currentIds.has(id) && !alreadyRead.has(id)).slice(0, 200)
    if (!entryIds.length) return true
    markingRead.value = true
    readError.value = false
    const requestGeneration = generation
    const requestController = new AbortController()
    controller = requestController
    try {
      const snapshot = await ChangeLogService.markRead(entryIds, requestController.signal)
      if (generation !== requestGeneration) return false
      applySnapshot(snapshot)
      return true
    } catch {
      if (generation === requestGeneration) readError.value = true
      return false
    } finally {
      if (generation === requestGeneration) { markingRead.value = false; controller = undefined }
    }
  }

  function invalidateRequests() {
    generation++
    controller?.abort()
    controller = undefined
    loading.value = false
    markingRead.value = false
  }

  function reset() {
    invalidateRequests()
    entries.value = [...changeLogEntries]
    loaded.value = false
    error.value = false
    revision.value = ''
    updatedAt.value = ''
    lastCheckedAt.value = ''
    monitorStatus.value = 'starting'
    lastSuccessfulCheckAt.value = null
    unreadCount.value = null
    readEntryIds.value = []
    readError.value = false
    lastRequestStartedAt = 0
    snapshotVersion.value++
  }

  function setSession(identity: string | null) {
    if (sessionIdentity.value === identity) return
    reset()
    sessionIdentity.value = identity
  }

  return { entries, loaded, loading, error, revision, updatedAt, lastCheckedAt, monitorStatus, lastSuccessfulCheckAt,
    unreadCount, readEntryIds, markingRead, readError, snapshotVersion, sessionIdentity, refresh, markRead, setSession, invalidateRequests, reset }
})
