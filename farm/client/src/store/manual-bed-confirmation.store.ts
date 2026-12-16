import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref } from 'vue'
import {
  MANUAL_BED_CAMERA_TIMEOUT_MS,
  MANUAL_BED_CONFIRMATION_TTL_MS,
  ManualBedConfirmationCancelled,
  manualBedCamerasLoading
} from '@/models/manual-bed-confirmation.model'
import type { ManualBedChoice, ManualBedPrinter } from '@/models/manual-bed-confirmation.model'

interface ManualBedPrompt {
  id: number
  generation: number
  expiresAt: number
  expired: boolean
  choices: ManualBedChoice[]
  resolve: () => void
  reject: (error: Error) => void
}

export const useManualBedConfirmationStore = defineStore('manualBedConfirmation', () => {
  const prompts = ref<ManualBedPrompt[]>([])
  const sessionGeneration = ref(0)
  let nextGeneration = Date.now()
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let cameraTimer: ReturnType<typeof setTimeout> | undefined
  const prompt = computed(() => prompts.value[0])
  const canConfirm = computed(() => !!prompt.value && !prompt.value.expired && prompt.value.choices.length > 0 && prompt.value.choices.every(choice => !manualBedCamerasLoading(choice)))

  function clearTimers() {
    clearTimeout(expiryTimer)
    clearTimeout(cameraTimer)
    expiryTimer = undefined
    cameraTimer = undefined
  }

  function expire() {
    const active = prompt.value
    if (!active || Date.now() < active.expiresAt) return
    clearTimers()
    active.expired = true
  }

  function refresh() {
    clearTimers()
    const active = prompt.value
    if (!active) return
    const generation = ++nextGeneration
    active.generation = generation
    active.expiresAt = Date.now() + MANUAL_BED_CONFIRMATION_TTL_MS
    active.expired = false
    for (const choice of active.choices) {
      choice.cameras = choice.printer.cameras.map(stream => ({ stream: { ...stream }, generation, status: stream.streamURL.trim() ? 'loading' : 'unavailable' }))
    }
    expiryTimer = setTimeout(expire, MANUAL_BED_CONFIRMATION_TTL_MS)
    cameraTimer = setTimeout(() => {
      if (prompt.value?.generation !== generation) return
      for (const choice of prompt.value.choices) {
        for (const camera of choice.cameras) {
          if (camera.status === 'loading') {
            camera.status = 'unavailable'
          }
        }
      }
    }, MANUAL_BED_CAMERA_TIMEOUT_MS)
  }

  function request(printers: ManualBedPrinter[]): Promise<void> {
    if (!printers.length) return Promise.resolve()
    const choices = printers.map(printer => ({
      printer: { ...printer, cameras: printer.cameras.filter(camera => camera.printerId === printer.printerId).map(camera => ({ ...camera })) },
      cameras: []
    }))
    return new Promise((resolve, reject) => {
      prompts.value.push({ id: ++nextGeneration, generation: 0, expiresAt: 0, expired: false, choices, resolve, reject })
      if (prompts.value.length === 1) refresh()
    })
  }

  function cameraLoaded(printerId: number, index: number, generation: number) {
    const active = prompt.value
    if (!active || active.expired || active.generation !== generation) return
    const camera = active.choices.find(choice => choice.printer.printerId === printerId)?.cameras[index]
    if (!camera || camera.generation !== generation || camera.status !== 'loading') return
    camera.status = 'loaded'
    camera.loadedAt = Date.now()
  }

  function cameraFailed(printerId: number, index: number, generation: number) {
    const active = prompt.value
    if (!active || active.generation !== generation) return
    const choice = active.choices.find(choice => choice.printer.printerId === printerId)
    const camera = choice?.cameras[index]
    if (!choice || !camera || camera.generation !== generation) return
    camera.status = 'unavailable'
  }

  function confirm() {
    expire()
    if (!canConfirm.value) return
    clearTimers()
    const confirmed = prompts.value.shift()
    confirmed?.resolve()
    if (prompts.value.length) refresh()
  }

  function cancel() {
    clearTimers()
    prompts.value.shift()?.reject(new ManualBedConfirmationCancelled())
    if (prompts.value.length) refresh()
  }

  function cancelAll() {
    sessionGeneration.value++
    clearTimers()
    for (const pending of prompts.value.splice(0)) pending.reject(new ManualBedConfirmationCancelled())
  }

  onScopeDispose(cancelAll)
  return { prompts, prompt, canConfirm, sessionGeneration, request, cameraLoaded, cameraFailed, refresh, confirm, cancel, cancelAll }
})
