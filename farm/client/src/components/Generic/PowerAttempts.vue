<template>
  <section v-if="power.pendingAttempts.length || (power.loaded && power.error && (power.snapshot.meters.length || power.snapshot.attempts.length))" class="power-attempts" aria-label="Scheduled print attempts">
    <header><strong>Power and scheduled prints</strong><router-link to="/settings/power">Manage circuits</router-link></header>
    <p v-if="power.error" role="status" class="power-state-error">Power status is unavailable. Last shown results may be stale. {{ power.error }}</p>
    <article v-for="attempt in power.pendingAttempts" :key="attempt.id">
      <div><strong>{{ attempt.jobs.map(job => printerName(job.printerId)).join(', ') }}</strong><span class="attempt-file">{{ [...new Set(attempt.jobs.map(job => job.fileName))].join(', ') }}</span><small>{{ attempt.status === 'blocked' ? 'Waiting for your decision' : attempt.status === 'scheduled' ? `Scheduled ${powerDate(attempt.dueAt)}` : 'Server is checking / starting this batch' }}</small></div>
      <button v-if="attempt.status === 'blocked'" type="button" :disabled="!power.snapshot.enabled" @click="power.reopen(attempt.id)">Choose delay</button>
      <button v-if="['blocked','scheduled'].includes(attempt.status)" type="button" :disabled="busy === attempt.id" @click="cancel(attempt.id)">Cancel</button>
    </article>
    <p v-if="error" role="alert" class="power-state-error">{{ error }}</p>
  </section>
</template>
<script setup lang="ts">
import { ref } from 'vue'
import { usePowerStore } from '@/store/power.store'
import { usePrinterStore } from '@/store/printer.store'
import { powerDate } from '@/models/power.model'
import { uploadErrorMessage } from '@/utils/error.utils'
const power = usePowerStore(), printers = usePrinterStore()
const busy = ref(''), error = ref('')
function printerName(id: number) { return printers.printer(id)?.name || `Printer ${id}` }
async function cancel(id: string) {
  busy.value = id; error.value = ''
  try { await power.cancel(id) } catch (cause) { error.value = uploadErrorMessage(cause) }
  finally { busy.value = '' }
}
</script>
<style scoped>
.power-attempts { margin:12px 16px; padding:12px 14px; background:#202b26; border:1px solid #3a5647; border-radius:12px; font-size:12px; min-width:0; }.power-attempts header { display:flex; justify-content:space-between; flex-wrap:wrap; gap:10px; margin-bottom:8px; }.power-attempts header a { color:#9bd8b7; }.power-attempts article { display:flex; flex-wrap:wrap; gap:10px; padding:9px 0; align-items:center; border-top:1px solid #36453c; }.power-attempts article div { display:grid; gap:4px; flex:1 1 200px; min-width:0; }.attempt-file { color:#c6d3cb; overflow-wrap:anywhere; }small { color:#a4b7aa; }.power-attempts button { border:1px solid #65816d; border-radius:5px; padding:6px 9px; color:#d6ecde; }.power-attempts button:disabled { opacity:.4; }.power-state-error { color:#ffc09d; margin:6px 0; }
</style>
