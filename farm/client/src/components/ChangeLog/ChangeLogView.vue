<template>
  <section class="change-log-view" aria-labelledby="change-log-title">
    <header class="change-log-heading">
      <div><h1 id="change-log-title">Change log</h1><p>Updates to your farm</p></div>
      <span class="change-log-total">{{ feed.entries.length }} {{ feed.entries.length === 1 ? 'update' : 'updates' }}</span>
    </header>
    <p class="change-log-timezone">Times shown in Eastern time (America/New_York). Dates use available deployment, verification and service records.</p>

    <div class="change-log-sync" aria-label="Update connection status" :aria-busy="feed.loading">
      <div>
        <p v-if="feed.error" class="change-log-sync-error" role="alert">Automatic updates unavailable. {{ feed.loaded ? 'Showing the last loaded history.' : 'Showing saved update history.' }} Try refreshing again.</p>
        <p v-else-if="feed.loaded && feed.monitorStatus === 'unavailable'" class="change-log-sync-error" role="alert">Automatic update monitoring is unavailable. Showing the last loaded history. The server will retry automatically.</p>
        <p v-else-if="feed.loaded && feed.monitorStatus === 'ready'" class="change-log-sync-label">Updates automatically</p>
        <p v-else-if="feed.loaded" class="change-log-sync-label">Automatic update monitoring is starting. Showing the last loaded history.</p>
        <p v-else class="change-log-sync-label">Showing saved update history while connecting.</p>
        <p v-if="feed.loading" class="change-log-checking" role="status">Checking for updates…</p>
        <time v-if="feed.lastSuccessfulCheckAt" class="change-log-last-successful" :datetime="feed.lastSuccessfulCheckAt" :title="`UTC: ${feed.lastSuccessfulCheckAt}`">Last successful update check {{ dateFormat.format(new Date(feed.lastSuccessfulCheckAt)) }}, {{ timeFormat.format(new Date(feed.lastSuccessfulCheckAt)) }}</time>
        <time v-if="feed.lastCheckedAt" class="change-log-last-checked" :datetime="feed.lastCheckedAt" :title="`UTC: ${feed.lastCheckedAt}`">Last check attempted {{ dateFormat.format(new Date(feed.lastCheckedAt)) }}, {{ timeFormat.format(new Date(feed.lastCheckedAt)) }}</time>
        <p v-else-if="!feed.loading" class="change-log-checking">The server has not confirmed an update check yet.</p>
      </div>
      <button type="button" class="change-log-refresh" :disabled="feed.loading || feed.markingRead || sessionEnded" @click="refresh">Refresh updates</button>
    </div>
    <p v-if="feed.readError" class="change-log-read-error" role="alert">Could not save which updates you have read. The unread badge will remain until this can be saved. <button type="button" :disabled="feed.markingRead || sessionEnded" @click="markVisibleRead(true)">Retry saving read status</button></p>

    <form class="change-log-filters" aria-label="Filter updates" @submit.prevent>
      <label for="change-log-search">Search updates<input id="change-log-search" v-model="search" type="search" placeholder="Search features, fixes, or printers" autocomplete="off" /></label>
      <label for="change-log-type">Update type<select id="change-log-type" v-model="category"><option value="all">All updates</option><option v-for="(label, type) in categoryLabels" :key="type" :value="type">{{ label }}</option></select></label>
      <button type="button" class="change-log-clear" :disabled="!hasFilters" @click="clearFilters">Clear filters</button>
    </form>
    <div class="change-log-results"><p role="status" aria-live="polite">Showing {{ filteredEntries.length }} of {{ feed.entries.length }} updates</p><span>Newest first</span></div>

    <ol v-if="filteredEntries.length" class="change-log-timeline" aria-label="Farm update history">
      <li v-for="entry in filteredEntries" :key="entry.id" class="change-log-item" :data-update-id="entry.id">
        <article class="change-log-card" :aria-labelledby="`update-${entry.id}`">
          <header class="change-log-card-heading">
            <div class="change-log-card-title"><span class="change-log-category" :class="`category-${entry.type}`">{{ categoryLabels[entry.type] }}</span><h2 :id="`update-${entry.id}`">{{ entry.title }}</h2></div>
            <time :datetime="entry.occurredAt" :title="`UTC: ${entry.occurredAt}`"><span>{{ dateFormat.format(new Date(entry.occurredAt)) }}</span><span>{{ timeFormat.format(new Date(entry.occurredAt)) }}</span></time>
          </header>
          <p class="change-log-summary">{{ entry.summary }}</p>
          <ul class="change-log-details"><li v-for="detail in entry.bullets" :key="detail">{{ detail }}</li></ul>
          <footer class="change-log-evidence"><span class="change-log-precision" :data-time-precision="entry.timestampPrecision">{{ entry.timestampPrecision === 'verified' ? 'Verified' : 'Recorded' }}</span><span>{{ entry.timestampSource }}</span></footer>
        </article>
      </li>
    </ol>
    <section v-else class="change-log-empty" aria-label="No matching updates"><h2>{{ hasFilters ? 'No updates found' : 'No updates recorded yet' }}</h2><p>{{ hasFilters ? 'Try another search or clear the filters to see every update.' : 'New farm updates will appear here automatically.' }}</p><button v-if="hasFilters" type="button" @click="clearFilters">Show all updates</button></section>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import type { ChangeLogEntry } from '@/data/change-log'
