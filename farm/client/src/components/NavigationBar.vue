<template>
  <v-navigation-drawer
    permanent
    rail
  >
    <div class="d-flex justify-center align-center logo-container">
      <v-img
        alt="FDM Monster Logo"
        :src="imgLogo"
        class="logo-image"
        transition="scale-transition"
      />
    </div>

    <v-divider />

    <v-list
      density="compact"
      nav
    >
      <v-tooltip
        v-for="([icon, title, path], i) in items"
        :key="i"
        location="end"
      >
        <template #activator="{ props }">
          <v-list-item
            v-bind="props"
            :to="path"
            :aria-label="title === 'Change log' && feed.unreadCount ? `Change log, ${feed.unreadCount} unread ${feed.unreadCount === 1 ? 'update' : 'updates'}` : title"
            :class="{ 'change-log-nav-item': title === 'Change log' }"
            :prepend-icon="title === 'Change log' ? undefined : icon"
            density="comfortable"
            router-link
          >
            <template v-if="title === 'Change log'" #prepend>
              <span class="change-log-nav-icon">
                <v-icon :icon="icon" />
                <span v-if="feed.unreadCount" class="change-log-unread-badge" aria-hidden="true">{{ feed.unreadCount > 99 ? '99+' : feed.unreadCount }}</span>
              </span>
            </template>
          </v-list-item>
        </template>
        <span>{{ title }}</span>
      </v-tooltip>
    </v-list>
  </v-navigation-drawer>
</template>

<script lang="ts" setup>
import imgLogo from '@/assets/logo.png'
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useAuthStore } from '@/store/auth.store'
import { useProfileStore } from '@/store/profile.store'
import { useChangeLogStore } from '@/store/change-log.store'

const feed = useChangeLogStore()
const auth = useAuthStore()
const profile = useProfileStore()
const identity = computed(() => {
  if (auth.hasAuthToken && !auth.isLoginExpired) {
    const userId = auth.tokenClaims?.sub ?? profile.userId
    return userId !== null && userId !== undefined ? `user:${userId}` : null
  }
  return auth.loginRequired === false ? 'local' : null
})
let poll: ReturnType<typeof setInterval> | undefined
let stopIdentityWatch: (() => void) | undefined
let removeAuthListener: (() => void) | undefined
let sessionEnded = false
function stopPolling() { if (poll !== undefined) clearInterval(poll); poll = undefined }
function refresh() { if (!sessionEnded && identity.value) void feed.refresh(true) }
function resume() {
  stopPolling()
  if (document.visibilityState === 'hidden' || sessionEnded || !identity.value) return
  refresh()
  poll = setInterval(refresh, 60000)
}
function onFocus() { if (document.visibilityState !== 'hidden') refresh() }
function endSession() { sessionEnded = true; stopPolling(); feed.setSession(null) }
function resumeSession() {
  if (sessionEnded && identity.value) { sessionEnded = false; feed.setSession(identity.value); resume() }
}
function onStorage(event: StorageEvent) {
  if ((event.key === 'token' || event.key === 'refreshToken' || event.key === null) && event.newValue === null) endSession()
  else if (event.key === 'token') { auth.loadTokens(); resumeSession() }
}
onMounted(() => {
  removeAuthListener = auth.$onAction(({ name, args, after }) => {
    if (name === 'logout' || (name === 'setIdToken' && !args[0]) || (name === 'setTokens' && !args[0])) endSession()
    else if (name === 'loadTokens' || name === 'login' || ((name === 'setIdToken' || name === 'setTokens') && args[0])) after(resumeSession)
  })
  stopIdentityWatch = watch(identity, value => {
    sessionEnded = !value
    feed.setSession(value)
    resume()
  }, { immediate: true, flush: 'sync' })
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('focus', onFocus)
  window.addEventListener('storage', onStorage)
})
onBeforeUnmount(() => {
  stopPolling()
  stopIdentityWatch?.()
  removeAuthListener?.()
  document.removeEventListener('visibilitychange', resume)
  window.removeEventListener('focus', onFocus)
  window.removeEventListener('storage', onStorage)
  feed.invalidateRequests()
})

const items = [
  ['dashboard', 'Dashboard', '/dashboard'],
  ['view_module', 'Printer Grid', '/printer-grid'],
  ['mdi:mdi-printer', 'Printers', '/printer-list'],
  ['mdi:mdi-camera', 'Cameras', '/cameras'],
  ['mdi:mdi-history', 'Print Jobs', '/jobs'],
  ['mdi:mdi-folder', 'Files', '/files'],
  ['mdi:mdi-bug', 'Maintenance', '/maintenance-logs'],
  ['mdi:mdi-timeline-clock-outline', 'Change log', '/change-log'],
  ['mdi:mdi-cog', 'Settings', '/settings']
]
</script>

<style scoped>
.change-log-nav-item { overflow:visible; }
.change-log-nav-icon { position:relative; display:inline-flex; align-items:center; justify-content:center; width:24px; height:24px; }
.change-log-nav-icon :deep(.v-icon) { opacity:.7; }
.change-log-unread-badge { box-sizing:border-box; position:absolute; top:-8px; right:-8px; display:flex; align-items:center; justify-content:center; min-width:18px; height:18px; padding:0 4px; border:1px solid #58151c; border-radius:10px; background:#ed334b; color:#fff; font-size:10px; line-height:16px; font-weight:700; font-variant-numeric:tabular-nums; pointer-events:none; }
.logo-container {
  height: 64px;
}

.logo-image {
  width: 40px;
  max-width: 40px;
  max-height: 40px;
}
</style>
