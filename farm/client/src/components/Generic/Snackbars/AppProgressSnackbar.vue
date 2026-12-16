<template>
  <v-snackbar
    v-model="snackbarOpened"
    :timeout="-1"
    location="bottom right"
    class="progress-snackbar"
    color="primary"
    variant="elevated"
    rounded="lg"
    multi-line
    width="450"
    max-width="90vw"
  >
    <div class="d-flex align-start ga-3">
      <v-icon
        color="white"
        size="24"
      >
        upload
      </v-icon>

      <div class="flex-grow-1 min-width-0">
        <div class="text-body-1 font-weight-medium text-white mb-3">
          {{ snackbarTitle }}
        </div>

        <div
          v-for="progress in progressTracked"
          :key="progress.key"
          class="mb-3"
          data-testid="upload-progress-group"
          :data-progress-key="progress.key"
        >
          <div class="d-flex align-center ga-2 mb-1">
            <v-icon
              color="white"
              size="16"
            >
              {{ progress.stage === 'waiting' ? 'schedule' : progress.success === false ? 'error' : progress.completed ? 'check' : 'schedule' }}
            </v-icon>
            <span class="text-body-2 text-white">{{ progress.title }}</span>
            <v-spacer />
            <span v-if="progress.value !== null" class="text-body-2 text-white font-weight-bold">
              {{ progress.value.toFixed(1) }}%
            </span>
          </div>
          <v-progress-linear
            :key="progress.key"
            :model-value="progress.value ?? 0"
            :indeterminate="!progress.completed && (progress.value === null || now - progress.updatedAt > 30000)"
            :color="progress.stage === 'waiting' ? 'warning' : progress.success === false ? 'error' : 'success'"
            height="4"
            rounded
            bg-color="rgba(255,255,255,0.3)"
          />
          <div v-if="progress.reason" class="text-body-2 mt-1">{{ progress.reason }}</div>
          <div v-else-if="!progress.completed && now - progress.updatedAt > 30000" class="text-body-2 mt-1">
            Still waiting for progress updates. Completion has not been confirmed.
          </div>
          <div v-for="printer in progress.printers" :key="printer.key" class="mt-3 pl-3 printer-progress" data-testid="upload-progress-printer" :data-printer-id="printer.printerId" :data-progress-stage="printer.stage">
            <div class="d-flex align-center ga-2 text-body-2">
              <v-icon size="16">{{ printer.stage === 'failed' ? 'error' : printer.stage === 'complete' ? 'check' : 'schedule' }}</v-icon>
              <span>{{ printer.title }}</span>
              <v-spacer />
              <span v-if="printer.value !== null" class="font-weight-bold">{{ printer.value.toFixed(1) }}%</span>
            </div>
            <v-progress-linear class="mt-1" :model-value="printer.value ?? 0" :indeterminate="!printer.completed && printer.value === null" :color="printer.stage === 'waiting' ? 'warning' : printer.success === false ? 'error' : 'success'" height="4" rounded bg-color="rgba(255,255,255,0.3)" />
            <div v-if="printer.reason" class="text-body-2 mt-1">{{ printer.reason }}</div>
          </div>
        </div>
      </div>

      <v-btn
        icon="close"
        variant="text"
        color="white"
        size="small"
        class="ml-2"
        @click="dismiss"
      />
    </div>
  </v-snackbar>
</template>
<script lang="ts" setup>
import { ProgressMessage, useSnackbar } from '@/shared/snackbar.composable'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { progressHeadline, updateUploadProgress, type UploadProgressRecord } from '@/utils/upload-progress.utils'

const snackbar = useSnackbar()
const snackbarOpened = ref(false)
const progressTracked = ref<UploadProgressRecord[]>([])
const snackbarTitle = computed(() => progressHeadline(progressTracked.value))
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval>
let unsubscribe: (() => void) | undefined

function dismiss() {
  snackbarOpened.value = false
  progressTracked.value = progressTracked.value.filter(record => !record.completed)
}

onMounted(() => {
  timer = setInterval(() => {
    now.value = Date.now()
    progressTracked.value = progressTracked.value.filter(record => !record.dismissAt || record.dismissAt > now.value)
    if (!progressTracked.value.length) snackbarOpened.value = false
  }, 1000)
  unsubscribe = snackbar.onProgressMessage((data: ProgressMessage) => {
    updateUploadProgress(progressTracked.value, data)
    snackbarOpened.value = true
  })
})
onUnmounted(() => { clearInterval(timer); unsubscribe?.() })
</script>

<style scoped>
.progress-snackbar {
  margin: 16px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3);
}

.min-width-0 {
  min-width: 0;
}

/* Ensure text doesn't overflow */
.progress-snackbar :deep(.v-snackbar__content) {
  padding: 16px 20px;
  max-height: min(60vh, 480px);
  overflow-y: auto;
  overflow-wrap: anywhere;
}

/* Animation for better UX */
.progress-snackbar :deep(.v-snackbar__wrapper) {
  transition: all 0.3s cubic-bezier(0.25, 0.8, 0.5, 1);
}
</style>
