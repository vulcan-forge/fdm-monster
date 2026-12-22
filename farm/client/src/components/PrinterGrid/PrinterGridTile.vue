<template>
<div ref="tileElement" v-drop-printer-position="{ x, y, printerSet: printer }">
<v-card v-drop-upload="{ printers: [printer] }" :draggable="!!printer" :ripple="isOnline" class="tile colored-tile rounded-lg" :class="{ 'tile-large': largeTilesEnabled, 'tile-selected': selected, 'tile-unselected': unselected, 'tile-no-printer': !printer, 'tile-draggable': !!printer, 'tile-alert': hasAlerts, 'tile-with-feeder': hasFeeder }" elevation="0" @click="selectPrinterPosition()" @dragstart="onDragStart">
<template v-if="printer">
<header class="tile-header"><div class="tile-identity"><div class="printer-title">{{ printer.name }}</div><div class="printer-model"><button v-if="isBedCheckPilot" type="button" class="camera-bed-action" :aria-label="'Open camera bed check for ' + printer.name" :title="'B1 camera bed check · ' + (bedCheck.printer(printer.id)?.mode === 'enforce' ? 'Enforced' : 'Test mode')" :data-bed-check-printer="printer.id" @click.stop="bedCheck.open(printer.id)" @dragstart.stop.prevent><v-icon size="11">photo_camera</v-icon>Bed check<span v-if="bedCheck.blockedForPrinter(printer.id).length" class="camera-bed-pending" aria-label="Camera decision required" /></button><span v-else>{{ modelLabel }}</span></div></div><button v-if="hasClearablePrinterIssue" type="button" class="clear-error-button" :disabled="clearingError || !printer.enabled || (printer.printerType === BambuType && !isOnline) || (printer.printerType === MoonrakerType && isPaused) || (isPrinting && !isPaused)" :aria-label="'Clear error on ' + printer.name" :title="printer.printerType === MoonrakerType ? 'Clear a Klipper controller fault using firmware restart; unavailable during a job' : 'Clear the printer error and verify its live status'" @click.stop="clickClearErrors">{{ clearingError ? 'Checking…' : 'Clear error' }}</button>
  <button v-if="canClearSavedAlerts && !hasClearablePrinterIssue" type="button" class="clear-error-button override-clear-error-button" :disabled="clearingSavedAlerts" :aria-label="'Clear saved alerts on ' + printer.name" title="Clear saved print-request alerts; the current print keeps running" @click.stop="clickClearSavedAlerts">{{ clearingSavedAlerts ? 'Clearing...' : 'Clear saved alerts' }}</button>
  <v-menu v-if="hasAlerts" v-model="alertPopoverOpen" :open-on-hover="false" :open-on-click="false" :open-on-focus="false" :capture-focus="false" :close-on-content-click="false" location="bottom end" :width="380" :max-width="380" :offset="6">
    <template #activator="{ props: alertProps }">
      <button v-bind="alertProps" type="button" class="printer-alert-icon" :class="`printer-alert-${alertSeverity}`" :aria-label="'Show alerts for ' + printer.name" aria-haspopup="dialog" @pointerenter="previewAlerts" @pointerleave="leaveAlerts" @click.stop="togglePinnedAlerts" @keydown.esc.stop="closeAlerts" @dragstart.stop.prevent><v-icon size="17">{{ alertSeverity === 'info' ? 'info_outline' : 'warning_amber' }}</v-icon></button>
    </template>
    <section class="printer-error-popover" role="dialog" :aria-label="'Alerts for ' + printer.name" @pointerenter="previewAlerts" @pointerleave="leaveAlerts" @click.stop @keydown.esc.stop.prevent="closeAlerts">
      <header class="printer-error-popover-header"><strong>{{ printer.name }} · Printer alerts</strong><button type="button" class="close-alerts" :aria-label="'Close alerts for ' + printer.name" @click.stop="closeAlerts">×</button></header>
      <article v-for="alert in printerAlerts" :key="alert.key" class="tile-printer-alert-detail" :class="`notice-${alert.severity}`">
        <div class="tile-printer-alert-heading"><strong>{{ alert.severity === 'error' ? 'Error' : alert.severity === 'warning' ? 'Warning' : 'Notice' }}</strong><code>{{ alert.code }}</code></div>
        <p v-if="alert.source === 'power'" class="saved-alert-context">Saved print-request alert<span v-if="alert.createdAt"> · {{ savedAlertDate(alert.createdAt) }}</span></p>
        <p>{{ alert.message }}</p>
        <a v-if="alert.helpUrl" :href="alert.helpUrl" target="_blank" rel="noopener noreferrer" @click.stop>Bambu guide ↗</a>
      </article>
      <button v-if="canClearSavedAlerts && hasClearablePrinterIssue" type="button" class="clear-error-button override-clear-error-button override-in-popover" :disabled="clearingSavedAlerts" :aria-label="'Clear saved alerts on ' + printer.name" @click.stop="clickClearSavedAlerts">{{ clearingSavedAlerts ? 'Clearing...' : 'Clear saved alerts' }}</button>
    </section>
  </v-menu>
  <span v-else class="connection-dot" :class="{ connected: isOnline }" :title="isOnline ? 'Connected' : 'Disconnected'"/>
