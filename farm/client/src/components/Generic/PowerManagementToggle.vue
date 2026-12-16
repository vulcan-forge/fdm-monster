<template>
  <section class="power-master" :class="{ 'power-master-on': power.snapshot.enabled }" aria-labelledby="power-master-heading">
    <div><h2 id="power-master-heading">{{ power.snapshot.enabled ? 'Power management on' : 'Power management off' }}</h2><p v-if="power.snapshot.enabled">Circuit checks, meter polling and server-managed delayed starts are enabled. Assigned meters must report live wattage before a print can start.</p><p v-else>Circuit checks, meter polling and delayed starts are disabled. Ordinary printing works normally. Circuit and meter settings are retained, so you can prepare them before installing the monitors.</p><p v-if="!power.snapshot.enabled" class="power-master-detail">Manual meter power controls stay disabled. You can still configure circuits and test a meter connection. Switching this off cancels waiting delayed jobs; it does not start or resend a print.</p></div>
    <label v-if="profile.isAdmin" class="power-master-control" for="power-management-enabled"><input id="power-management-enabled" type="checkbox" role="switch" :checked="power.snapshot.enabled" :disabled="!power.loaded || power.savingSettings || !!power.error" @change="changeMode"/><span>{{ power.savingSettings ? 'Saving…' : 'Enable power management' }}</span></label>
    <p v-else class="power-master-detail">An administrator can change this setting.</p>
    <p v-if="error" role="alert" class="power-master-error">{{ error }}</p>
  </section>
</template>
<script setup lang="ts">
import { ref } from 'vue'
import { usePowerStore } from '@/store/power.store'
import { useProfileStore } from '@/store/profile.store'
import { uploadErrorMessage } from '@/utils/error.utils'
const power = usePowerStore(), profile = useProfileStore()
const error = ref('')
async function changeMode(event: Event) {
  const input = event.target as HTMLInputElement
  const enabled = input.checked
  input.checked = power.snapshot.enabled
  if (!profile.isAdmin || power.savingSettings || enabled === power.snapshot.enabled) return
  if (!enabled && power.pendingAttempts.length && !confirm('Turn off power management?\n\nWaiting delayed print batches will be cancelled. No new delayed start or power-control command will run, and nothing will be resent. A print already running will continue. Circuit and meter settings will be kept.')) return
  error.value = ''
  try { await power.setEnabled(enabled) }
  catch (cause) { error.value = uploadErrorMessage(cause) }
}
</script>
<style scoped>
.power-master { border:1px solid #9d8558; border-radius:10px; padding:17px 18px; margin:16px 0; background:#d6b8790c; display:flex; flex-wrap:wrap; align-items:center; gap:16px; min-width:0; }.power-master-on { border-color:#4c9270; background:#78c99b0b; }.power-master>div { flex:1 1 280px; min-width:0; }.power-master h2 { color:#ead4a8; font-size:18px; margin-bottom:7px; }.power-master-on h2 { color:#a1dfb9; }.power-master p { font-size:12px; line-height:1.6; margin:5px 0; color:#c2d0c6; }.power-master .power-master-detail { color:#9eb4a5; font-size:11px; }.power-master .power-master-control { display:flex; flex:0 1 auto; align-items:center; gap:10px; font-size:13px; cursor:pointer; }.power-master .power-master-control input { appearance:auto; width:19px; height:19px; padding:0; accent-color:#399366; cursor:pointer; }.power-master .power-master-control input:disabled { cursor:default; opacity:.5; }.power-master .power-master-error { flex-basis:100%; color:#ffb7a4; overflow-wrap:anywhere; }
</style>
