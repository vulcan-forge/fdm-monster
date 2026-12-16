<template>
  <v-dialog v-model="open" max-width="480" aria-labelledby="sovol-warmup-title" scrollable>
    <template #activator="{ props: activatorProps }">
      <v-btn v-bind="activatorProps" variant="tonal" size="small" color="primary" prepend-icon="thermostat">
        Warm Sovol beds
      </v-btn>
    </template>
    <v-card>
      <v-card-title id="sovol-warmup-title">Warm Sovol beds to 60°C</v-card-title>
      <v-card-text class="warmup-body">
        <p v-if="!running">The server warms one selected bed at a time. Idle beds return to 45°C 30 minutes after the group finishes.</p>
        <p v-if="readError" role="alert" class="warmup-error">{{ readError }}
          <button type="button" class="retry" @click="refresh" :disabled="submitting">Retry</button>
        </p>
        <p v-if="actionError" role="alert" class="warmup-error">{{ actionError }}</p>
        <p v-if="!state && !readError" role="status">Checking beds…</p>
        <template v-if="state">
          <p v-if="!running && state.lane" role="status">{{ state.lane.message }}</p>
          <div v-if="state.run" class="run-status">
            <strong role="status">{{ runLabels[state.run.status] }}</strong>
            <p v-if="state.run.message">{{ state.run.message }}</p>
            <ol v-if="running" class="bed-list">
              <li v-for="entry in state.run.entries" :key="entry.printerId" class="bed-row">
                <span class="bed-details"><strong>{{ entry.name }} · {{ entryLabels[entry.status] }}</strong>
                  <small v-if="entry.message">{{ entry.message }}</small>
                </span>
                <span class="reading">{{ reading(bedsById.get(entry.printerId)) }}</span>
              </li>
            </ol>
            <ul v-else-if="unfinishedEntries.length" class="bed-list">
              <li v-for="entry in unfinishedEntries" :key="entry.printerId" class="bed-row">
                <span class="bed-details"><strong>{{ entry.name }} · {{ entryLabels[entry.status] }}</strong>
                  <small v-if="entry.message">{{ entry.message }}</small>
                </span>
              </li>
            </ul>
            <p v-if="running" class="stop-note">Stopping clears the queue and returns idle beds heated by this run to their resting target.</p>
          </div>
          <fieldset v-if="!running" :disabled="submitting || !!readError">
            <legend class="sr-only">Beds to warm</legend>
            <label class="bed-row select-all">
              <input type="checkbox" :checked="allSelected" :indeterminate="selected.length > 0 && !allSelected"
                :disabled="!available.length" @change="selectAll" />
              <strong>Select all available</strong>
            </label>
            <div class="bed-list">
              <label v-for="bed in floorBeds" :key="bed.id" class="bed-row" :class="{ unavailable: !bed.eligible }">
                <input type="checkbox" v-model="selected" :value="bed.id" :disabled="!bed.eligible" :aria-label="bed.name" />
                <span class="bed-details"><strong>{{ bed.name }}</strong>
                  <small v-if="!bed.eligible">{{ bed.reason || 'Unavailable' }}</small>
                </span>
                <span class="reading">{{ reading(bed) }}</span>
              </label>
            </div>
            <p v-if="!floorBeds.length">No managed Sovol beds on this floor.</p>
          </fieldset>
          <details v-if="floorBeds.length" class="rest-settings">
            <summary>Automatic 45°C rest</summary>
            <p>Checked beds can warm up when idle. Recheck a bed here after a manual cooldown. Unchecking stops FDM Monster from heating it.</p>
            <label v-for="bed in floorBeds" :key="bed.id" class="bed-row">
              <input type="checkbox" :checked="bed.restEnabled && !bed.restPaused"
                :disabled="submitting || !!readError" :aria-label="'Automatic 45°C rest for ' + bed.name"
                @change="setRest(bed, $event)" />
              <span class="bed-details"><strong>{{ bed.name }}</strong>
                <small v-if="bed.restEnabled && bed.restPaused">Manual cooldown</small>
              </span>
            </label>
          </details>
        </template>
      </v-card-text>
      <v-card-actions class="warmup-actions">
        <v-btn variant="text" @click="open = false">Close</v-btn>
        <v-spacer/>
        <v-btn v-if="running" color="warning" variant="tonal" :disabled="submitting" @click="stop">Stop warmup</v-btn>
        <v-btn v-else color="primary" variant="flat" :disabled="!selected.length || !!readError || submitting" @click="start">
          {{ selected.length ? `Warm ${selected.length} ${selected.length === 1 ? 'bed' : 'beds'}` : 'Warm beds' }}
        </v-btn>
      </v-card-actions>
    </v-card>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { isAxiosError } from 'axios'
import { SovolBedWarmupService, type BedWarmupState, type SovolBed } from '@/backend/sovol-bed-warmup.service'

