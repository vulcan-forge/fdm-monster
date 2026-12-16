<template>
  <v-dialog :model-value="bed.dialogPrinterId !== null" max-width="940" persistent>
    <section v-if="bed.dialogPrinterId !== null" class="camera-bed-dialog" role="document" aria-labelledby="camera-bed-title">
      <header><h2 id="camera-bed-title">{{ printer?.name || 'B1' }} camera bed check</h2><button type="button" :disabled="!!bed.busy" aria-label="Close camera bed check without printing" @click="bed.close()">Close</button></header>
      <p class="pilot-label">B1 pilot <span v-if="printer">· {{ printer.mode === 'test' ? 'Test mode' : 'Enforced' }}</span></p>
      <p v-if="printer?.mode === 'test'">Camera results do not block prints in test mode. Manual checks capture an image and never start a print.</p>
      <p v-else-if="printer">Enforced mode checks B1 before a print starts. An object, unavailable camera, or inconclusive result blocks the retained request until you retry or explicitly override it.</p>
      <p v-if="bed.error" class="camera-error" role="alert">Camera status is unavailable; the last shown result may be stale. {{ bed.error }}</p>
      <p v-if="bed.actionError" class="camera-error" role="alert">{{ bed.actionError }}</p>
      <p v-if="bed.actionMessage" class="camera-success" role="status">{{ bed.actionMessage }}</p>
      <p v-if="!printer && !bed.error" role="status">Loading B1 pilot status...</p>
      <template v-if="printer">
        <p v-if="printer.readinessReason" class="camera-caution" role="status">{{ printer.readinessReason }}</p>
        <p class="camera-caption">{{ printer.calibrated ? 'Empty-bed reference saved.' : 'No empty-bed reference saved.' }} {{ printer.coverageValidated ? 'Full-bed coverage validated.' : 'Full-bed camera coverage has not been validated; a partial view cannot prove the bed is empty.' }}</p>

        <section v-if="bed.selectedAttemptId" class="blocked-bed-request" aria-label="Retained print awaiting camera decision">
          <h3>Print blocked by B1 camera check</h3>
          <p v-if="attempt || bed.directBlock" class="camera-result" :class="`result-${attempt?.result || bed.directBlock?.result}`">{{ bedCheckResultLabel(attempt?.result || bed.directBlock!.result) }}</p>
          <p>{{ attempt?.reason || bed.directBlock?.reason || 'This request is no longer awaiting a camera decision. Check its current status before submitting another print.' }}</p>
          <ul v-if="attempt"><li v-for="(job, index) in requestJobs" :key="`${job.printerId}-${index}`"><strong>{{ printerName(job.printerId) }}</strong> — {{ job.fileName }}</li></ul>
          <p v-else-if="bed.directBlock"><strong>{{ printer.name }}</strong> — {{ bed.directBlock.fileName }}</p>
          <BedCheckImage v-if="requestInspectionId" :printer-id="printer.printerId" :inspection-id="requestInspectionId" alt="Snapshot used for this blocked print request" />
          <template v-if="attempt">
            <p class="camera-caption">Retry checks the bed again and may start this exact retained print request if the check and normal printer checks pass.</p>
            <button type="button" :disabled="!!bed.busy || !canOperate" @click="bed.retry(attempt.attemptId)">{{ bed.busy === 'retry' ? 'Checking and retrying...' : 'Check again and retry print' }}</button>
            <div v-if="attempt.canOverride" class="camera-override">
              <p>Override applies once to this retained request and may start every printer listed above. Other printer and physical bed-clear checks still apply.</p>
              <label class="camera-checkbox"><input v-model="overrideConfirmed" type="checkbox" :disabled="!!bed.busy || !canOperate" /> I inspected the bed and accept overriding this camera result for this request once.</label>
              <label class="camera-reason">Reason for override (5–500 characters)<textarea v-model="overrideReason" rows="2" minlength="5" maxlength="500" :disabled="!!bed.busy || !canOperate" placeholder="Explain why it is safe to proceed" /></label>
              <button type="button" class="camera-override-button" :disabled="!canOverride" @click="overrideRequest">{{ bed.busy === 'override' ? 'Submitting print request...' : 'Override and print once' }}</button>
            </div>
          </template>
          <p v-else-if="bed.directBlock" class="camera-caution">Waiting for the current retained request details. Printing remains blocked.</p>
          <button v-if="attempt" type="button" :disabled="!!bed.busy || !canOperate" @click="bed.cancel(attempt.attemptId)">{{ bed.busy === 'cancel' ? 'Cancelling request...' : 'Cancel retained print request' }}</button>
          <button type="button" :disabled="!!bed.busy" @click="bed.selectedAttemptId = null">Back without printing</button>
        </section>

        <template v-else>
          <section class="camera-latest" aria-label="Latest manual camera check">
            <h3>Latest camera check</h3>
            <template v-if="printer.latestInspection">
              <p class="camera-result" :class="`result-${printer.latestInspection.result}`">{{ bedCheckResultLabel(printer.latestInspection.result) }}</p>
              <p>{{ printer.latestInspection.reason }}</p>
              <p class="camera-caption">Captured {{ capturedTime(printer.latestInspection.capturedAt) }}</p>
              <p v-if="printer.latestInspection.selectedReferenceId" class="camera-caption">Matched reference: {{ referenceLabel(printer.latestInspection.selectedReferenceId) }}</p>
            </template>
            <p v-else>No camera check has been recorded yet.</p>
            <div class="camera-image-grid">
              <BedCheckImage v-if="printer.latestInspection" :printer-id="printer.printerId" :inspection-id="printer.latestInspection.id" alt="Latest B1 camera snapshot" />
              <BedCheckImage v-if="printer.calibrated" :printer-id="printer.printerId" :version="bed.referenceVersion" alt="Saved empty-bed reference" />
            </div>
            <details v-if="printer.latestInspection?.hasDebugImage" class="camera-difference"><summary>Detection difference image</summary><BedCheckImage :printer-id="printer.printerId" :inspection-id="printer.latestInspection.id" difference alt="B1 detection difference overlay" /></details>
            <button type="button" class="camera-primary" :disabled="!!bed.busy || !canOperate" @click="bed.inspect(printer.printerId)">{{ bed.busy === 'inspect' ? 'Checking camera...' : printer.latestInspection ? 'Check again (no print)' : 'Check bed (no print)' }}</button>
          </section>
          <section v-if="printer.blockedAttempts.length" class="camera-pending" aria-label="Retained requests awaiting camera decision">
            <h3>Waiting camera decisions</h3>
            <button v-for="pending in printer.blockedAttempts" :key="pending.attemptId" type="button" :disabled="!!bed.busy" @click="bed.selectedAttemptId = pending.attemptId">Review retained request: {{ pending.fileName }}</button>
          </section>
          <details v-if="isAdmin" class="camera-settings">
            <summary>Pilot settings and empty-bed reference</summary>
            <p>Test mode leaves printing unchanged. Enforced mode blocks uncertain or unavailable checks even when the pilot is not ready.</p>
            <label class="camera-mode">Pilot mode<select v-model="selectedMode" :disabled="!!bed.busy"><option value="test">Test mode</option><option value="enforce">Enforced</option></select></label>
            <button type="button" :disabled="!!bed.busy || selectedMode === printer.mode" @click="bed.saveSettings(printer.printerId, selectedMode)">{{ bed.busy === 'settings' ? 'Saving mode...' : selectedMode === 'enforce' ? 'Enable pre-print enforcement' : 'Save test mode' }}</button>
            <BedCheckCalibration :printer="printer" />
          </details>
        </template>
      </template>
      <footer><button type="button" :disabled="!!bed.busy || bed.loading" @click="bed.refresh()">Refresh status</button><button type="button" :disabled="!!bed.busy" @click="bed.close()">Close without printing</button></footer>
    </section>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useBedCheckStore } from '@/store/bed-check.store'
