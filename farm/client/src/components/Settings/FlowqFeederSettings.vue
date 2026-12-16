<template>
  <main class="flowq-settings" aria-labelledby="flowq-heading">
    <h1 id="flowq-heading">FlowQ feeder monitor</h1>
    <p class="flowq-description">Connect FlowQ to monitor the Infinity Flows on S1, S2, S3, S4, S5 and S6 and pause the affected printer when a configured feeder fault is reported.</p>

    <p v-if="!profileLoaded" role="status">Loading your profile...</p>
    <p v-else-if="!profile.isAdmin" role="alert">An administrator account is required to manage the FlowQ connection.</p>
    <template v-else>
      <p v-if="errorMessage" role="alert" class="flowq-error">{{ errorMessage }}</p>
      <p v-if="statusError" role="alert" class="flowq-error">{{ statusError }}</p>
      <p v-if="successMessage" role="status" class="flowq-success">{{ successMessage }}</p>

      <section class="flowq-card" aria-labelledby="flowq-connection-heading">
        <div class="flowq-card-header">
          <h2 id="flowq-connection-heading">FlowQ connection</h2>
          <span class="flowq-badge" :class="{ 'flowq-warning': !connected }">{{ connectionLabel }}</span>
        </div>
        <p v-if="status && !status.configured" class="flowq-note">The server's feeder mapping must be configured before signing in.</p>
        <form class="flowq-login-form" @submit.prevent="signIn">
          <label for="flowq-email">FlowQ email
            <input id="flowq-email" v-model="email" name="flowq-email" type="email" autocomplete="username" required :disabled="signingIn || !status?.configured"/>
          </label>
          <label for="flowq-password">FlowQ password
            <input id="flowq-password" v-model="password" name="flowq-password" type="password" autocomplete="current-password" required :disabled="signingIn || !status?.configured"/>
          </label>
          <button class="flowq-button flowq-primary" type="submit" :disabled="!canSignIn">{{ signingIn ? 'Signing in...' : connected ? 'Reconnect FlowQ' : 'Sign in to FlowQ' }}</button>
        </form>
        <p class="flowq-note">The server keeps the monitoring session so monitoring continues when this page is closed. Your password is cleared after submission and is not saved by FDM Monster.</p>
      </section>

      <section class="flowq-card" aria-labelledby="flowq-monitor-heading">
        <div class="flowq-card-header">
          <h2 id="flowq-monitor-heading">Feeder protection</h2>
          <button type="button" class="flowq-button" :disabled="refreshing || signingIn" @click="refreshStatus">{{ refreshing ? 'Refreshing...' : 'Refresh status' }}</button>
        </div>
        <p v-if="!status" role="status">Loading monitor status...</p>
        <template v-else>
          <p class="flowq-mode" :class="{ 'flowq-warning-text': !pauseReady }">{{ monitorLabel }}</p>
          <p v-if="status.error" class="flowq-error" role="alert">{{ status.error }}</p>
          <p class="flowq-note">Last successful status: {{ formatTime(status.lastSuccessAt) }}. Server checks FlowQ every {{ status.pollingIntervalMs / 1000 }} seconds when connected.</p>
          <p v-if="!status.feeders.length" class="flowq-note">No feeder status is available yet.</p>
          <article v-for="feeder in status.feeders" :key="feeder.feederId" class="flowq-feeder">
            <div class="flowq-card-header">
              <h3>{{ feeder.name || `Feeder for printer ${feeder.printerId}` }}</h3>
              <span class="flowq-badge" :class="{ 'flowq-warning': !feeder.online || stale }">{{ stale ? 'Status unavailable' : feeder.online ? 'Online' : 'Offline' }}</span>
            </div>
            <dl class="flowq-states">
              <div><dt>Side A</dt><dd>{{ feeder.stateA ?? 'Unavailable' }}</dd></div>
              <div><dt>Side B</dt><dd>{{ feeder.stateB ?? 'Unavailable' }}</dd></div>
              <div><dt>Printer enabled</dt><dd>{{ feeder.printerEnabled === true ? 'Yes' : feeder.printerEnabled === false ? 'No' : 'Unverified' }}</dd></div>
              <div><dt>Last normal pause</dt><dd>{{ formatTime(feeder.lastPauseAt) }}</dd></div>
            </dl>
            <p v-if="feeder.printerEnabled === false" class="flowq-warning-text">{{ feeder.name || 'This printer' }} is disabled in FDM Monster. Automatic pauses are inactive until this printer is enabled.</p>
            <p v-else-if="stale" class="flowq-warning-text">No current feeder status is available. Automatic pause readiness cannot be confirmed.</p>
            <p v-else class="flowq-note">{{ feeder.message }}</p>
            <p v-if="!stale && feeder.faults.length" class="flowq-error">{{ feeder.faults.join('; ') }}</p>
          </article>
          <p class="flowq-note flowq-coverage">Only configured fault states trigger a pause: {{ status.configuredFaultStates.join(', ') || 'none' }}. Loading and cutting fault coverage has not been verified. Unknown states and offline devices do not trigger pauses. Recovery never automatically resumes a print.</p>
        </template>
      </section>
    </template>
  </main>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { FlowqFeederService } from '@/backend/flowq-feeder.service'