const props = defineProps<{ printerIds: number[] }>()
const open = ref(false)
const state = ref<BedWarmupState>()
const selected = ref<number[]>([])
const readError = ref('')
const actionError = ref('')
const submitting = ref(false)
const running = computed(() => state.value?.run?.status === 'running')
const unfinishedEntries = computed(() => state.value?.run?.entries.filter(e => e.status === 'failed' || e.status === 'skipped') ?? [])
const floorBeds = computed(() => (state.value?.printers ?? []).filter(b => props.printerIds.includes(b.id))
  .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })))
const available = computed(() => floorBeds.value.filter(b => b.eligible).map(b => b.id))
const allSelected = computed(() => available.value.length > 0 && available.value.every(id => selected.value.includes(id)))
const bedsById = computed(() => new Map(state.value?.printers.map(b => [b.id, b])))
const runLabels = { running: 'Warmup in progress', complete: 'Last warmup complete', failed: 'Last warmup failed', cancelled: 'Last warmup stopped' }
const entryLabels = { queued: 'Queued', heating: 'Heating', ready: 'Ready', skipped: 'Skipped', failed: 'Failed' }
let revision = 0
let timer: ReturnType<typeof setTimeout>

function reading(bed?: SovolBed) {
  if (!bed || bed.temperature == null) return ''
  return bed.target == null ? `${Math.round(bed.temperature)}°C` : `${Math.round(bed.temperature)}° / ${Math.round(bed.target)}°C`
}

function selectAll() {
  selected.value = allSelected.value ? [] : [...available.value]
}

function apply(result: BedWarmupState) {
  state.value = result
  selected.value = running.value ? [] : selected.value.filter(id => available.value.includes(id))
  readError.value = ''
}

function message(error: unknown, fallback: string) {
  const body = isAxiosError(error) ? error.response?.data : undefined
  return (typeof body?.message === 'string' && body.message) || (typeof body?.error === 'string' && body.error) || fallback
}

function schedule() {
  clearTimeout(timer)
  if (open.value) timer = setTimeout(refresh, 10000)
}

async function refresh() {
  if (!open.value || submitting.value) return
  clearTimeout(timer)
  const request = ++revision
  try {
    const result = await SovolBedWarmupService.state()
    if (request === revision) apply(result)
  } catch (error) {
    if (request === revision) readError.value = message(error, 'Could not refresh bed status.')
  } finally {
    if (request === revision) schedule()
  }
}

async function command(action: () => Promise<BedWarmupState>) {
  if (submitting.value) return
  clearTimeout(timer)
  ++revision
  submitting.value = true
  actionError.value = ''
  try {
    apply(await action())
  } catch (error) {
    actionError.value = message(error, 'The server could not confirm the request. Check the warmup status before retrying.')
    readError.value = 'Checking current bed status…'
  } finally {
    submitting.value = false
    if (open.value) await refresh()
  }
}

function start() {
  const ids = selected.value.filter(id => available.value.includes(id))
  if (running.value || readError.value || !ids.length) return
  void command(() => SovolBedWarmupService.start(ids))
}

function stop() {
  const run = state.value?.run
  if (run?.status === 'running') void command(() => SovolBedWarmupService.stop(run.id))
}

function setRest(bed: SovolBed, event: Event) {
  const control = event.target as HTMLInputElement
  const enabled = control.checked
  control.checked = bed.restEnabled && !bed.restPaused
  void command(() => SovolBedWarmupService.rest(bed.id, enabled))
}

watch(open, visible => {
  ++revision
  clearTimeout(timer)
  if (visible) {
    selected.value = []
    state.value = undefined
    readError.value = ''
    actionError.value = ''
    void refresh()
  }
})
onBeforeUnmount(() => { open.value = false; ++revision; clearTimeout(timer) })
</script>

<style scoped>
.warmup-body { overflow-y: auto; }
.warmup-body p { margin: 0 0 10px; }
.warmup-body fieldset { border: 0; padding: 0; min-width: 0; }
.bed-list { list-style: none; margin: 0; padding: 0; }
.bed-row { display: flex; align-items: center; gap: 10px; min-height: 40px; padding: 5px 0; border-bottom: 1px solid rgba(var(--v-theme-on-surface), .12); }
.bed-row input { accent-color: rgb(var(--v-theme-primary)); width: 16px; height: 16px; flex-shrink: 0; }
.rest-settings { margin-top: 16px; }
.rest-settings summary { cursor: pointer; font-weight: 600; }
.rest-settings p { margin: 8px 0; }
.bed-details { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.reading { margin-left: auto; font-size: .85rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
.unavailable, .stop-note { color: rgba(var(--v-theme-on-surface), .68); }
.warmup-body .stop-note { margin-top: 10px; }
.warmup-error { color: rgb(var(--v-theme-error)); }
.retry { text-decoration: underline; margin-left: 4px; }
.run-status { margin-bottom: 12px; }
.warmup-actions { padding: 10px 16px; }
.sr-only { clip-path: inset(50%); position: absolute; width: 1px; height: 1px; overflow: hidden; }
</style>
