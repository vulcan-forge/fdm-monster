import { BaseService } from './base.service'

export interface SovolBed {
  id: number
  name: string
  eligible: boolean
  reason: string | null
  temperature: number | null
  target: number | null
  restEnabled: boolean
  restPaused: boolean
}

export interface BedWarmupRun {
  id: string
  status: 'running' | 'complete' | 'cancelled' | 'failed'
  message: string
  entries: {
    printerId: number
    name: string
    status: 'queued' | 'heating' | 'ready' | 'skipped' | 'failed'
    message: string
  }[]
}

export interface BedWarmupState {
  printers: SovolBed[]
  run: BedWarmupRun | null
  lane?: {printerId: number; name: string; target: 45 | 60; message: string} | null
}

const route = '/api/v2/power/bed-warmup'

export class SovolBedWarmupService extends BaseService {
  static state() { return this.get<BedWarmupState>(route) }
  static start(printerIds: number[]) { return this.post<BedWarmupState>(route, { printerIds }) }
  static stop(runId: string) {
    return this.post<BedWarmupState>(`${route}/${encodeURIComponent(runId)}/cancel`, {})
  }
  static rest(printerId: number, enabled: boolean) {
    return this.put<BedWarmupState>(`${route}/printers/${printerId}/rest`, { enabled })
  }
}
