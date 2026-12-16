<template>
  <section class="bed-calibration" aria-label="B1 camera calibration">
    <h4>Empty-bed references <span>{{ references.length }} of 5</span></h4>
    <p>Capture only after physically clearing the entire bed. Keep framing and lighting consistent. Adding, deleting, or relabeling a reference clears coverage approval and returns B1 to test mode.</p>
    <div v-if="references.length" class="bed-reference-gallery">
      <article v-for="(reference, index) in references" :key="reference.id" class="bed-reference-card">
        <BedCheckImage :printer-id="printer.printerId" :reference-id="reference.id" :version="bed.referenceVersion" :alt="`Empty-bed reference ${index + 1}: ${reference.label}`" />
        <p>{{ captureTime(reference.capturedAt) }}</p>
        <label :for="`bed-reference-label-${reference.id}`">Reference label<input :id="`bed-reference-label-${reference.id}`" v-model="labels[reference.id]" maxlength="80" :aria-label="`Reference ${index + 1} label`" :disabled="!!bed.busy" /></label>
        <div class="reference-actions"><button type="button" :aria-label="`Save label for reference ${index + 1}`" :disabled="!!bed.busy || !validLabel(labels[reference.id]) || labels[reference.id]?.trim() === reference.label" @click="rename(reference.id)">Save label</button><button type="button" :aria-label="`Delete reference ${index + 1}`" :disabled="!!bed.busy" @click="remove(reference.id)">Delete reference</button></div>
      </article>
    </div>
    <BedCheckImage v-else-if="printer.calibrated" :printer-id="printer.printerId" :version="bed.referenceVersion" alt="Previously saved empty-bed reference" />
    <label class="capture-label">New reference label (optional)<input v-model="newLabel" maxlength="80" aria-label="New empty-bed reference label" :disabled="!!bed.busy || references.length >= 5" placeholder="For example, textured plate with chamber light" /></label>
    <label class="calibration-checkbox"><input v-model="confirmedEmpty" type="checkbox" aria-label="Confirm B1 entire bed is physically empty" :disabled="!!bed.busy || references.length >= 5" /> I physically checked B1 and confirm the entire print bed is empty.</label>
    <button type="button" :disabled="!!bed.busy || !confirmedEmpty || references.length >= 5 || (!!newLabel && !validLabel(newLabel))" @click="capture">{{ bed.busy === 'calibrate' ? 'Saving reference...' : 'Save empty-bed reference' }}</button>
    <p v-if="references.length >= 5" class="calibration-note">Five references are saved. Delete one before capturing another; none will be replaced automatically.</p>

    <BedCheckRegionEditor v-if="printer.calibrated" :printer-id="printer.printerId" :bed-polygon="printer.bedPolygon" :configuration="printer.configuration" :reference-id="references[0]?.id" :reference-version="bed.referenceVersion" :disabled="!!bed.busy" @save="saveRegion" />
    <p v-else class="calibration-note">Save an empty-bed reference before editing the detection region.</p>

    <section class="bed-coverage-approval" aria-label="Full-bed coverage approval">
      <h4>Full-bed coverage validation</h4>
      <p>First verify every corner and edge of the printable surface is visible inside the saved region. In test mode, check removable objects at the center, corners, and edges. A region drawn around a cropped view cannot validate the missing surface.</p>
      <p v-if="printer.coverageValidated" class="calibration-approved" role="status">Coverage approved for the current calibration.</p>
      <label class="calibration-checkbox"><input v-model="confirmedVisible" type="checkbox" aria-label="Confirm the entire B1 print surface is visible" :disabled="!!bed.busy || !canReviewCoverage" /> I verified the entire B1 print surface is visible inside the saved detection region, with no cropped or hidden areas.</label>
      <label class="calibration-checkbox"><input v-model="confirmedTests" type="checkbox" aria-label="Confirm B1 center corner and edge object tests passed" :disabled="!!bed.busy || !canReviewCoverage" /> I completed object tests at the center, all corners, and edges with no false empty results.</label>
      <button type="button" :disabled="!!bed.busy || !canReviewCoverage || !confirmedVisible || !confirmedTests" @click="approve">{{ bed.busy === 'coverage' ? 'Saving coverage approval...' : 'Approve full-bed coverage' }}</button>
      <p class="calibration-note">Approval applies only to this configuration and keeps the pilot in test mode. Changes to the references or region require validation again.</p>
    </section>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useBedCheckStore } from '@/store/bed-check.store'
