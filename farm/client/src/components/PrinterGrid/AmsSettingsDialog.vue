<template>
  <v-dialog :model-value="true" max-width="660" :persistent="busy" @update:model-value="close">
    <section class="ams-panel" aria-labelledby="ams-title" @click.stop>
      <header>
        <h2 id="ams-title">{{ printer.name }} · AMS settings</h2>
        <v-btn variant="text" size="small" :disabled="busy" @click="close">Close</v-btn>
      </header>
      <v-progress-linear v-if="busy" indeterminate color="primary" />
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-for="result in results" :key="result" role="status">{{ result }}</p>

      <template v-if="settings && !review.length">
        <p v-if="!settings.idle" role="alert">Read only while the printer or AMS is busy.</p>
        <fieldset :disabled="busy || !settings.idle">
          <div v-for="slot in settings.slots" :key="slot.slot" class="slot">
            <strong>Slot {{ slot.slot + 1 }}</strong>
            <template v-if="!slot.occupied">Empty</template>
            <template v-else-if="slot.locked">
              <span>{{ profileName(slot.profile) || slot.material }} · Protected</span>
              <span class="color"><i :style="{ background: filamentColor(slot.color) }" />{{ colorName(slot.color) || filamentColor(slot.color) }}</span>
            </template>
            <template v-else>
              <select v-model="draft[slot.slot].profile" :aria-label="'Slot ' + (slot.slot + 1) + ' profile'">
                <option value="" disabled>{{ slot.material || 'Select profile' }} {{ slot.profile }}</option>
                <option v-for="p in settings.profiles" :key="p.id" :value="p.id">{{ profileName(p.id) }}</option>
              </select>
              <button type="button" class="color" aria-haspopup="dialog"
                :aria-label="'Change slot ' + (slot.slot + 1) + ' color'" @click="editing = slot.slot">
                <i :style="{ backgroundColor: filamentColor(draft[slot.slot].color) }" />
                {{ colorName(draft[slot.slot].color) || filamentColor(draft[slot.slot].color) || 'Choose' }}
                <v-icon size="16">edit</v-icon>
              </button>
            </template>
          </div>
          <label class="toggle">
            <input v-model="autoRefill" type="checkbox" :disabled="settings.autoRefill === null" />
            Auto Refill
          </label>
          <p class="hint">{{ settings.autoRefill === null ? 'The printer did not report Auto Refill status.' : 'When a spool runs out, the printer automatically switches to another spool with the same profile and color.' }}</p>
          <div v-if="others.length" class="targets">
            <span>Also copy the manual slots and Auto Refill to</span>
            <label v-for="other in others" :key="other.id">
              <input v-model="extra" :value="other.id" type="checkbox" /> {{ other.name }}
            </label>
          </div>
        </fieldset>
      </template>

      <template v-if="review.length">
        <h3>Check the loaded spools</h3>
        <p>Confirm the physical material and color on each printer before saving.</p>
        <div v-for="item in review" :key="item.id" class="review">
          <strong>{{ item.name }}</strong>
          <div v-for="s in item.plan.slots" :key="s.slot">
            Slot {{ s.slot + 1 }} · {{ profileName(s.profile) }} · <i :style="{ background: '#' + s.color }" /> {{ colorName(s.color) || filamentColor(s.color) }}
          </div>
          <div v-if="item.plan.autoRefill !== undefined">Auto Refill · {{ item.plan.autoRefill ? 'On' : 'Off' }}</div>
        </div>
      </template>
      <footer>
        <v-btn v-if="review.length" variant="text" :disabled="busy" @click="review = []">Back</v-btn>
        <v-btn v-else variant="text" :disabled="busy" @click="refresh">Refresh</v-btn>
        <v-btn v-if="review.length" color="primary" :disabled="busy" @click="save">Apply to {{ review.map(r => r.name).join(', ') }}</v-btn>
        <v-btn v-else-if="settings" color="primary" :disabled="busy || !settings.idle" @click="prepare">{{ needsReview ? 'Review changes' : 'Save' }}</v-btn>
      </footer>
      <AmsColorPicker v-if="editing !== null" :printer="printer.name" :slot="editing"
        :color="draft[editing].color" @cancel="editing = null" @choose="chooseColor" />
    </section>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { AmsSettingsService, type AmsSettings, type AmsPlan } from '@/backend/ams-settings.service'
import { colorName, draftSlots, planSettings } from '@/models/ams-settings.model'
import AmsColorPicker from './AmsColorPicker.vue'
import { filamentColor } from '@/models/filament-selection.model'
import type { PrinterDto } from '@/models/printers/printer.model'
import { isConfiguredAmsPrinter } from '@/shared/ams-printer-scope'
import { usePrinterStore } from '@/store/printer.store'

const props = defineProps<{ printer: PrinterDto }>()
const emit = defineEmits<{ close: [] }>()
const printers = usePrinterStore()
const others = computed(() => printers.printers.filter(p =>
  p.enabled && p.id !== props.printer.id && isConfiguredAmsPrinter(p)))