import { useChangeLogStore } from '@/store/change-log.store'
import { useAuthStore } from '@/store/auth.store'

const feed = useChangeLogStore()
const auth = useAuthStore()
const sessionEnded = ref(false)
const viewVisible = ref(false)
let viewMounted = false
const search = ref('')
const category = ref<'all' | ChangeLogEntry['type']>('all')
const categoryLabels: Record<ChangeLogEntry['type'], string> = { feature: 'New feature', improvement: 'Improvement', fix: 'Fix', pilot: 'B1 pilot' }
const dateFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' })
const timeFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
const hasFilters = computed(() => !!search.value || category.value !== 'all')
const filteredEntries = computed(() => {
  const query = search.value.trim().toLocaleLowerCase('en-US')
  return [...feed.entries].filter(entry => (category.value === 'all' || entry.type === category.value) &&
    (!query || [entry.title, entry.summary, ...entry.bullets, categoryLabels[entry.type]].join(' ').toLocaleLowerCase('en-US').includes(query)))
    .sort((first, second) => Date.parse(second.occurredAt) - Date.parse(first.occurredAt))
})
function clearFilters() { search.value = ''; category.value = 'all' }
let previousTitle = ''
let poll: ReturnType<typeof setInterval> | undefined
let removeAuthListener: (() => void) | undefined
function stopPolling() { if (poll !== undefined) clearInterval(poll); poll = undefined }
function refresh() { if (!sessionEnded.value) void feed.refresh() }
async function markVisibleRead(retry = false) {
  await nextTick()
  if (!viewMounted || !viewVisible.value || sessionEnded.value || !feed.loaded || feed.error || (feed.readError && !retry)) return
  await feed.markRead(filteredEntries.value.map(entry => entry.id))
}
watch(() => [feed.snapshotVersion, feed.loading, viewVisible.value, search.value, category.value], () => { void markVisibleRead() }, { flush: 'post' })
function resume() {
  stopPolling()
  viewVisible.value = document.visibilityState !== 'hidden'
  if (document.visibilityState === 'hidden' || sessionEnded.value) return
  refresh()
  poll = setInterval(refresh, 15000)
}
function onFocus() { if (document.visibilityState !== 'hidden') refresh() }
watch(() => feed.sessionIdentity, identity => { if (identity && sessionEnded.value) { sessionEnded.value = false; resume() } })
function endSession() { sessionEnded.value = true; stopPolling(); feed.reset() }
function onStorage(event: StorageEvent) { if ((event.key === 'token' || event.key === 'refreshToken' || event.key === null) && event.newValue === null) endSession() }
onMounted(() => {
  viewMounted = true
  previousTitle = document.title
  document.title = 'Change log · FDM Monster'
  // Logout starts before the auth store removes its tokens; invalidate immediately.
  removeAuthListener = auth.$onAction(({ name, args }) => {
    if (name === 'logout' || (name === 'setIdToken' && !args[0]) || (name === 'setTokens' && !args[0])) endSession()
  })
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('focus', onFocus)
  window.addEventListener('storage', onStorage)
  resume()
})
onBeforeUnmount(() => {
  viewMounted = false
  viewVisible.value = false
  stopPolling()
  removeAuthListener?.()
  document.removeEventListener('visibilitychange', resume)
  window.removeEventListener('focus', onFocus)
  window.removeEventListener('storage', onStorage)
  feed.invalidateRequests()
  if (document.title === 'Change log · FDM Monster') document.title = previousTitle
})
</script>

