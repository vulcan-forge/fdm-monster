<template>
  <v-app>
    <AppInfoSnackbar />
    <AppErrorSnackbar />
    <AppProgressSnackbar />
    <FinishAlarmPlayer v-if="canLoadBedClear" />

    <NavigationBar
      v-if="
        !appLoaderStore.loading &&
        authStore.wizardState?.wizardCompleted &&
        ((authStore.hasAuthToken && !authStore.isLoginExpired) ||
        !authStore.loginRequired)
      "
    />
    <TopBar
      v-if="
        !appLoaderStore.loading &&
        authStore.wizardState?.wizardCompleted &&
        ((authStore.hasAuthToken && !authStore.isLoginExpired) ||
        !authStore.loginRequired)
      "
    />

    <AppLoader>
      <v-main>
        <PrinterAlerts v-if="!appLoaderStore.loading && (authStore.hasAuthToken || !authStore.loginRequired)" />
        <PowerAttempts v-if="!appLoaderStore.loading && (authStore.hasAuthToken || !authStore.loginRequired)" />
        <router-view />
      </v-main>
    </AppLoader>

    <AddOrUpdatePrinterDialog />
    <AddOrUpdateCameraStreamDialog />
    <AddOrUpdateFloorDialog />
    <CreateUserDialog />
    <PrinterMaintenanceDialog />
    <OctoFarmImportDialog />
    <YamlImportExportDialog />
    <ManageTagsDialog />
    <FileExplorerSideNav />
    <BatchReprintDialog />
    <PrinterControlDialog />
    <JsonViewerDialog />
    <PrintJobDetailsDialog />
    <FileThumbnailViewer />
    <PowerLimitDialog />
    <FilamentSelectionDialog />
    <CameraBedCheckDialog />
    <ManualBedConfirmationDialog />
  </v-app>
</template>

<script lang="ts" setup>
import { onMounted, onUnmounted, watch, computed } from 'vue'
import { useUploadsStore } from './store/uploads.store'
import { uploadProgressTest } from './utils/test.util'
import { useAuthStore } from './store/auth.store'
import { useOverlayStore } from './store/overlay.store'
import AppLoader from './AppLoader.vue'
import FinishAlarmPlayer from './components/Generic/FinishAlarmPlayer.vue'
import PrinterAlerts from './components/Generic/PrinterAlerts.vue'
import PowerAttempts from './components/Generic/PowerAttempts.vue'
import PowerLimitDialog from './components/Generic/PowerLimitDialog.vue'
import FilamentSelectionDialog from './components/Generic/FilamentSelectionDialog.vue'
import { usePowerStore } from './store/power.store'
import { useProfileStore } from './store/profile.store'
import { useBedClearStore } from './store/bed-clear.store'
import { useBedCheckStore } from './store/bed-check.store'
import CameraBedCheckDialog from './components/Generic/CameraBedCheckDialog.vue'
import ManualBedConfirmationDialog from './components/Generic/ManualBedConfirmationDialog.vue'
import { useManualBedConfirmationStore } from './store/manual-bed-confirmation.store'

const uploadsStore = useUploadsStore()
const authStore = useAuthStore()
const appLoaderStore = useOverlayStore()
const power = usePowerStore()
const profile = useProfileStore()
const bedClear = useBedClearStore()
const bedCheck = useBedCheckStore()
const manualBed = useManualBedConfirmationStore()
watch(() => authStore.token, () => manualBed.cancelAll(), { flush: 'sync' })
onUnmounted(() => manualBed.cancelAll())
const canLoadBedClear = computed(() => !appLoaderStore.loading && !!authStore.wizardState?.wizardCompleted && (authStore.hasAuthToken || authStore.loginRequired === false))
let bedClearPoll: ReturnType<typeof setInterval> | undefined
watch(canLoadBedClear, allowed => {
  if (bedClearPoll) clearInterval(bedClearPoll)
  bedClearPoll = undefined
  if (allowed) {
    void bedClear.refresh()
    bedClearPoll = setInterval(() => { void bedClear.refresh() }, 5000)
  } else bedClear.reset()
}, { immediate: true })
onUnmounted(() => { if (bedClearPoll) clearInterval(bedClearPoll) })
const canLoadPower = computed(() => !appLoaderStore.loading && !!authStore.wizardState?.wizardCompleted && (authStore.hasAuthToken || authStore.loginRequired === false) && (profile.roles.some(role => role === 'ADMIN' || role === 'OPERATOR') || authStore.loginRequired === false))
let powerPoll: ReturnType<typeof setInterval> | undefined
watch(canLoadPower, allowed => {
  if (powerPoll) clearInterval(powerPoll)
  powerPoll = undefined
  if (allowed) {
    void power.refresh()
    powerPoll = setInterval(() => { void power.refresh() }, 30000)
  } else power.reset()
}, { immediate: true })
onUnmounted(() => { if (powerPoll) clearInterval(powerPoll) })
let bedCheckPoll: ReturnType<typeof setInterval> | undefined
watch(canLoadPower, allowed => {
  if (bedCheckPoll) clearInterval(bedCheckPoll)
  bedCheckPoll = undefined
  if (allowed) {
    void bedCheck.refresh()
    bedCheckPoll = setInterval(() => { void bedCheck.refresh() }, 5000)
  } else bedCheck.reset()
}, { immediate: true })
onUnmounted(() => { if (bedCheckPoll) clearInterval(bedCheckPoll) })

watch(() => uploadsStore.queuedUploads.length, async () => {
  await uploadsStore.handleNextUpload()
})

onMounted(() => {
  console.debug(
    `App.vue mounted. Logged in: ${ authStore.hasAuthToken }, Expired: ${ authStore.isLoginExpired }`
  )
  uploadProgressTest(false)
})
</script>

<style>
/* Used to improve Vuetify tooltips: increased contrast and legibility */
.v-tooltip > .v-overlay__content {
  transition-duration: 75ms !important;
  background-color: #232323;
  color: white;
  border: 1px solid white;
}

/* Fix the main app height calculation as 100dvh or 100vh seem to wrong (on Edge for Desktop) */
.v-application__wrap {
  min-height: calc(100vh - 1px) !important;
}
</style>