import type { FlowqMonitorStatus } from '@/models/flowq-feeder.model'
import { useProfileStore } from '@/store/profile.store'

const profile = useProfileStore()
const profileLoaded = ref(false)
const status = ref<FlowqMonitorStatus | null>(null)
const email = ref(''), password = ref('')
const signingIn = ref(false), refreshing = ref(false)
const errorMessage = ref(''), statusError = ref(''), successMessage = ref('')
let timer: ReturnType<typeof setInterval> | undefined
let disposed = false

const stale = computed(() => !!statusError.value || status.value?.stale !== false)
const connected = computed(() => status.value?.authentication?.authenticated === true && !stale.value)
const pauseReady = computed(() => !signingIn.value && !status.value?.authentication?.signingIn && !stale.value && status.value?.automaticPauseReady === true)
const canSignIn = computed(() => profile.isAdmin && status.value?.configured && !!email.value.trim() && !!password.value && !signingIn.value && !status.value?.authentication?.signingIn && !refreshing.value)
const connectionLabel = computed(() => signingIn.value || status.value?.authentication?.signingIn
  ? 'Signing in...' : connected.value ? 'Connected' : stale.value && status.value?.authentication?.authenticated ? 'Connection unavailable' : 'Sign-in required')
const monitorLabel = computed(() => {
  if (!status.value?.configured) return 'Feeder mapping is not configured.'
  if (!status.value.enabled) return 'Feeder monitoring is disabled.'
  if (signingIn.value || status.value.authentication?.signingIn) return 'Updating the FlowQ connection. Automatic pause readiness is being checked.'
  if (stale.value) return 'Waiting for a current FlowQ status.'
  if (status.value.dryRun) return 'Monitoring only. Automatic pauses are inactive.'
  if (!status.value.faultRulesConfigured) return 'No feeder fault states are configured.'
  return pauseReady.value ? 'Automatic pause is ready for configured faults.' : 'Automatic pauses are currently inactive.'
})

async function refreshStatus() {
  if (disposed || !profile.isAdmin || refreshing.value || signingIn.value) return
  refreshing.value = true
  try {
    const current = await FlowqFeederService.status()
    if (!disposed && profile.isAdmin) { status.value = current; statusError.value = '' }
  } catch {
    if (!disposed) statusError.value = 'Monitor status could not be refreshed. Check your FDM Monster connection.'
  } finally { refreshing.value = false }
}