<style scoped>
.change-log-read-error { padding:12px 16px; margin:0 0 18px; border:1px solid #826d47; border-radius:9px; color:#e9c78d; font-size:12px; line-height:1.7; overflow-wrap:anywhere; }.change-log-read-error button { display:block; margin-top:8px; }
.change-log-last-successful { display:block; margin-top:4px; color:#a7b9ad; font-size:11px; line-height:1.6; }
.change-log-sync { display:flex; justify-content:space-between; align-items:center; gap:16px; padding:13px 16px; margin:0 0 18px; border:1px solid #3b5143; border-radius:9px; background:#202923; min-width:0; }.change-log-sync>div { min-width:0; overflow-wrap:anywhere; }.change-log-sync p { margin:0; font-size:12px; line-height:1.6; }.change-log-sync-label { color:#b6d6c1; }.change-log-sync-error { color:#e9c78d; }.change-log-last-checked,.change-log-checking { display:block; margin-top:4px!important; color:#a7b9ad; font-size:11px!important; line-height:1.6; }.change-log-refresh { flex-shrink:0; }@media(max-width:600px){.change-log-sync{align-items:flex-start;flex-direction:column;gap:10px}.change-log-refresh{align-self:flex-start}}
.change-log-view { box-sizing:border-box; width:100%; max-width:1160px; margin:0 auto; padding:28px 30px 44px; color:#e4eee8; min-width:0; }.change-log-heading { display:flex; align-items:center; justify-content:space-between; gap:16px; }.change-log-heading h1 { margin:0; font-size:30px; line-height:1.3; font-weight:700; }.change-log-heading p { margin:6px 0 0; font-size:14px; color:#afc2b6; }.change-log-total { padding:7px 11px; border:1px solid #405b4a; border-radius:20px; font-size:12px; color:#c4ddcd; white-space:nowrap; }.change-log-timezone { margin:15px 0 22px; color:#a7b9ad; font-size:12px; line-height:1.6; }.change-log-filters { display:grid; grid-template-columns:minmax(0,1fr) minmax(145px,200px) max-content; gap:12px; align-items:end; padding:16px; border:1px solid #3b5143; border-radius:10px; background:#222b25; }.change-log-filters label { display:grid; grid-template-columns:minmax(0,1fr); gap:7px; min-width:0; color:#c0d0c5; font-size:12px; }.change-log-filters input,.change-log-filters select { box-sizing:border-box; width:100%; min-width:0; max-width:100%; height:40px; padding:9px 11px; border:1px solid #5b7464; border-radius:6px; background:#17211b; color:#edf3ef; font-size:13px; }.change-log-filters select { appearance:auto; }.change-log-filters input::placeholder { color:#8fa496; opacity:1; }.change-log-view button { box-sizing:border-box; min-height:40px; max-width:100%; padding:9px 12px; border:1px solid #65836f; border-radius:6px; color:#dcebe1; font-size:12px; cursor:pointer; }.change-log-view button:disabled { opacity:.45; cursor:default; }.change-log-view input:focus-visible,.change-log-view select:focus-visible,.change-log-view button:focus-visible { outline:2px solid #9bd4af; outline-offset:2px; }.change-log-results { display:flex; justify-content:space-between; gap:12px; margin:16px 0; color:#9fb4a6; font-size:12px; }.change-log-results p { margin:0; }.change-log-results>span { white-space:nowrap; }.change-log-timeline { list-style:none; margin:0; padding:0 0 0 19px; border-left:1px solid #3c5d49; }.change-log-item { position:relative; margin:0 0 18px; min-width:0; }.change-log-item::before { position:absolute; left:-24px; top:25px; content:''; width:9px; height:9px; border-radius:50%; border:2px solid #26392c; background:#9dd5af; box-shadow:0 0 0 4px #17221b; }.change-log-card { padding:20px; border:1px solid #3c5143; border-radius:11px; background:linear-gradient(140deg,#26312a,#202823); min-width:0; overflow-wrap:anywhere; }.change-log-card-heading { display:flex; justify-content:space-between; align-items:flex-start; gap:18px; }.change-log-card-title { min-width:0; }.change-log-card h2 { margin:8px 0 0; font-size:19px; line-height:1.4; font-weight:600; }.change-log-category { display:inline-block; padding:3px 8px; border-radius:5px; background:#8bd6aa18; color:#abe1bf; font-size:10px; font-weight:600; }.category-fix { color:#d5c79a; background:#ddca8c13; }.category-improvement { color:#aacde0; background:#94c2de16; }.category-pilot { color:#d7c5e9; background:#c8a7df13; }.change-log-card time { display:grid; gap:5px; flex-shrink:0; color:#b6c9bd; font-size:11px; line-height:1.4; text-align:right; }.change-log-summary { margin:14px 0 10px; color:#c5d4ca; font-size:13px; line-height:1.65; }.change-log-details { margin:0; padding-left:18px; color:#b4c8bb; font-size:12px; line-height:1.8; }.change-log-details li+li { margin-top:4px; }.change-log-evidence { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-top:16px; padding-top:12px; border-top:1px solid #405246; color:#9caf9f; font-size:10px; }.change-log-precision { padding:2px 6px; border:1px solid #536c5b; border-radius:4px; color:#bed0c3; }.change-log-empty { text-align:center; padding:40px 20px; border:1px dashed #4c6857; border-radius:10px; background:#202923; }.change-log-empty h2 { font-size:18px; }.change-log-empty p { margin:12px 0 20px; color:#b2c5b8; font-size:13px; line-height:1.6; }@media(max-width:760px){.change-log-view{padding:20px 16px 32px}.change-log-filters{grid-template-columns:minmax(0,1fr)}.change-log-clear{justify-self:start}.change-log-card-heading{flex-direction:column;gap:12px}.change-log-card time{text-align:left;display:flex;flex-wrap:wrap;gap:5px 12px}.change-log-heading h1{font-size:25px}.change-log-card{padding:16px}.change-log-card h2{font-size:17px}}@media(max-width:400px){.change-log-heading{align-items:flex-start}.change-log-view{padding:16px 12px 28px}.change-log-timeline{padding-left:13px}.change-log-item::before{left:-18px}.change-log-results{font-size:11px}.change-log-card{padding:14px}}
</style>
