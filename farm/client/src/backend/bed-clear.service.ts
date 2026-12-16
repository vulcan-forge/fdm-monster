import { getHttpClient } from '@/shared/http-client'
import type { BedClearSnapshot, BedClearState } from '@/models/bed-clear.model'

const base = '/api/v2/bed-clear'

export class BedClearService {
  static async state(): Promise<BedClearSnapshot> {
    const http = await getHttpClient(true)
    return (await http.get<BedClearSnapshot>(base, { timeout: 10000 })).data
  }

  static async acknowledge(printerId: number, incidentId: string): Promise<BedClearState> {
    const http = await getHttpClient(true)
    return (await http.post<BedClearState>(`${base}/${printerId}/acknowledge`, { incidentId }, { timeout: 10000 })).data
  }
}