</header>
<div class="printer-overview"><div class="printer-portrait"><img v-if="modelImage" :src="modelImage" :alt="modelLabel" draggable="false" loading="lazy"/><v-icon v-else size="48" color="secondary">print</v-icon></div><div class="temperature-readings"><div v-if="toolTemp" class="temp-item"><span>Nozzle</span><strong>{{ toolTemp }}</strong></div><div v-if="bedTemp" class="temp-item"><span>Bed</span><strong>{{ bedTemp }}</strong></div></div></div>
<div class="printer-info" :title="currentPrintingFilePath || 'No active print'"><img v-if="thumbnail && currentPrintingFilePath" :src="'data:image/png;base64,' + thumbnail" alt="Print preview" class="job-thumbnail"/><span class="file-name">{{ currentPrintingFilePath || 'No active print' }}</span></div>
<div class="tile-status-line">
  <span class="tile-status" :style="{ color: printerStateColor }" :title="statusLabel">{{ statusLabel }}</span>
  <span class="progress-value">{{ isPrinting || isPaused || liveStatus?.state?.flags?.starting ? currentProgress.toFixed(1) + '%' : '—' }}</span>
  <span v-if="remainingSeconds !== undefined" class="print-time-left"
    :data-remaining-seconds="remainingSeconds"
    :title="isPaused ? 'Estimated print time remaining after resuming' : 'Estimated print time remaining'">
    {{ formatRemainingTime(remainingSeconds) }} left
  </span>
</div>
<v-progress-linear :model-value="currentProgress" class="progress-bar" height="4" color="primary" rounded/>
<PrinterFeederStatus v-if="hasFeeder" :printer-id="printer.id" :printer-name="printer.name" />
<footer class="printer-menu"><button type="button" class="tile-action" @click.stop="clickInfo()"><v-icon size="14">folder_open</v-icon> Files</button><button type="button" class="tile-action" @click.stop="clickShowCurrentJob()"><v-icon size="14">work_outline</v-icon> Jobs</button><v-menu :close-on-content-click="false" location="bottom end"><template #activator="{ props: menuProps }"><button type="button" class="tile-action more-controls" v-bind="menuProps" :aria-label="'Controls for ' + printer.name" @click.stop><v-icon size="17">more_horiz</v-icon></button></template><v-card class="printer-control-popover" @click.stop>
      <div
        v-if="printer"
        class="centered-controls"
      >
        <v-tooltip top>
          <template v-slot:activator="{ props }">
            <v-btn
              :disabled="!isOnline || !isOperational"
              :size="largeTilesEnabled ? 'small' : 'x-small'"
              color="darkgray"
              elevation="0"
              style="border-radius: 7px"
              v-bind="props"
              @click.prevent.stop="clickOpenPrinterControlDialog()"
            >
              <v-icon>open_with</v-icon>
            </v-btn>
          </template>
          <template v-slot:default>Move and home printer</template>
        </v-tooltip>

        <v-tooltip v-if="hasSerialConnection(printer.printerType)" top>
          <template v-slot:activator="{ props: tooltipProps }">
            <v-btn
              v-if="!isOperational && isOnline"
              :size="largeTilesEnabled ? 'small' : 'x-small'"
              color="darkgray"
              elevation="0"
              style="border-radius: 7px"
              v-bind="tooltipProps"
              @click.prevent.stop="clickConnectUsb()"
            >
              <v-icon>usb</v-icon>
            </v-btn>
          </template>
          <template v-slot:default>Connect USB (only for OctoPrint)</template>
        </v-tooltip>

        <v-tooltip v-if="hasPrinterControl(printer.printerType)" top>
          <template v-slot:activator="{ props: tooltipProps }">
            <v-btn
              :size="largeTilesEnabled ? 'small' : 'x-small'"
              color="darkgray"
              elevation="0"
              style="border-radius: 7px"
              v-bind="tooltipProps"
              @click.prevent.stop="clickRefreshSocket()"
            >
              <v-icon>refresh</v-icon>
            </v-btn>
          </template>
          <template v-slot:default
          >Reload printer connection and refresh all states
          </template>
        </v-tooltip>

        <v-tooltip v-if="hasPrinterControl(printer.printerType)" top>
          <template v-slot:activator="{ props: tooltipProps }">
            <v-btn
              :disabled="!isOnline || (!isPaused && !isPrinting)"
              :size="largeTilesEnabled ? 'small' : 'x-small'"
              color="darkgray"
              elevation="0"
              style="border-radius: 7px"
              v-bind="tooltipProps"
              @click.prevent.stop="
                isPaused ? clickResumePrint() : clickPausePrint()
              "
            >
              <v-icon v-if="!isPaused">pause</v-icon>
              <v-icon v-if="isPaused">play_arrow</v-icon>
            </v-btn>
          </template>
          <template v-slot:default>
            {{ isPaused ? 'Resume print' : 'Pause print' }}
          </template>
        </v-tooltip>

        <v-tooltip
          v-if="hasPrinterControl(printer.printerType) && (hasEmergencyStop(printer.printerType) || preferCancelOverQuickStop)"
          top
        >
          <template v-slot:activator="{ props: tooltipProps }">
            <v-btn
              :disabled="
                !isOnline ||
                (preferCancelOverQuickStop && !isPrinting && !isPaused)
              "
              :size="largeTilesEnabled ? 'small' : 'x-small'"
              color="darkgray"
              elevation="0"
              style="border-radius: 7px"
              v-bind="tooltipProps"
              @click.prevent.stop="
                preferCancelOverQuickStop ? clickStop() : clickQuickStop()
              "
            >
              <v-icon
              >{{ preferCancelOverQuickStop ? 'stop' : 'dangerous' }}
              </v-icon>
            </v-btn>
          </template>
          <template v-slot:default
          >{{
              preferCancelOverQuickStop
                ? 'Cancel current print gracefully'
                : 'Perform quick stop of printer'
            }}
          </template>
        </v-tooltip>

        <v-tooltip top>
          <template v-slot:activator="{ props }">
            <v-btn
              :size="largeTilesEnabled ? 'small' : 'x-small'"
              color="darkgray"
              elevation="0"
              style="border-radius: 7px"
              v-bind="props"
              @click.prevent.stop="clickOpenSettings()"
            >
              <v-icon>settings</v-icon>
            </v-btn>
          </template>
          <template v-slot:default>Open printer settings</template>
        </v-tooltip>
      </div>


      <v-btn v-if="canManageAms" block variant="text" size="small" @click.stop="amsOpen = true">AMS settings</v-btn>
