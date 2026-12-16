import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { FlowqFeederService } from '@/backend/flowq-feeder.service'
import type { FlowqPrinterSnapshot } from '@/models/flowq-feeder.model'
import { useAuthStore } from '@/store/auth.store'
import { useProfileStore } from '@/store/profile.store'

export const useFlowqPrinterStore = defineStore('flowq-printer', () => {
  const snapshot = ref<FlowqPrinterSnapshot | null>(null)
  const loading = ref(false)
  const error = ref(false)
  const now = ref(Date.now())
  const lastLoadedAt = ref(0)
  const auth = useAuthStore()
  const profile = useProfileStore()
  const identity = computed(() => {
    if (auth.hasAuthToken && !auth.isLoginExpired) {
      const id = auth.tokenClaims?.sub ?? profile.userId
      return id === null || id === undefined ? null : `user:${id}`
    }
    return auth.loginRequired === false ? 'local' : null
  })
  const consumers = new Set<symbol>()
  let session: string | null = null
  let ended = false
  let generation = 0
  let controller: AbortController | undefined
  let poll: ReturnType<typeof setInterval> | undefined
  let stopIdentityWatch: (() => void) | undefined
  let removeAuthListener: (() => void) | undefined

  function invalidate(clear = false) {
    generation++
    controller?.abort()
    controller = undefined
    loading.value = false
    if (clear) { snapshot.value = null; lastLoadedAt.value = 0; error.value = false }
  }
  function stopPolling() { if (poll !== undefined) clearInterval(poll); poll = undefined }
  async function refresh() {
    now.value = Date.now()
    if (!consumers.size || document.visibilityState === 'hidden' || ended || !identity.value || loading.value) return
    const requestGeneration = generation
    loading.value = true
    const requestController = new AbortController()
    controller = requestController
    try {
      const response = await FlowqFeederService.printerStatus(requestController.signal)
      if (requestGeneration !== generation) return
      snapshot.value = response
      lastLoadedAt.value = Date.now()
      now.value = Date.now()
      error.value = false
    } catch {
      if (requestGeneration === generation) error.value = true
    } finally {
      if (requestGeneration === generation) { loading.value = false; controller = undefined }
    }
  }
  function resume() {
    stopPolling()
    now.value = Date.now()
    if (!consumers.size || document.visibilityState === 'hidden' || ended || !identity.value) return
    void refresh()
    poll = setInterval(() => { void refresh() }, 5000)
  }
  function endSession() { ended = true; session = null; stopPolling(); invalidate(true) }
  function resumeSession() {
    if (ended && identity.value) { ended = false; session = identity.value; invalidate(true); resume() }
  }
  function onFocus() { if (document.visibilityState !== 'hidden') void refresh() }
  function onStorage(event: StorageEvent) {
    if ((event.key === 'token' || event.key === 'refreshToken' || event.key === null) && event.newValue === null) endSession()
    else if (event.key === 'token') { auth.loadTokens(); resumeSession() }
  }
  function attach() {
    removeAuthListener = auth.$onAction(({ name, args, after }) => {
      if (name === 'logout' || (name === 'setIdToken' && !args[0]) || (name === 'setTokens' && !args[0])) endSession()
      else if (name === 'loadTokens' || name === 'login' || ((name === 'setIdToken' || name === 'setTokens') && args[0])) after(resumeSession)
    })
    stopIdentityWatch = watch(identity, value => {
      ended = !value
      if (session !== value) { session = value; invalidate(true) }
      resume()
    }, { immediate: true, flush: 'sync' })
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('focus', onFocus)
    window.addEventListener('storage', onStorage)
  }
  function detach() {
    stopPolling()
    stopIdentityWatch?.(); stopIdentityWatch = undefined
    removeAuthListener?.(); removeAuthListener = undefined
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('storage', onStorage)
    invalidate()
  }
  function setVisible(consumer: symbol, visible: boolean) {
    const before = consumers.size
    if (visible) consumers.add(consumer)
    else consumers.delete(consumer)
    if (!before && consumers.size) attach()
    else if (before && !consumers.size) detach()
  }
  const unavailable = computed(() => error.value || !snapshot.value?.configured || !snapshot.value.enabled || snapshot.value.stale ||
    !lastLoadedAt.value || now.value - lastLoadedAt.value > 15000)
  return { snapshot, loading, error, now, unavailable, setVisible }
})