import { useAuthStore } from '@/store/auth.store'
import { useProfileStore } from '@/store/profile.store'
import { usePrinterStore } from '@/store/printer.store'
import { bedCheckResultLabel } from '@/models/bed-check.model'
import type { BedCheckMode } from '@/models/bed-check.model'
import BedCheckImage from './BedCheckImage.vue'
import BedCheckCalibration from './BedCheckCalibration.vue'

const bed = useBedCheckStore(), auth = useAuthStore(), profile = useProfileStore(), printers = usePrinterStore()
const printer = computed(() => bed.dialogPrinter)
const attempt = computed(() => bed.selectedAttempt)
const overrideConfirmed = ref(false), overrideReason = ref('')
const selectedMode = ref<BedCheckMode>('test')
const isAdmin = computed(() => auth.loginRequired === false || profile.roles.includes('ADMIN'))
const canOperate = computed(() => auth.loginRequired === false || profile.roles.some(role => role === 'ADMIN' || role === 'OPERATOR'))
const canOverride = computed(() => !!attempt.value?.canOverride && !!attempt.value.jobs?.length && canOperate.value && !bed.busy && overrideConfirmed.value && overrideReason.value.trim().length >= 5 && overrideReason.value.trim().length <= 500)
const requestInspectionId = computed(() => attempt.value?.inspectionId || bed.directBlock?.inspectionId)
const requestJobs = computed(() => attempt.value?.jobs?.length ? attempt.value.jobs : attempt.value ? [{ printerId: attempt.value.printerId, fileName: attempt.value.fileName }] : [])
const printerName = (id: number) => printers.printer(id)?.name || (id === printer.value?.printerId ? printer.value.name : `Printer ${id}`)
const capturedTime = (value: string | number) => Number.isNaN(new Date(value).getTime()) ? 'at an unknown time' : new Date(value).toLocaleString()
const referenceLabel = (id: string) => printer.value?.references?.find(reference => reference.id === id)?.label || 'Previously saved reference'
watch(() => [bed.dialogPrinterId, bed.selectedAttemptId, attempt.value?.inspectionId], () => { overrideConfirmed.value = false; overrideReason.value = '' })
watch(() => printer.value?.mode, value => { selectedMode.value = value || 'test' }, { immediate: true })
async function overrideRequest() {
  if (!canOverride.value || !attempt.value) return
  await bed.override(attempt.value.attemptId, attempt.value.inspectionId, overrideConfirmed.value, overrideReason.value)
}
</script>

