<template>
  <div ref="element" class="flowq-printer-status" :class="panelClass" :data-printer-id="printerId" role="group" :aria-label="'Infinity Flow status for ' + printerName" :title="details" @click.stop @dragstart.stop.prevent>
    <div class="flowq-heading"><span>Infinity Flow</span><strong class="flowq-health" :class="healthClass"><span class="flowq-dot" aria-hidden="true" />{{ healthLabel }}</strong></div>
    <div class="flowq-sides"><span class="flowq-side-a" :aria-label="sideDescription('A')"><span class="flowq-spool-label">Spool A</span><span class="flowq-spool-state">{{ sideLabel(feeder?.stateA) }}</span></span><span class="flowq-side-b" :aria-label="sideDescription('B')"><span class="flowq-spool-label">Spool B</span><span class="flowq-spool-state">{{ sideLabel(feeder?.stateB) }}</span></span></div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useFlowqPrinterStore } from '@/store/flowq-printer.store'

const props = defineProps<{ printerId: number; printerName: string }>()
const store = useFlowqPrinterStore()
const element = ref<HTMLElement>()
const consumer = Symbol('feeder-tile')
let observer: IntersectionObserver | undefined
const feeder = computed(() => store.snapshot?.feeders.find(feeder => feeder.printerId === props.printerId))
const stale = computed(() => store.unavailable || !feeder.value?.receivedAt || !Number.isFinite(Date.parse(feeder.value.receivedAt)) ||
  store.now - Date.parse(feeder.value.receivedAt) > 15000 || feeder.value.health === 'stale' || feeder.value.health === 'unknown')
const current = computed(() => !stale.value && feeder.value?.online === true && feeder.value.health !== 'offline')
const healthLabel = computed(() => stale.value || !feeder.value ? 'Unavailable' : !feeder.value.online || feeder.value.health === 'offline' ? 'Offline' : feeder.value.health === 'fault' ? 'Fault' : 'Online')
const healthClass = computed(() => healthLabel.value === 'Online' ? 'flowq-online' : healthLabel.value === 'Fault' ? 'flowq-fault' : 'flowq-unavailable')
const panelClass = computed(() => current.value && feeder.value?.health === 'healthy' ? 'flowq-panel-healthy' : current.value && feeder.value?.health === 'fault' ? 'flowq-panel-error' : 'flowq-panel-unavailable')
function sideLabel(value?: string | null) { const state = value?.trim(); return state ? state.charAt(0).toUpperCase() + state.slice(1) : 'Unknown' }
function sideDescription(side: 'A' | 'B') { return `Spool ${side}: ${sideLabel(side === 'A' ? feeder.value?.stateA : feeder.value?.stateB)}${current.value ? '' : ' (last reported)'}` }
const explanation = computed(() => {
  if (healthLabel.value === 'Offline') return 'Infinity Flow cloud reports the feeder offline. FDM Monster can reach the cloud service, but the feeder is not reporting online. Spool states are last reported.'
  if (healthLabel.value === 'Fault') return 'Infinity Flow cloud reports a feeder fault that needs attention.'
  if (healthLabel.value === 'Online') return 'Infinity Flow cloud reports the feeder online and healthy.'
  if (store.error) return 'FDM Monster could not refresh the feeder status. The current feeder state cannot be confirmed; spool states are last reported.'
  if (!store.snapshot?.configured) return 'Infinity Flow status is not configured for this printer.'
  if (!store.snapshot.enabled) return 'Infinity Flow monitoring is disabled. Spool states are last reported.'
  if (feeder.value?.health === 'unknown') return 'Infinity Flow reported a state that has not been recognized. Spool states are last reported.'
  return 'A current Infinity Flow status is unavailable. Spool states are last reported.'
})
const details = computed(() => `${props.printerName} · ${explanation.value} ${sideDescription('A')}. ${sideDescription('B')}.${feeder.value?.receivedAt ? ` Cloud status last received ${new Date(feeder.value.receivedAt).toLocaleString()}.` : ''}`)
onMounted(() => {
  if (typeof IntersectionObserver !== 'undefined' && element.value) {
    observer = new IntersectionObserver(entries => { store.setVisible(consumer, entries.some(entry => entry.isIntersecting)) })
    observer.observe(element.value)
  } else store.setVisible(consumer, true)
})
onBeforeUnmount(() => { observer?.disconnect(); store.setVisible(consumer, false) })
</script>

<style scoped>
.flowq-printer-status { min-width:0; padding:4px 6px; border:1px solid #ffffff0c; border-radius:5px; background:#111b1555; font-size:9px; line-height:1.35; cursor:default; }
.flowq-panel-healthy { border-color:#4b865e; background:#203a2b; }.flowq-panel-error { border-color:#96555a; background:#3a2425; }.flowq-panel-unavailable { border-color:#6e6240; background:#302d22; }
.flowq-heading { display:flex; align-items:center; justify-content:space-between; gap:5px; color:#aebfb3; }.flowq-heading>span { min-width:0; white-space:nowrap; }.flowq-health { display:inline-flex; align-items:center; gap:4px; font-size:8px; font-weight:600; white-space:nowrap; }.flowq-dot { width:4px; height:4px; flex-shrink:0; border-radius:50%; background:currentColor; }.flowq-online { color:#8bd3a5; }.flowq-fault { color:#f1a39a; }.flowq-unavailable { color:#c0ba9f; }
.flowq-sides { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:6px; margin-top:2px; color:#c6d3ca; }.flowq-sides>span { display:flex; align-items:baseline; gap:3px; min-width:0; white-space:nowrap; }.flowq-spool-label { color:#a7b9ad; flex-shrink:0; font-size:8px; }.flowq-spool-state { min-width:0; overflow:hidden; text-overflow:ellipsis; }
</style>