</v-card></v-menu></footer>
<AmsSettingsDialog v-if="amsOpen && canManageAms" :key="printer.id" :printer="printer" @close="amsOpen = false" />
</template><div v-else class="empty-printer-cell"><PrinterCreateAction :floor-id="floorStore.selectedFloor?.id" :floor-x="x" :floor-y="y" :is-first-time="isFirstTile && noPrintersExist"/></div>
</v-card></div>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, PropType, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { PrintersService } from '@/backend'
import { usePrinterStore } from '@/store/printer.store'
import { DialogName } from '@/components/Generic/Dialogs/dialog.constants'
import { useSettingsStore } from '@/store/settings.store'
import { useFloorStore } from '@/store/floor.store'
import { interpretStates } from '@/shared/printer-state.constants'
import { usePrinterStateStore } from '@/store/printer-state.store'
import { PrinterDto } from '@/models/printers/printer.model'
import { useSnackbar } from '@/shared/snackbar.composable'
import { useDialog } from '@/shared/dialog.composable'
import { usePrinterTileThumbnailQuery } from '@/queries/printer-tile-thumbnail.query'
import { useFileExplorer } from '@/shared/file-explorer.composable'
import { dragAppId, INTENT, PrinterPlace, DRAG_EVENTS } from '@/shared/drag.constants'
import { hasEmergencyStop, hasPrinterControl, hasSerialConnection } from '@/shared/printer-capabilities.constants'
import p1sImage from '@/assets/printers/p1s.png'
import sovolImage from '@/assets/printers/sv08-max.png'
import { BambuType, MoonrakerType } from '@/shared/printer-types.constants'
import { usePowerStore } from '@/store/power.store'
import PrinterFeederStatus from './PrinterFeederStatus.vue'
import AmsSettingsDialog from './AmsSettingsDialog.vue'
import { isConfiguredAmsPrinter } from '@/shared/ams-printer-scope'
import { hasFlowqFeeder } from '@/shared/flowq-printer.constants'
import { useBedCheckStore } from '@/store/bed-check.store'
import { useAuthStore } from '@/store/auth.store'
import { useProfileStore } from '@/store/profile.store'