<style scoped>
.camera-bed-dialog { padding:24px; border:1px solid #47604f; border-radius:12px; background:#202923; color:#e7eee9; max-height:90dvh; overflow:auto; }.camera-bed-dialog header,.camera-bed-dialog footer { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; }.camera-bed-dialog h2 { font-size:21px; line-height:1.3; }.camera-bed-dialog h3 { font-size:16px; margin-bottom:10px; }.camera-bed-dialog p { margin:10px 0; font-size:13px; line-height:1.55; overflow-wrap:anywhere; }.pilot-label { color:#b4d5bf; font-weight:600; }.camera-bed-dialog button { padding:9px 12px; border:1px solid #678470; border-radius:6px; font-size:12px; color:inherit; cursor:pointer; }.camera-bed-dialog button:disabled { opacity:.5; cursor:default; }.camera-bed-dialog button:focus-visible,.camera-bed-dialog input:focus-visible { outline:2px solid #a1dcb6; outline-offset:2px; }.camera-bed-dialog .camera-error { color:#ffb7a6; }.camera-bed-dialog .camera-caution { color:#edcb91; }.camera-bed-dialog .camera-success { color:#a3dfb9; }.camera-bed-dialog .camera-caption { color:#aebeb3; font-size:12px; }.camera-result { font-weight:700; }.result-clear { color:#a3dfb9; }.result-occupied,.result-inconclusive,.result-unavailable { color:#edcb91; }.camera-latest,.blocked-bed-request,.camera-pending { border:1px solid #4f6657; border-radius:9px; padding:16px; margin-top:16px; }.camera-image-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; margin:14px 0; }.camera-primary { background:#32694a; }.camera-bed-dialog ul { padding-left:20px; margin:12px 0; font-size:13px; overflow-wrap:anywhere; }.blocked-bed-request>button { margin-top:12px; margin-right:8px; }.camera-override { margin-top:18px; padding:14px; border:1px solid #a28555; border-radius:8px; }.camera-checkbox { display:flex; align-items:flex-start; gap:9px; font-size:13px; line-height:1.5; margin:14px 0; }.camera-checkbox input { margin-top:4px; flex-shrink:0; accent-color:#8acaa2; }.camera-reason { display:grid; grid-template-columns:minmax(0,1fr); gap:6px; font-size:13px; width:100%; min-width:0; max-width:100%; box-sizing:border-box; }.camera-reason textarea,.camera-mode select { width:100%; min-width:0; max-width:100%; box-sizing:border-box; color:inherit; background:#151e18; border:1px solid #6d8373; border-radius:6px; padding:9px; }.camera-override-button { margin-top:12px; background:#7a5534; }.camera-pending button { display:block; margin-top:10px; text-align:left; overflow-wrap:anywhere; }.camera-settings { margin-top:20px; border-top:1px solid #46574b; padding-top:15px; }.camera-settings summary { cursor:pointer; font-size:14px; }.camera-mode { display:grid; grid-template-columns:minmax(0,1fr); gap:6px; width:100%; min-width:0; max-width:min(300px,100%); box-sizing:border-box; margin:12px 0; font-size:13px; }.camera-mode select { appearance:auto; }.camera-bed-dialog footer { margin-top:22px; justify-content:flex-end; }@media(max-width:600px){.camera-bed-dialog{padding:16px}.camera-image-grid{grid-template-columns:1fr}.camera-latest,.blocked-bed-request,.camera-pending{padding:12px}}
</style>