async function signIn() {
  if (!canSignIn.value) return
  signingIn.value = true
  errorMessage.value = ''; successMessage.value = ''
  const submittedPassword = password.value
  password.value = ''
  try {
    const current = await FlowqFeederService.login(email.value.trim(), submittedPassword)
    if (!disposed && profile.isAdmin) {
      status.value = current; statusError.value = ''
      successMessage.value = 'Signed in to FlowQ.'
    }
  } catch (error) {
    if (!disposed) errorMessage.value = error instanceof Error ? error.message : 'FlowQ sign-in could not be completed.'
  } finally { password.value = ''; signingIn.value = false }
}

function formatTime(value?: number | null) {
  return value ? new Date(value).toLocaleString() : 'Not recorded'
}

watch(() => profile.isAdmin, isAdmin => {
  if (!isAdmin) { password.value = ''; email.value = ''; status.value = null; errorMessage.value = ''; successMessage.value = '' }
})
onMounted(async () => {
  try { if (!profile.userId) await profile.getProfile() }
  catch { /* The role guard remains closed if profile loading fails. */ }
  profileLoaded.value = true
  if (disposed || !profile.isAdmin) return
  await refreshStatus()
  if (!disposed) timer = setInterval(() => { void refreshStatus() }, 5000)
})
onUnmounted(() => {
  disposed = true
  if (timer) clearInterval(timer)
  password.value = ''; email.value = ''
})
</script>

<style scoped>
.flowq-settings { max-width:1080px; padding:24px; color:#e4eee7; }
.flowq-settings h1 { font-size:23px; font-weight:600; margin-bottom:8px; }
.flowq-settings h2 { font-size:17px; font-weight:600; }
.flowq-settings h3 { font-size:15px; font-weight:600; }
.flowq-description,.flowq-note { color:#adbeaf; font-size:13px; line-height:1.6; }
.flowq-description { margin-bottom:22px; }
.flowq-card { background:#202b24; border:1px solid #3e5145; border-radius:12px; padding:20px; margin-top:18px; }
.flowq-card-header { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; margin-bottom:14px; }
.flowq-login-form { display:flex; flex-wrap:wrap; gap:14px; align-items:flex-end; margin:14px 0; }
.flowq-login-form label { display:grid; gap:7px; flex:1 1 230px; min-width:0; font-size:13px; }
.flowq-login-form input { width:100%; border:1px solid #627969; border-radius:6px; padding:10px 12px; color:#edf4ef; background:#17231b; }
.flowq-login-form input:focus-visible,.flowq-button:focus-visible { outline:2px solid #b6e2c2; outline-offset:3px; }
.flowq-button { border:1px solid #637d6c; border-radius:6px; padding:9px 13px; color:#e4eee7; font-size:13px; min-height:41px; cursor:pointer; }
.flowq-primary { background:#487959; border-color:#7aaa89; }
.flowq-button:disabled,.flowq-login-form input:disabled { opacity:.5; cursor:default; }
.flowq-badge { display:inline-block; background:#7ad49b18; color:#a5dfb9; padding:4px 10px; border-radius:12px; font-size:12px; }
.flowq-warning { background:#ffba6618; color:#ffd09c; }
.flowq-warning-text { color:#ffd09c; font-size:13px; line-height:1.6; }
.flowq-mode { margin-bottom:9px; font-size:14px; }
.flowq-error { color:#ffb9ac; font-size:13px; line-height:1.6; overflow-wrap:anywhere; margin:9px 0; }
.flowq-success { color:#a5dfb9; font-size:13px; margin:9px 0; }
.flowq-feeder { margin-top:18px; padding-top:18px; border-top:1px solid #435649; }
.flowq-states { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:16px; margin-bottom:14px; }
.flowq-states dt { font-size:12px; color:#adbeaf; margin-bottom:5px; }
.flowq-states dd { font-size:14px; overflow-wrap:anywhere; }
.flowq-coverage { margin-top:20px; padding-top:15px; border-top:1px solid #435649; }
@media(max-width:650px) { .flowq-settings { padding:16px 12px; }.flowq-card { padding:16px; }.flowq-login-form button { width:100%; } }
</style>
