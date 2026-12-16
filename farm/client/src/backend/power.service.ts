import { BaseService } from './base.service'
import type { PowerDriver, PowerState } from '@/models/power.model'
import { getHttpClient } from '@/shared/http-client'
import type { PreparedPrintJob, PrinterPrintOptions } from '@/models/filament-selection.model'

const base = '/api/v2/power'
export interface PowerMeterInput {
  name: string
  host: string
  driver: PowerDriver
  printerId: number
  circuitId: string
  password?: string
}
export class PowerService extends BaseService {
  static async checkPrintFilenames(jobs: PreparedPrintJob[]) {
    const result = await this.post<{valid: boolean}>(`${base}/check-print-filenames`, { jobs })
    if (result?.valid !== true) throw new Error('FDM Monster could not verify the print filename. Try again before starting the job.')
  }
  static saveSettings(enabled: boolean) { return this.put<{ enabled: boolean }>(`${base}/settings`, { enabled }) }
  static async state() {
    const http = await getHttpClient(true)
    return (await http.get<PowerState>(`${base}/state`, { timeout: 10000 })).data
  }
  static saveCircuit(input: { name: string; maxWatts: number }, id?: string) {
    return id ? this.put(`${base}/circuits/${encodeURIComponent(id)}`, input) : this.post(`${base}/circuits`, input)
  }
  static deleteCircuit(id: string) { return this.delete(`${base}/circuits/${encodeURIComponent(id)}`) }
  static saveMeter(input: PowerMeterInput, id?: string) {
    return id ? this.patch(`${base}/meters/${encodeURIComponent(id)}`, input) : this.post(`${base}/meters`, input)
  }
  static testMeter(input: Pick<PowerMeterInput, 'host' | 'driver' | 'password'>) { return this.post<{ watts?: number; on?: boolean; relayOn?: boolean; mac?: string; deviceId?: string; message?: string }>(`${base}/meters/test`, input) }
  static deleteMeter(id: string) { return this.delete(`${base}/meters/${encodeURIComponent(id)}`) }
  static switchMeter(id: string, on: boolean) { return this.post(`${base}/meters/${encodeURIComponent(id)}/switch`, { on, confirm: true }) }
  static savePrinter(id: number, startupWatts: number) { return this.put(`${base}/printers/${id}`, { startupWatts }) }
  static schedule(id: string, minutes: number) { return this.post(`${base}/attempts/${encodeURIComponent(id)}/schedule`, { minutes }) }
  static cancel(id: string) { return this.post(`${base}/attempts/${encodeURIComponent(id)}/cancel`, {}) }
  static resolve(id: string) { return this.post<{message?: string}>(`${base}/attempts/${encodeURIComponent(id)}/resolve`, {}) }
  static dismissAlert(id: string) { return this.post(`${base}/alerts/${encodeURIComponent(id)}/dismiss`, {}) }
  static upload(printerIds: number[], file: File, clientUploadId: string, onUploadProgress: (progress: { loaded: number; total?: number }) => void, printOptions: PrinterPrintOptions[] = []) {
    const form = new FormData()
    form.append('printerIds', JSON.stringify([...new Set(printerIds)]))
    form.append('startPrint', 'true')
    form.append('clientUploadId', clientUploadId)
    form.append('files[0]', file)
    form.append('printOptions', JSON.stringify(printOptions))
    // The server owns upload/start deadlines. A short browser timeout could
    // report failure while the server is still transferring a large file.
    return this.postUpload(`${base}/upload`, form, { onUploadProgress, timeout: 0 })
  }
}