import { useAuthStore } from '@/store/auth.store'
import { useProfileStore } from '@/store/profile.store'
import { validBedPolygon } from '@/models/bed-check.model'
import type { BedCheckPrinter, BedPolygon } from '@/models/bed-check.model'
import BedCheckImage from './BedCheckImage.vue'
import BedCheckRegionEditor from './BedCheckRegionEditor.vue'

const props = defineProps<{ printer: BedCheckPrinter }>()
const bed = useBedCheckStore(), auth = useAuthStore(), profile = useProfileStore()
const isAdmin = computed(() => auth.loginRequired === false || profile.roles.includes('ADMIN'))
const references = computed(() => props.printer.references || [])
const labels = ref<Record<string, string>>({}), newLabel = ref('')
const confirmedEmpty = ref(false), confirmedVisible = ref(false), confirmedTests = ref(false), approvalConfiguration = ref('')
const validLabel = (label?: string) => !!label?.trim() && label.trim().length <= 80
const canReviewCoverage = computed(() => isAdmin.value && !!props.printer.configuration && !!references.value.length && validBedPolygon(props.printer.bedPolygon))
const captureTime = (value: string | number) => Number.isNaN(new Date(value).getTime()) ? 'Capture time unavailable' : `Captured ${new Date(value).toLocaleString()}`
watch(() => JSON.stringify(references.value.map(reference => [reference.id, reference.label])), () => { labels.value = Object.fromEntries(references.value.map(reference => [reference.id, reference.label])) }, { immediate: true })
watch(() => [props.printer.printerId, props.printer.configuration], () => {
  confirmedEmpty.value = false; confirmedVisible.value = false; confirmedTests.value = false
  approvalConfiguration.value = props.printer.configuration || ''
}, { immediate: true })
async function capture() {
  if (!isAdmin.value || !confirmedEmpty.value || references.value.length >= 5) return
  if (await bed.calibrate(props.printer.printerId, confirmedEmpty.value, newLabel.value.trim() || undefined)) { confirmedEmpty.value = false; newLabel.value = '' }
}
function rename(referenceId: string) { if (isAdmin.value && validLabel(labels.value[referenceId])) void bed.renameReference(props.printer.printerId, referenceId, labels.value[referenceId]) }
function remove(referenceId: string) { if (isAdmin.value) void bed.deleteReference(props.printer.printerId, referenceId) }
function saveRegion(polygon: BedPolygon) { if (isAdmin.value) void bed.saveRegion(props.printer.printerId, polygon) }
async function approve() {
  if (!isAdmin.value || !canReviewCoverage.value || !confirmedVisible.value || !confirmedTests.value) return
  if (await bed.approveCoverage(props.printer.printerId, confirmedVisible.value, confirmedTests.value, approvalConfiguration.value)) { confirmedVisible.value = false; confirmedTests.value = false }
}
</script>
<style scoped>
.bed-calibration { margin-top:20px; min-width:0; }.bed-calibration h4 { font-size:15px; margin-bottom:10px; }.bed-calibration h4 span { font-size:11px; color:#b8cbbd; margin-left:8px; }.bed-calibration p { font-size:12px; line-height:1.55; margin:10px 0; }.bed-reference-gallery { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; margin:14px 0; }.bed-reference-card { min-width:0; padding:10px; border:1px solid #4e6657; border-radius:8px; }.bed-reference-card label,.capture-label { display:grid; grid-template-columns:minmax(0,1fr); gap:5px; font-size:12px; width:100%; min-width:0; max-width:100%; box-sizing:border-box; }.bed-calibration input:not([type=checkbox]) { width:100%; min-width:0; max-width:100%; box-sizing:border-box; padding:8px; background:#152019; color:inherit; border:1px solid #6e8475; border-radius:5px; }.capture-label { margin-top:15px; }.reference-actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }.bed-calibration button { padding:9px 11px; border:1px solid #728b7b; border-radius:6px; color:inherit; cursor:pointer; font-size:12px; }.bed-calibration button:disabled { opacity:.5; cursor:default; }.calibration-checkbox { display:flex; align-items:flex-start; gap:9px; font-size:12px; line-height:1.6; margin:14px 0; }.calibration-checkbox input { flex-shrink:0; margin-top:4px; accent-color:#96d7ac; }.calibration-note { color:#b3c4b8; }.bed-coverage-approval { margin-top:20px; padding-top:16px; border-top:1px solid #4e6555; }.calibration-approved { color:#a6e0b8; }.bed-calibration button:focus-visible,.bed-calibration input:focus-visible { outline:2px solid #b2e5c3; outline-offset:2px; }@media(max-width:600px){.bed-reference-gallery{grid-template-columns:1fr}}
</style>
