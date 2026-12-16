import { BaseService } from './base.service'
import { getHttpClient } from '@/shared/http-client'

export interface FinishAlarmSettings {
  enabled: boolean
  source: 'chime' | 'youtube' | 'mp3'
  youtubeId: string | null
  mp3Name: string | null
  mp3Version: string | null
}

const route = '/api/v2/finish-alarm'

export class FinishAlarmService extends BaseService {
  static async settings(sampleClock?: (now: number) => void) {
    const client = await getHttpClient()
    const started = performance.now()
    const response = await client.get<FinishAlarmSettings>(route)
    const elapsed = performance.now() - started
    const httpDate = Date.parse(response.headers.date)
    // HTTP Date is in whole seconds. Sample only fast responses from the farm.
    if (Number.isFinite(httpDate) && elapsed < 5000) sampleClock?.(httpDate + 500 + elapsed / 2)
    return response.data
  }

  static save(enabled: boolean, source: FinishAlarmSettings['source'], youtubeUrl?: string) {
    return this.put<FinishAlarmSettings>(route, { enabled, source, youtubeUrl })
  }

  static async upload(file: File) {
    const form = new FormData()
    form.append('file', file)
    const client = await getHttpClient()
    return (await client.post<FinishAlarmSettings>(route + '/mp3', form)).data
  }

  static async audio() {
    const client = await getHttpClient()
    return (await client.get<Blob>(route + '/mp3', { responseType: 'blob' })).data
  }
}
