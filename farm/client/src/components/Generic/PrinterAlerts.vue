<template>
  <section v-if="groups.length" class="printer-alerts" aria-label="Printer alerts">
    <header class="alerts-heading"><span>Needs attention</span><span class="alert-count">{{ groups.length }} {{ groups.length === 1 ? 'printer' : 'printers' }}</span></header>
    <div class="alerts-list">
      <details v-for="group in groups" :key="group.printerId" :data-alert-printer="group.printerId" class="printer-alert-group" :class="`alert-${group.severity}`">
        <summary><span class="alert-dot"/><strong>{{ group.printerName }}</strong><span class="alert-preview">{{ group.alerts[0].message }}</span><span v-if="group.alerts.length > 1" class="alert-count">+{{ group.alerts.length - 1 }}</span></summary>
        <div class="alert-details">
          <article v-for="alert in group.alerts" :key="alert.key" class="alert-detail">
            <p>{{ alert.message }}</p>
            <div class="alert-detail-footer"><code>{{ alert.code }}</code><a v-if="alert.helpUrl" :href="alert.helpUrl" target="_blank" rel="noopener noreferrer">Bambu guide ↗</a><button type="button" :aria-label="`Acknowledge ${group.printerName} ${alert.code}`" @click="dismissAlert(alert)">Dismiss</button></div>
          </article>
        </div>
      </details>
    </div>
    <p v-if="dismissError" role="alert" class="alert-dismiss-error">{{ dismissError }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { usePrinterStore } from '@/store/printer.store'
import { usePowerStore } from '@/store/power.store'
import { uploadErrorMessage } from '@/utils/error.utils'
const printers = usePrinterStore(), power = usePowerStore()
const dismissed = ref(new Set<string>())
const dismissError = ref('')
const rank = (severity: string) => severity === 'error' ? 0 : severity === 'warning' ? 1 : 2
// Live printer messages are shown by each card's error indicator.
const alerts = computed(() => power.snapshot.alerts.map(alert => ({
  ...alert, source: 'power', code: alert.code || 'POWER_START_CANCELLED', severity: alert.severity || 'error', helpUrl: undefined,
  persistentId: alert.id, printerName: alert.printerName || printers.printer(alert.printerId)?.name || `Printer ${alert.printerId}`,
  key: `power:${alert.id}`,
})))
async function dismissAlert(alert: typeof alerts.value[number]) {
  dismissError.value = ''
  if (!alert.persistentId) { dismissed.value.add(alert.key); return }
  try { await power.dismiss(alert.persistentId) } catch (error) { dismissError.value = uploadErrorMessage(error) }
}
const groups = computed(() => {
  const grouped = new Map<number, { printerId: number; printerName: string; severity: string; alerts: typeof alerts.value }>()
  for (const alert of alerts.value.filter(alert => !dismissed.value.has(alert.key)).sort((a, b) => rank(a.severity) - rank(b.severity))) {
    if (!grouped.has(alert.printerId)) grouped.set(alert.printerId, { printerId: alert.printerId, printerName: alert.printerName, severity: alert.severity, alerts: [] })
    grouped.get(alert.printerId)!.alerts.push(alert)
  }
  return [...grouped.values()].sort((a, b) => rank(a.severity) - rank(b.severity) || a.printerName.localeCompare(b.printerName, undefined, { numeric: true }))
})
watch(alerts, current => {
  const active = new Set(current.map(alert => alert.key))
  dismissed.value = new Set([...dismissed.value].filter(key => active.has(key)))
})
</script>

<style scoped>
.printer-alerts { margin: 12px 16px; padding: 12px 14px; background: #202522; border: 1px solid #35413a; border-radius: 12px; min-width: 0; }
.alerts-heading { display: flex; align-items: center; gap: 10px; font-size: 12px; font-weight: 700; margin-bottom: 8px; color: #e2e9e4; }
.alert-count { font-size: 10px; color: #aeb9b1; white-space: nowrap; }
.alerts-list { display: grid; gap: 6px; max-height: 300px; overflow-y: auto; }
.printer-alert-group { border-radius: 7px; background: #282c29; min-width: 0; }
summary { display: flex; align-items: center; gap: 9px; padding: 9px 10px; cursor: pointer; list-style: none; min-width: 0; }
summary::-webkit-details-marker { display: none; }
summary::after { content: '+'; color: #aeb9b1; margin-left: auto; }
details[open] summary::after { content: '−'; }
summary strong { font-size: 12px; flex: 0 0 auto; }
.alert-dot { width: 6px; height: 6px; border-radius: 50%; background: #e4b766; flex-shrink: 0; }
.alert-error .alert-dot { background: #ff827c; }
.alert-info .alert-dot { background: #84bde1; }
.alert-preview { font-size: 12px; color: #c1cac3; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.alert-details { padding: 0 12px 10px 25px; }
.alert-detail + .alert-detail { border-top: 1px solid #424742; margin-top: 10px; padding-top: 10px; }
.alert-detail p { margin: 0 0 6px; font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.alert-detail-footer { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; font-size: 10px; }
code { color: #9faea3; overflow-wrap: anywhere; }
a, button { color: #a8d8bf; text-decoration: none; }
button { cursor: pointer; margin-left: auto; }
.alert-dismiss-error { font-size:12px; color:#ffb3a0; margin-top:8px; }
@media(max-width: 600px) { .printer-alerts { margin: 8px; padding: 10px; } .alert-preview { white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; } }
</style>
