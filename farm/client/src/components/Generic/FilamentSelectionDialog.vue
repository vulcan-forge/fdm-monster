<template>
  <v-dialog :model-value="!!prompt" max-width="800" persistent>
    <section v-if="prompt" class="filament-dialog" role="document" aria-labelledby="filament-selection-title">
      <h2 id="filament-selection-title">Choose print filament</h2>
      <p>Choose the filament source for each printer. AMS slots can contain different colors on each printer.</p>
      <section v-for="choice in prompt.choices" :key="choice.printer.printerId" class="printer-filament">
        <h3>{{ choice.printer.name }}</h3>
        <label class="source-label" :for="`filament-source-${choice.printer.printerId}`">Filament source</label>
        <select :id="`filament-source-${choice.printer.printerId}`" v-model="choice.source">
          <option value="ams">AMS</option>
          <option value="external" :disabled="choice.printer.filaments.length !== 1">External spool{{ choice.printer.filaments.length !== 1 ? ' (single filament only)' : '' }}</option>
        </select>
        <template v-if="choice.source === 'ams'">
          <p v-if="!choice.printer.ams.connected" class="filament-warning" role="alert">AMS is not connected. Check the printer before continuing.</p>
          <p v-else class="filament-caption">{{ choice.printer.ams.slots.filter(slot => slot.occupied).length }} loaded slots. The printer loads the selected filament when the job starts.</p>
          <p v-if="choice.printer.ams.autoRefill" class="filament-caption">Auto Refill is on. If a starting slot empties before dispatch, only a spool with the same known profile, color and temperature range can replace it.</p>
          <div v-for="filament in choice.printer.filaments" :key="filament.id" class="filament-row">
            <label :for="`filament-${choice.printer.printerId}-${filament.id}`"><span class="color-dot" :style="{ background: filamentColor(filament.color) || '#777' }" />Sliced filament {{ filament.id + 1 }} · {{ filament.type }} <span class="filament-color">{{ filamentColor(filament.color) }}</span></label>
            <select :id="`filament-${choice.printer.printerId}-${filament.id}`" v-model="choice.slots[filament.id]" :disabled="!choice.printer.ams.connected">
              <option :value="undefined" disabled>Choose a compatible AMS slot</option>
              <option v-for="slot in choice.printer.ams.slots" :key="slot.slot" :value="slot.slot" :disabled="!compatibleSlot(filament, slot)">{{ slot.label }} · {{ slot.occupied ? `${slot.material || 'Unknown material'} · ${filamentColor(slot.color) || 'Unknown color'}` : 'Empty' }}{{ slot.occupied && !compatibleSlot(filament, slot) ? ' (material mismatch)' : '' }}</option>
            </select>
            <span v-if="selectedSlot(choice, filament.id)" class="selected-filament"><span class="color-dot" :style="{ background: filamentColor(selectedSlot(choice, filament.id)!.color) || '#777' }" />{{ selectedSlot(choice, filament.id)!.label }}</span>
          </div>
        </template>
        <p v-else class="filament-caption">Load the external spool fully to the extruder before continuing. The printer's filament sensor will be checked before printing.</p>
      </section>
      <footer><button type="button" @click="selection.cancel()">Cancel</button><button type="button" class="filament-primary" :disabled="!canContinue" @click="selection.confirm()">Use selected filament</button></footer>
    </section>
  </v-dialog>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import { useFilamentSelectionStore } from '@/store/filament-selection.store'
import { compatibleSlot, filamentColor, validFilamentChoice } from '@/models/filament-selection.model'
import type { FilamentChoice } from '@/models/filament-selection.model'
const selection = useFilamentSelectionStore()
const prompt = computed(() => selection.prompts[0])
const canContinue = computed(() => !!prompt.value && prompt.value.choices.every(validFilamentChoice))
const selectedSlot = (choice: FilamentChoice, filamentId: number) => choice.printer.ams.slots.find(slot => slot.slot === choice.slots[filamentId])
</script>
<style scoped>
.filament-dialog{background:rgb(var(--v-theme-surface));color:rgb(var(--v-theme-on-surface));padding:24px;border:1px solid #657368;border-radius:12px;max-height:88dvh;overflow:auto}.filament-dialog h2{font-size:22px;margin-bottom:12px}.filament-dialog h3{font-size:17px;margin-bottom:14px}.filament-dialog p{font-size:14px;line-height:1.5;margin-bottom:14px}.printer-filament{border:1px solid #657368;border-radius:8px;padding:16px;margin-top:16px}.source-label{display:inline-block;margin-right:14px}.filament-dialog select{color:inherit;background:rgb(var(--v-theme-surface));border:1px solid #657368;border-radius:6px;padding:9px;appearance:auto;max-width:100%;font-size:14px}.filament-dialog option:disabled{color:#999}.filament-caption{opacity:.75;margin-top:12px}.filament-warning{color:#ffaaa0;margin-top:12px}.filament-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);align-items:center;gap:10px;margin-top:16px;font-size:14px}.filament-row label{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.filament-color{font-size:12px;opacity:.7}.color-dot{display:inline-block;width:17px;height:17px;border:1px solid #aaa;border-radius:50%;flex-shrink:0;vertical-align:middle}.selected-filament{grid-column:2;font-size:12px;display:flex;gap:8px;align-items:center}.filament-dialog footer{display:flex;justify-content:flex-end;gap:12px;margin-top:24px;flex-wrap:wrap}.filament-dialog button{border:1px solid #7c8b80;border-radius:7px;padding:10px 14px;font-size:14px;cursor:pointer}.filament-primary{background:#257a55;color:#fff}.filament-dialog button:disabled{opacity:.45;cursor:default}@media(max-width:600px){.filament-dialog{padding:16px}.filament-row{grid-template-columns:1fr}.selected-filament{grid-column:1}.printer-filament{padding:12px}}
</style>
