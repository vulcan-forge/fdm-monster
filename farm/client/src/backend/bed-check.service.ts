import { getHttpClient } from '@/shared/http-client'
import type { BedCheckMode, BedCheckPrinter, BedCheckSnapshot, BedCheckBlockedResponse, BedPolygon } from '@/models/bed-check.model'
import type { PowerStartResponse } from '@/utils/power-result.utils'

const base = '/api/v2/bed-check'
export type BedCheckPrintResponse = PowerStartResponse | BedCheckBlockedResponse

export class BedCheckService {
  static async state(): Promise<BedCheckSnapshot> {
    const http = await getHttpClient(true)
    return (await http.get<BedCheckSnapshot>(base, { timeout: 10000 })).data
  }
  static async inspect(printerId: number): Promise<BedCheckPrinter> {
    const http = await getHttpClient(true)
    return (await http.post<BedCheckPrinter>(`${base}/${printerId}/inspect`, {}, { timeout: 90000 })).data
  }
  static async calibrate(printerId: number, label?: string): Promise<BedCheckPrinter> {
    const http = await getHttpClient(true)
    return (await http.post<BedCheckPrinter>(`${base}/${printerId}/calibrate`, { confirmEmpty: true, ...(label ? { label } : {}) }, { timeout: 90000 })).data
  }
  static async renameReference(printerId: number, referenceId: string, label: string): Promise<BedCheckPrinter> {
    const http = await getHttpClient(true)
    return (await http.put<BedCheckPrinter>(`${base}/${printerId}/references/${encodeURIComponent(referenceId)}`, { label }, { timeout: 15000 })).data
  }
  static async deleteReference(printerId: number, referenceId: string): Promise<BedCheckPrinter> {
    const http = await getHttpClient(true)
    return (await http.delete<BedCheckPrinter>(`${base}/${printerId}/references/${encodeURIComponent(referenceId)}`, { timeout: 15000 })).data
  }
  static async saveRegion(printerId: number, bedPolygon: BedPolygon): Promise<BedCheckPrinter> {
    const http = await getHttpClient(true)
    return (await http.put<BedCheckPrinter>(`${base}/${printerId}/region`, { bedPolygon }, { timeout: 15000 })).data
  }
  static async approveCoverage(printerId: number, configuration: string): Promise<BedCheckPrinter> {
    const http = await getHttpClient(true)
    return (await http.post<BedCheckPrinter>(`${base}/${printerId}/coverage`, { confirmFullBedVisible: true, confirmPositionTests: true, configuration }, { timeout: 15000 })).data
  }
  static async saveSettings(printerId: number, mode: BedCheckMode): Promise<BedCheckPrinter> {
    const http = await getHttpClient(true)
    return (await http.put<BedCheckPrinter>(`${base}/${printerId}/settings`, { mode }, { timeout: 15000 })).data
  }
  static async retry(attemptId: string): Promise<BedCheckPrintResponse> {
    const http = await getHttpClient(true)
    // The server retains the exact file/printer request. Never reconstruct a job.
    return (await http.post<BedCheckPrintResponse>(`${base}/attempts/${encodeURIComponent(attemptId)}/retry`, {}, { timeout: 0 })).data
  }
  static async override(attemptId: string, inspectionId: string, reason: string): Promise<BedCheckPrintResponse> {
    const http = await getHttpClient(true)
    return (await http.post<BedCheckPrintResponse>(`${base}/attempts/${encodeURIComponent(attemptId)}/override`, { inspectionId, confirm: true, reason }, { timeout: 0 })).data
  }
  static async image(printerId: number, inspectionId?: string, options?: { referenceId?: string; difference?: boolean }): Promise<Blob> {
    const http = await getHttpClient(true)
    const path = inspectionId ? `${base}/${printerId}/inspections/${encodeURIComponent(inspectionId)}/${options?.difference ? 'difference' : 'frame'}` : `${base}/${printerId}/reference`
    return (await http.get<Blob>(path, { responseType: 'blob', timeout: 15000, ...(options?.referenceId && !inspectionId ? { params: { referenceId: options.referenceId } } : {}) })).data
  }
}
