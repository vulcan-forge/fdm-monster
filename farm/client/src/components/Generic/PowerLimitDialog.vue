<template>
  <v-dialog :model-value="!!power.prompt" max-width="600" persistent>
    <section v-if="power.prompt" class="power-dialog" role="document" aria-labelledby="power-limit-title">
      <h2 id="power-limit-title">Print blocked by circuit capacity</h2>
      <p>{{ power.prompt.message }}</p>
      <div v-for="(circuit, index) in power.prompt.assessment?.circuits || []" :key="circuit.circuitId || index" class="power-assessment">
        <strong>{{ circuit.circuitName || circuit.name || 'Circuit' }}</strong>
        <dl><div><dt>Current draw</dt><dd>{{ powerWatts(circuit.currentWatts) }}</dd></div><div v-if="circuit.reservedWatts"><dt>Startup allowances</dt><dd>{{ powerWatts(circuit.reservedWatts) }}</dd></div><div v-if="typeof circuit.additionalWatts === 'number'"><dt>Additional startup draw</dt><dd>{{ powerWatts(circuit.additionalWatts) }}</dd></div><div><dt>Projected / limit</dt><dd>{{ powerWatts(circuit.projectedWatts) }} / {{ powerWatts(circuit.maxWatts) }}</dd></div></dl>
        <p v-if="circuit.reason" class="power-reason">{{ circuit.reason }}</p>
      </div>
      <p class="power-caption">A delayed attempt runs once on the server, using fresh meter readings and the limits in effect then. If capacity is still unavailable or the printer is busy, it is cancelled and recorded in printer alerts. Closing your browser does not stop the timer.</p>
      <p v-if="power.decisionError" role="alert" class="power-form-error">{{ power.decisionError }}</p>
      <div class="power-delay-row"><label for="power-delay">Start in</label><select id="power-delay" v-model.number="minutes" :disabled="power.deciding"><option v-for="delay in POWER_DELAYS" :key="delay" :value="delay">{{ delay }} minutes</option></select></div>
      <footer><button type="button" class="power-button" :disabled="power.deciding" @click="power.decide()">Cancel</button><button type="button" class="power-button power-primary" :disabled="power.deciding" @click="power.decide(minutes)">{{ power.deciding ? 'Saving…' : `Start in ${minutes} minutes` }}</button></footer>
    </section>
  </v-dialog>
</template>
<script setup lang="ts">
import { ref, watch } from 'vue'
import { usePowerStore } from '@/store/power.store'
import { POWER_DELAYS, powerWatts } from '@/models/power.model'
const power = usePowerStore()
const minutes = ref(10)
watch(() => power.prompt?.attemptId, () => { minutes.value = 10 })
</script>
<style scoped>
.power-dialog { background:#232b26; color:#e9f0eb; border:1px solid #435447; padding:25px; border-radius:12px; max-height:85dvh; overflow:auto; }.power-dialog h2 { font-size:21px; line-height:1.3; margin:0 0 14px; }.power-dialog p { font-size:13px; line-height:1.6; margin-bottom:14px; overflow-wrap:anywhere; }.power-caption { color:#b3c3b9; }.power-assessment { border:1px solid #586249; background:#c7b26109; padding:13px; border-radius:8px; margin:12px 0; }.power-assessment strong { font-size:14px; }.power-assessment dl { font-size:12px; margin-top:9px; display:grid; gap:6px; }.power-assessment dl div { display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; }.power-assessment dt { color:#aebfb3; }.power-assessment dd { margin:0; }.power-reason,.power-form-error { color:#ffaaa0; }.power-delay-row,footer { display:flex; gap:12px; align-items:center; flex-wrap:wrap; }.power-delay-row { margin:20px 0; font-size:14px; }select { color:#edf4ef; border:1px solid #627569; background:#1b231e; border-radius:6px; padding:9px 30px 9px 10px; appearance:auto; }footer { justify-content:flex-end; }.power-button { font-size:13px; border:1px solid #6d8072; border-radius:7px; padding:10px 14px; cursor:pointer; }.power-primary { background:#257a55; border-color:#3c9d70; }.power-button:disabled { opacity:.5; cursor:wait; }
</style>