const settings = ref<AmsSettings>()
const draft = ref<AmsPlan['slots']>([])
const autoRefill = ref<boolean | null>(null)
const extra = ref<number[]>([])
const busy = ref(false)
const error = ref('')
const review = ref<{ id: number; name: string; plan: AmsPlan }[]>([])
const results = ref<string[]>([])
const editing = ref<number | null>(null)
const needsReview = computed(() => extra.value.length > 0 || draft.value.some(s =>
  s.profile && s.profile !== settings.value?.slots[s.slot].profile))
function profileName(id: string) {
  const preset = settings.value?.profiles.find(p => p.id === id)
  return preset && (preset.label || 'Generic ' + preset.material)
}

function close() {
  if (!busy.value) emit('close')
}
function chooseColor(color: string) {
  if (editing.value === null) return
  draft.value[editing.value].color = color
  editing.value = null
  error.value = ''
  results.value = []
}
function load(value: AmsSettings) {
  settings.value = value
  draft.value = draftSlots(value)
  autoRefill.value = value.autoRefill
}
async function refresh() {
  busy.value = true
  settings.value = undefined
  error.value = ''
  results.value = []
  extra.value = []
  try {
    load(await AmsSettingsService.read(props.printer.id))
  } catch {
    error.value = 'Could not read a complete AMS report. Check the printer connection and refresh.'
  } finally {
    busy.value = false
  }
}
onMounted(refresh)

async function prepare() {
  const source = settings.value!
  busy.value = true
  error.value = ''
  results.value = []
  try {
    const original = draftSlots(source)
    const manual = draft.value.filter(s => source.slots[s.slot].occupied && !source.slots[s.slot].locked)
    const changed = manual.filter(s => s.color !== original[s.slot].color || s.profile !== original[s.slot].profile)
    const targets = [props.printer, ...others.value.filter(p => extra.value.includes(p.id))]
    if (targets.length !== extra.value.length + 1) throw new Error('Printer list changed. Refresh before saving.')
    const plans = await Promise.all(targets.map(async (p, index) => {
      const current = index ? await AmsSettingsService.read(p.id) : source
      if (current.name !== p.name) throw new Error('Printer identity changed. Refresh before saving.')
      const plan = planSettings(current, index ? manual.filter(s => s.profile) : changed, autoRefill.value)
      return { id: p.id, name: current.name, plan }
    }))
    review.value = plans.filter(r => r.plan.slots.length || r.plan.autoRefill !== undefined)
    if (!review.value.length) error.value = 'No changes to apply.'
    else if (!needsReview.value) await save()
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Could not prepare settings. Refresh and try again.'
  } finally {
    busy.value = false
  }
}
async function save() {
  busy.value = true
  const plans = review.value
  results.value = await Promise.all(plans.map(async item => {
    try {
      const updated = await AmsSettingsService.save(item.id, item.plan)
      if (item.id === props.printer.id) load(updated)
      return item.name + ' · Settings confirmed'
    } catch {
      if (item.id === props.printer.id) settings.value = undefined
      return item.name + ' · Not confirmed. Some changes may have applied. Open this printer and refresh before retrying.'
    }
  }))
  review.value = []
  extra.value = []
  busy.value = false
}
</script>

<style scoped>
.ams-panel { padding: 24px; border-radius: 14px; overflow: auto; max-height: 90dvh; background: rgb(var(--v-theme-surface)); color: rgb(var(--v-theme-on-surface)); font-size: 14px; }
header, footer, .targets, .toggle, .color { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
header { justify-content: space-between; margin-bottom: 12px; }
h2 { font-size: 20px; }
footer { justify-content: flex-end; margin-top: 20px; }
fieldset { border: 0; min-width: 0; }
p, .review { margin: 7px 0; }
.hint, small { opacity: .78; font-size: 13px; }
[role=alert] { color: rgb(var(--v-theme-error)); }
.slot { display: grid; grid-template-columns: 54px 1fr 145px; align-items: center; gap: 12px; }
.slot, .review { padding: 10px 0; border-top: 1px solid #818e884d; }
select { padding: 7px; appearance: auto; border: 1px solid #818e88; border-radius: 6px; color: inherit; background: rgb(var(--v-theme-surface)); min-width: 0; }
input { appearance: auto; cursor: pointer; vertical-align: middle; }
.color { gap: 8px; }
.color i:not(.v-icon) { width: 24px; height: 24px; margin: 0; }
button.color { cursor: pointer; padding: 7px 10px; border: 1px solid #818e8880; border-radius: 7px; }
button.color:hover { border-color: currentColor; }
button.color:disabled { cursor: default; opacity: .7; }
i:not(.v-icon) { display: inline-block; width: 17px; height: 17px; border: 1px solid #999; border-radius: 50%; vertical-align: middle; margin-right: 5px; }
.targets, .toggle { margin-top: 16px; }
.toggle { font-weight: 600; }
@media (max-width: 540px) {
  .ams-panel { padding: 16px; }
  .slot { grid-template-columns: 46px 1fr; gap: 6px; }
  .color, small { grid-column: 2; }
}
</style>
