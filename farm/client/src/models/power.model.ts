export type PowerId = string
export type PowerDriver = 'shelly' | 'tasmota' | 'swidget'
export interface PowerCircuit {
  id: PowerId
  name: string
  maxWatts: number
  currentWatts?: number | null
  reservedWatts?: number
  availableWatts?: number | null
}
export interface PowerMeter {
  id: PowerId
  name: string
  host: string
  driver: PowerDriver
  printerId: number
  circuitId: PowerId
  watts?: number | null
  online?: boolean
  stale?: boolean
  on?: boolean | null
  lastSeenAt?: number | string | null
  error?: string | null
}
export interface PowerPrinter {
  printerId: number
  startupWatts: number
}
export interface PowerAssessment {
  allowed?: boolean
  message?: string
  reason?: string
  circuits?: Array<{
    circuitId?: PowerId
    name?: string
    circuitName?: string
    currentWatts?: number | null
    reservedWatts?: number
    additionalWatts?: number
    projectedWatts?: number | null
    maxWatts: number
    reason?: string
  }>
}
export interface PowerAttempt {
  id: PowerId
  status: string
  jobs: Array<{ printerId: number; fileName: string }>
  dueAt?: number | string | null
  createdAt?: number | string
  message?: string
  reason?: string | null
  assessment?: PowerAssessment
}
export interface PowerAlert {
  id: PowerId
  printerId: number
  printerName?: string
  code?: string
  message: string
  severity?: 'error' | 'warning' | 'info'
  createdAt?: number | string
}
export interface PowerState {
  enabled: boolean
  circuits: PowerCircuit[]
  meters: PowerMeter[]
  printerSettings: PowerPrinter[]
  attempts: PowerAttempt[]
  alerts: PowerAlert[]
  reservations?: Array<{ id: PowerId; attemptId: PowerId; printerId: number; circuitId: PowerId; startupWatts: number }>
}
export interface PowerBlockedResponse {
  powerBlocked: true
  attemptId: PowerId
  message: string
  assessment?: PowerAssessment
}
export const POWER_DELAYS = [10, 20, 30, 40, 50, 60] as const
export function powerWatts(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value).toLocaleString()} W` : 'Unknown'
}
export function powerDate(value?: number | string | null): string {
  if (!value) return 'Not scheduled'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unknown time'
}
export function pendingPowerAttempt(attempt: PowerAttempt): boolean {
  return ['blocked', 'scheduled', 'claimed', 'uploading', 'starting'].includes(attempt.status)
}