const props = defineProps({
  printer: {
    type: Object as PropType<PrinterDto | undefined>,
    required: false
  },
  x: { type: Number, required: true },
  y: { type: Number, required: true }
})

const printerStore = usePrinterStore()
const printerStateStore = usePrinterStateStore()
const floorStore = useFloorStore()
const settingsStore = useSettingsStore()
const controlDialog = useDialog(DialogName.PrinterControlDialog)
const addOrUpdateDialog = useDialog(DialogName.AddOrUpdatePrinterDialog)
const fileExplorer = useFileExplorer()
const snackbar = useSnackbar()
const router = useRouter()
const power = usePowerStore()
const bedCheck = useBedCheckStore()
const bedCheckAuth = useAuthStore(), bedCheckProfile = useProfileStore()
const amsOpen = ref(false)
const canManageAms = computed(() => isConfiguredAmsPrinter(props.printer) &&
  (bedCheckAuth.loginRequired === false || bedCheckProfile.roles.some(role => role === 'ADMIN' || role === 'OPERATOR')))
const isBedCheckPilot = computed(() => props.printer?.id === 3 && props.printer.printerType === BambuType &&
  (bedCheckAuth.loginRequired === false || bedCheckProfile.roles.some(role => role === 'ADMIN' || role === 'OPERATOR')))

const printerId = computed(() => props.printer?.id)
const hasFeeder = computed(() => hasFlowqFeeder(props.printer))
const savedPrinterAlerts = computed(() => printerId.value ? power.alertsForPrinter(printerId.value) : [])
const canClearSavedAlerts = computed(() => (props.printer?.printerType === MoonrakerType || props.printer?.printerType === BambuType) && savedPrinterAlerts.value.length > 0 &&
  (bedCheckAuth.loginRequired === false || bedCheckProfile.roles.some(role => role === 'ADMIN' || role === 'OPERATOR')))
const clearingSavedAlerts = computed(() => !!printerId.value && power.dismissingPrinterIds.includes(printerId.value))
const printerIdentity = () => JSON.stringify(props.printer && [props.printer.id, props.printer.name, props.printer.printerType, props.printer.printerURL, props.printer.webSocketURL])
const savedAlertsSession = () => JSON.stringify([bedCheckAuth.token, bedCheckAuth.refreshToken, bedCheckAuth.loginRequired, bedCheckProfile.userId, bedCheckProfile.roles])
function savedAlertDate(value: number | string) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Time unavailable'
}
async function clickClearSavedAlerts() {
  if (!props.printer || !canClearSavedAlerts.value || clearingSavedAlerts.value) return
  const printer = { id: props.printer.id, name: props.printer.name }
  const reviewedIds = savedPrinterAlerts.value.map(alert => alert.id)
  const identity = printerIdentity(), session = savedAlertsSession(), generation = power.generation
  const current = () => identity === printerIdentity() && session === savedAlertsSession() && generation === power.generation
  if (!window.confirm(`Clear saved alerts on ${printer.name}?\n\nClear ${reviewedIds.length} saved print-request alert${reviewedIds.length === 1 ? '' : 's'} for ${printer.name}? The current print will keep running. Live printer and Infinity Flow faults stay visible.`)) return
  if (!current() || !canClearSavedAlerts.value) return
  const result = await power.dismissPrinterAlerts(printer.id, reviewedIds)
  if (!current() || result.interrupted) return
  const count = `${result.cleared} saved alert${result.cleared === 1 ? '' : 's'} cleared.`
  if (result.failed || result.error) snackbar.error(`${printer.name}: some saved alerts remain`, `${count} ${result.error} Retry to clear the remaining saved alerts.`)
  else snackbar.openInfoMessage({ title: `${printer.name}: saved alerts cleared`, subtitle: `${count} Current print and live fault monitoring are unchanged.` })
}
const clearingError = ref(false)
async function clickClearErrors() {
  if (!props.printer || !printerId.value || clearingError.value || !hasClearablePrinterIssue.value) return
  const printer = props.printer
  const detail = printer.printerType === MoonrakerType
    ? 'A Klipper controller fault requires a firmware restart. The printer must not be printing or paused. Fix the physical cause first.'
    : 'Confirm the physical cause is fixed. This acknowledges the printer error; it does not resume or cancel a job.'
  if (!window.confirm(`Clear error on ${printer.name}?\n\n${detail}`)) return
  clearingError.value = true
  try {
    const result = await PrintersService.clearErrors(printerId.value)
    if (result.cleared) snackbar.openInfoMessage({title:`${printer.name}: error check complete`,subtitle:result.message})
    else snackbar.error(`${printer.name}: error still present`,result.message)
  } catch (error: any) {
    const data=error?.response?.data
    snackbar.error(`${printer.name}: could not clear error`,typeof data?.message==='string' ? data.message : typeof data?.error==='string' ? data.error : error?.message || 'Check the printer connection and screen.')
  } finally {clearingError.value=false}
}

