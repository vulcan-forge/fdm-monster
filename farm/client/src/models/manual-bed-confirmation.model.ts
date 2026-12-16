import type { CameraStream } from '@/models/camera-streams/camera-stream'

export interface ManualBedPrinter {
  printerId: number
  name: string
  fileName?: string
  cameras: CameraStream[]
  incidentId?: string
}

export type ManualBedCameraStatus = 'loading' | 'loaded' | 'unavailable'
export interface ManualBedCamera {
  stream: CameraStream
  status: ManualBedCameraStatus
  generation: number
  loadedAt?: number
}
export interface ManualBedChoice {
  printer: ManualBedPrinter
  cameras: ManualBedCamera[]
}

export const MANUAL_BED_CONFIRMATION_TTL_MS = 2 * 60 * 1000
export const MANUAL_BED_CAMERA_TIMEOUT_MS = 12 * 1000

export class ManualBedConfirmationCancelled extends Error {
  constructor() {
    super('Print bed confirmation cancelled')
    this.name = 'ManualBedConfirmationCancelled'
  }
}
export const isManualBedConfirmationCancelled = (error: unknown): error is ManualBedConfirmationCancelled => error instanceof ManualBedConfirmationCancelled

export const manualBedNeedsPhysicalCheck = (choice: ManualBedChoice) => !choice.cameras.length || choice.cameras.some(camera => camera.status === 'unavailable')
export const manualBedCamerasLoading = (choice: ManualBedChoice) => choice.cameras.some(camera => camera.status === 'loading')

// Reconnect each feed without reusing a browser-cached image. Preserve existing
// query parameters and URL fragments, including camera authentication settings.
export function manualBedCameraURL(streamURL: string, generation: number) {
  if (!streamURL.trim()) return ''
  const hashIndex = streamURL.indexOf('#')
  const base = hashIndex < 0 ? streamURL : streamURL.slice(0, hashIndex)
  const hash = hashIndex < 0 ? '' : streamURL.slice(hashIndex)
  return `${base}${base.includes('?') ? '&' : '?'}_fdm_bed_check=${generation}${hash}`
}
