import { BaseService } from './base.service'
import type { AmsSlot } from '@/models/filament-selection.model'

export interface AmsSettings {
  name: string
  idle: boolean
  revision: string
  autoRefill: boolean | null
  profiles: { id: string; material: string; label?: string }[]
  slots: (AmsSlot & { locked: boolean; profile: string })[]
}
export interface AmsPlan {
  revision: string
  slots: { slot: number; profile: string; color: string }[]
  autoRefill?: boolean
}

export class AmsSettingsService extends BaseService {
  static read(id: number) {
    return this.get<AmsSettings>(`/api/v2/ams-settings/${id}`)
  }
  static save(id: number, plan: AmsPlan) {
    return this.put<AmsSettings>(`/api/v2/ams-settings/${id}`, plan)
  }
}