const isFirstTile = computed(() => props.x === 0 && props.y === 0)
const noPrintersExist = computed(() => printerStore.printers.length === 0)

const largeTilesEnabled = computed(() => settingsStore.largeTiles)

const { data: thumbnail } = usePrinterTileThumbnailQuery(printerId)

const isOnline = computed(() =>
  printerId.value ? printerStateStore.isApiResponding(printerId.value) : false
)

const isOperational = computed(() =>
  printerId.value
    ? printerStateStore.isPrinterOperational(printerId.value)
    : false
)

const isPrinting = computed(() => {
  return printerId.value
    ? printerStateStore.isPrinterPrinting(printerId.value)
    : false
})

const isPaused = computed(() => {
  if (!printerId.value) return false

  return printerStateStore.isPrinterPaused(printerId.value)
})

const selected = computed(() => {
  if (!printerId.value) return false
  return printerStore.isSelectedPrinter(printerId.value)
})

const unselected = computed(() => {
  return printerStore.selectedPrinters?.length && !selected.value
})

const preferCancelOverQuickStop = computed(() => {
  return settingsStore.preferCancelOverQuickStop
})

const printerState = computed(() => {
  if (!printerId.value) return
  const printer = printerStore.printer(printerId.value)
  if (!printer) return

  const printerEvents = printerStateStore.printerEventsById[printerId.value]
  const socketState = printerStateStore.socketStatesById[printerId.value]
  return interpretStates(printer, socketState, printerEvents)
})

const printerStateColor = computed(() => {
  if (!isOnline.value) return '#9caaa1'
  const flags = liveStatus.value?.state?.flags
  return flags?.error ? '#f1a39a' : flags?.paused ? '#e4c17c' : flags?.printing || flags?.starting ? '#91d4ae' : '#b7c8bd'
})

const liveStatus = computed(() => printerId.value ? printerStateStore.printerEventsById[printerId.value]?.current?.payload : undefined)
const hasLivePrinterStatus = computed(() => !!props.printer?.enabled && isOnline.value &&
  printerStateStore.socketStatesById[printerId.value!]?.socket === 'authenticated' &&
  (props.printer.printerType !== BambuType || liveStatus.value?.state?.flags?.sdReady !== false))
const livePrinterAlerts = computed(() => hasLivePrinterStatus.value ? liveStatus.value?.alerts || [] : [])
const controllerAlert = computed(() => {
  if (!hasLivePrinterStatus.value || props.printer?.printerType !== MoonrakerType || !liveStatus.value?.state?.flags?.error) return
  const events = printerStateStore.printerEventsById[printerId.value!] as { notify_status_update?: { payload?: { webhooks?: { state?: string; state_message?: string } } } }
  const webhooks = events?.notify_status_update?.payload?.webhooks
  const state = webhooks?.state || /^Klipper reports: (SHUTDOWN|ERROR)$/i.exec(liveStatus.value.state.text || '')?.[1]?.toLowerCase()
  if (state !== 'shutdown' && state !== 'error') return
  return { source: 'controller', code: `KLIPPER_${state.toUpperCase()}`, severity: 'error' as const,
    message: liveStatus.value.state.error || webhooks?.state_message || `Klipper reports ${state}. Fix the cause before clearing the controller error.`, helpUrl: undefined }
})
const hasClearablePrinterIssue = computed(() => hasLivePrinterStatus.value &&
  (props.printer?.printerType === BambuType || props.printer?.printerType === MoonrakerType) &&
  (!!controllerAlert.value || livePrinterAlerts.value.some(alert => alert.source !== 'state' && (alert.severity === 'error' || alert.severity === 'warning'))))
const printerAlerts = computed(() => [...[...livePrinterAlerts.value, ...(controllerAlert.value ? [controllerAlert.value] : [])].map(alert => ({ ...alert, key: `${alert.source}:${alert.code}`, createdAt: undefined as number | string | undefined })), ...savedPrinterAlerts.value.map(alert => ({
  key: `power:${alert.id}`, source: 'power', code: alert.code || 'POWER_START_CANCELLED', message: alert.message, severity: alert.severity || 'error', helpUrl: undefined, createdAt: alert.createdAt,
}))])
const hasAlerts = computed(() => printerAlerts.value.length > 0)
const alertSeverity = computed(() => printerAlerts.value.some(alert => alert.severity === 'error') ? 'error' : printerAlerts.value.some(alert => alert.severity === 'warning') ? 'warning' : 'info')
const tileElement = ref<HTMLElement>()
const alertPopoverOpen = ref(false)
const alertsPinned = ref(false)
let alertCloseTimer: ReturnType<typeof setTimeout> | undefined
function cancelAlertClose() { clearTimeout(alertCloseTimer); alertCloseTimer = undefined }
function previewAlerts(event: PointerEvent) {
  if (event.pointerType !== 'mouse') return
  cancelAlertClose()
  alertPopoverOpen.value = true
}
function leaveAlerts(event: PointerEvent) {
  if (event.pointerType !== 'mouse' || alertsPinned.value) return
  cancelAlertClose()
  alertCloseTimer = setTimeout(() => { if (!alertsPinned.value) alertPopoverOpen.value = false }, 200)
}
function resetAlerts() { cancelAlertClose(); alertPopoverOpen.value = false; alertsPinned.value = false }
function closeAlerts() { resetAlerts(); tileElement.value?.querySelector<HTMLButtonElement>('.printer-alert-icon')?.focus() }
function togglePinnedAlerts() {
  cancelAlertClose()
  alertsPinned.value = !alertsPinned.value
  alertPopoverOpen.value = alertsPinned.value
}
watch(alertPopoverOpen, open => { if (!open) { alertsPinned.value = false; cancelAlertClose() } })
watch([hasAlerts, printerId], ([active, id], [, previousId]) => { if (!active || id !== previousId) resetAlerts() })
onBeforeUnmount(cancelAlertClose)
const currentProgress = computed(() => {
const flags = liveStatus.value?.state?.flags
return flags?.printing || flags?.paused || flags?.starting ? Math.max(0, Math.min(100, Number(liveStatus.value?.progress?.completion) || 0)) : 0
})
const remainingSeconds = computed(() => {
  const flags = liveStatus.value?.state?.flags
  if (!hasLivePrinterStatus.value || !flags || flags.error || flags.closedOrError || flags.cancelling) return
  if (!(isPrinting.value || isPaused.value || flags.starting)) return
  const seconds = liveStatus.value?.progress?.printTimeLeft
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) return seconds
})

function formatRemainingTime(seconds: number) {
  if (seconds < 60) return '<1m'
  const minutes = Math.ceil(seconds / 60)
  const hours = Math.floor(minutes / 60)
  if (!hours) return `${minutes}m`
  const remainder = minutes % 60
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`
}

const currentPrintingFilePath = computed(() => {
const flags = liveStatus.value?.state?.flags
return flags?.printing || flags?.paused || flags?.starting ? liveStatus.value?.job?.file?.name : undefined
})
const modelKey = computed(() => props.printer?.printerType === BambuType && props.printer.username?.startsWith('01P') ? 'p1s' : props.printer?.printerType === MoonrakerType && /^S\d+$/i.test(props.printer.name) ? 'sv08-max' : '')
const modelImage = computed(() => modelKey.value === 'p1s' ? p1sImage : modelKey.value === 'sv08-max' ? sovolImage : '')
const modelLabel = computed(() => modelKey.value === 'p1s' ? 'Bambu Lab P1S' : modelKey.value === 'sv08-max' ? 'Sovol SV08 Max' : props.printer?.printerType === BambuType ? 'Bambu Lab' : 'Printer')
const statusLabel = computed(() => printerState.value?.text || 'Awaiting status')
const currentTemperatures = computed(() => {
  if (!printerId.value) return null
  const printerEvents = printerStateStore.printerEventsById[printerId.value]
  if (!printerEvents?.current?.payload?.temps || printerEvents.current.payload.temps.length === 0) {
    return null
  }
  // Get the most recent temperature reading
  return printerEvents.current.payload.temps[printerEvents.current.payload.temps.length - 1]
})

const toolTemp = computed(() => {
  const temps = currentTemperatures.value
  return temps?.tool0 ? `${Math.round(temps.tool0.actual)}°/${Math.round(temps.tool0.target)}°` : null
})

const bedTemp = computed(() => {
  const temps = currentTemperatures.value
  return temps?.bed ? `${Math.round(temps.bed.actual)}°/${Math.round(temps.bed.target)}°` : null
})

const clickStop = async () => {
  if (!printerId.value) return

  await printerStore.sendStopJobCommand(printerId.value)
}

const clickPausePrint = async () => {
  if (!printerId.value) return

  await PrintersService.pausePrintJob(printerId.value)
}

const clickResumePrint = async () => {
  if (!printerId.value) return

  await PrintersService.resumePrintJob(printerId.value)
}

const clickInfo = () => {
  if (!props.printer) return
  fileExplorer.openFileExplorer(props.printer)
}

const clickRefreshSocket = async () => {
  if (!printerId.value) return
  await PrintersService.refreshSocket(printerId.value)
  snackbar.openInfoMessage({
    title: 'Refreshing connection state'
  })
}

const onDragStart = (ev: DragEvent) => {
  if (!ev.dataTransfer || !props.printer?.id) return

  // Notify that we're dragging a placed printer (for showing remove zone)
  globalThis.dispatchEvent(new CustomEvent(DRAG_EVENTS.TILE_DRAG_START))

  ev.dataTransfer.setData(
    'text',
    JSON.stringify({
      appId: dragAppId,
      intent: INTENT.PRINTER_PLACE,
      printerId: props.printer.id
    } as PrinterPlace)
  )
}

const clickOpenSettings = () => {
  const printer = props.printer
  if (!printer) return
  addOrUpdateDialog.openDialog({ id: printer.id })
}

const clickShowCurrentJob = async () => {
  if (!printerId.value) {
    snackbar.openInfoMessage({
      title: 'No Printer',
      subtitle: 'No printer to find jobs for'
    })
    return
  }

  await router.push({
    path: '/jobs',
    query: { printerId: printerId.value.toString() }
  })
}

const clickOpenPrinterControlDialog = async () => {
  if (!printerId.value || !props.printer) {
    throw new Error('PrinterId not set, cant open dialog')
  }

  await controlDialog.openDialog({ printer: props.printer })
}

const clickQuickStop = async () => {
  if (!printerId.value) return

  if (
    confirm(
      'Are you sure to abort the print in Quick Stop mode? Please reconnect after.'
    )
  ) {
    await PrintersService.postQuickStopM112Command(printerId.value)
  }
}

const clickConnectUsb = async () => {
  if (!printerId.value) return
  await PrintersService.sendPrinterConnectCommand(printerId.value)
}

const selectPrinterPosition = async () => {
  if (!props.printer || !printerId.value) {
    return
  }

  printerStore.toggleSelectedPrinter(props.printer)
}
</script>
<style scoped>
.tile.tile-with-feeder { gap:6px; }.tile-with-feeder .printer-portrait,.tile-with-feeder .printer-portrait img { height:60px; }.tile-large.tile-with-feeder .printer-portrait,.tile-large.tile-with-feeder .printer-portrait img { height:88px; }
.tile { min-height: 260px; height: 260px; border: 1px solid #343b37; background: linear-gradient(155deg, #252c28, #1c211e); }
.printer-error-popover { padding: 12px; width: 100%; min-width: 0; max-height: min(480px, calc(100dvh - 32px)); overflow-y: auto; border: 1px solid #68563c; border-radius: 10px; background: #202522; color: #e8eee9; box-shadow: 0 10px 30px #0006; }
.printer-error-popover-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; font-size: 13px; }.printer-error-popover-header strong { overflow-wrap: anywhere; }
.close-alerts { flex-shrink: 0; width: 32px; height: 32px; border-radius: 5px; font-size: 23px; color: #d4e0d7; background: #ffffff0a; cursor: pointer; }
.tile-printer-alert-detail + .tile-printer-alert-detail { margin-top: 8px; }
.tile-printer-alert-detail { padding: 8px; border: 1px solid #9c784166; border-radius: 6px; background: #eac17b0a; overflow-wrap: anywhere; }
.tile-printer-alert-detail.notice-error { border-color: #c5787066; background: #f1a39a0a; }
.tile-printer-alert-detail.notice-info { border-color: #789dc066; background: #97c1e80a; }
.tile-printer-alert-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; font-size: 12px; color: #eac17b; }
.notice-error .tile-printer-alert-heading { color: #f1a39a; }.notice-info .tile-printer-alert-heading { color: #97c1e8; }
.tile-printer-alert-heading code { min-width: 0; font-size: 11px; white-space: normal; }
.tile-printer-alert-detail p { margin: 5px 0 0; font-size: 12px; line-height: 1.5; color: #e8eee9; }
.tile-printer-alert-detail a { display: inline-block; margin-top: 5px; font-size: 12px; color: #a9d8bc; text-decoration: underline; }
.clear-error-button { flex-shrink:0; font-size:10px; white-space:nowrap; padding:5px 7px; border-radius:5px; color:#eac17b; background:#eac17b12; cursor:pointer; }.clear-error-button:disabled { opacity:.35; cursor:default; }
.override-clear-error-button { max-width:82px; white-space:normal; line-height:1.25; text-align:center; }.override-in-popover { max-width:none; margin-top:10px; }.tile-printer-alert-detail .saved-alert-context { color:#b6c4ba; font-size:10px; margin:0 0 6px; }
.camera-bed-action { display:inline-flex; align-items:center; gap:3px; max-width:100%; color:#b0d5bf; font-size:9px; line-height:12px; letter-spacing:0; text-transform:none; cursor:pointer; white-space:nowrap; }.camera-bed-pending { width:5px; height:5px; flex-shrink:0; border-radius:50%; background:#eac17b; }
.colored-tile { padding: 12px; color: #e8eee9; display: flex; flex-direction: column; gap: 9px; min-width: 0; transition: border-color .15s, background .15s; }
.tile-large { min-height: 288px; height: 288px; }.tile-selected { outline: 2px solid rgb(var(--v-theme-primary)); background: #273b32; }.tile-unselected { opacity: .65; }.tile-alert { border-color: #9c7841; }
.tile-header { display: flex; align-items: center; gap: 8px; min-width: 0; }.tile-identity { min-width: 0; flex: 1; }.printer-title { font-size: 19px; line-height: 1.2; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }.printer-model { font-size: 9px; color: #9caea2; letter-spacing: .6px; margin-top: 3px; text-transform: uppercase; }
.connection-dot { width: 6px; height: 6px; border-radius: 50%; background: #6f7872; flex-shrink: 0; }.connection-dot.connected { background: #78cba0; box-shadow: 0 0 8px #78cba033; }.printer-alert-icon { display: grid; place-items: center; width: 26px; height: 26px; color: #eac17b; background: #eac17b12; border-radius: 7px; flex-shrink: 0; }
.printer-alert-icon.printer-alert-error { color: #f1a39a; background: #f1a39a18; }.printer-alert-icon.printer-alert-warning { color: #eac17b; background: #eac17b12; }.printer-alert-icon.printer-alert-info { color: #97c1e8; background: #97c1e812; }
.printer-overview { display: grid; grid-template-columns: minmax(65px, 1fr) minmax(75px, 1fr); align-items: center; gap: 8px; min-width: 0; }.printer-portrait { height: 80px; display: grid; place-items: center; background: radial-gradient(ellipse, #53746020, transparent 70%); }.printer-portrait img { display: block; max-width: 100%; height: 80px; object-fit: contain; }.tile-large .printer-portrait,.tile-large .printer-portrait img { height: 108px; }
.temperature-readings { display: grid; gap: 8px; min-width: 0; }.temp-item { display: grid; gap: 2px; }.temp-item span { font-size: 9px; color: #97a79c; text-transform: uppercase; letter-spacing: .6px; }.temp-item strong { font-size: 12px; font-weight: 500; white-space: nowrap; font-variant-numeric: tabular-nums; }.offline-note { color: #a3ada6; font-size: 9px; line-height: 1.4; }
.printer-info { min-width: 0; display: flex; align-items: center; gap: 5px; min-height: 17px; }.file-name { font-size: 10px; line-height: 1.5; color: #aebbb2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }.job-thumbnail { width: 17px; height: 17px; object-fit: contain; flex-shrink: 0; }
.tile-status-line { display: flex; justify-content: space-between; align-items: center; gap: 8px; min-width: 0; }.tile-status { font-size: 10px; font-weight: 600; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; text-transform: uppercase; }.progress-value { font-size: 10px; color: #d4e0d7; font-variant-numeric: tabular-nums; flex-shrink: 0; }.progress-bar { flex: 0 0 4px; }
.progress-value { margin-left: auto; }
.print-time-left { flex-shrink: 0; white-space: nowrap; font-size: 10px; color: #b7c8bd; font-variant-numeric: tabular-nums; }
.printer-menu { display: flex; gap: 6px; border-top: 1px solid #ffffff0a; padding-top: 8px; margin-top: auto; }.tile-action { display: inline-flex; align-items: center; justify-content: center; gap: 5px; font-size: 10px; color: #adbbb1; padding: 4px 8px; border-radius: 5px; background: #ffffff05; cursor: pointer; }.tile-action:hover { color: white; background: #ffffff12; }.more-controls { margin-left: auto; }.printer-control-popover { padding: 10px; max-width: 300px; }.centered-controls { display: flex; flex-wrap: wrap; gap: 7px; }
.tile.tile-no-printer { background: #171c18; border: 1px dashed #303a33; }.empty-printer-cell { min-height: 234px; display: grid; place-items: center; opacity: 0; }.tile-no-printer:hover .empty-printer-cell,.tile-no-printer:focus-within .empty-printer-cell { opacity: 1; }.tile-draggable { cursor: pointer; }button:focus-visible { outline: 2px solid #8ed6af; outline-offset: 2px; }
</style>
