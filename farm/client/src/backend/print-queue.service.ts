import { BaseService } from '@/backend/base.service'
import { ServerApi } from '@/backend/server.api'
import { usePowerStore } from '@/store/power.store'
import { powerRequestKey } from '@/utils/power-result.utils'
import { FilamentSelectionService } from '@/backend/filament-selection.service'
import type { BambuPrintOptions } from '@/models/filament-selection.model'
import { ManualBedConfirmationService } from './manual-bed-confirmation.service'

export interface QueuedJob {
  id: number
  fileName: string
  queuePosition: number
  status: string
  estimatedTimeSeconds?: number
  filamentGrams?: number
  createdAt: Date
}

export interface GlobalQueueResponse {
  items: Array<{
    jobId: number
    fileName: string
    printerId: number
    printerName?: string
    queuePosition: number
    status: string
    createdAt: Date
    estimatedTimeSeconds?: number
    filamentGrams?: number
  }>
  page: number
  pageSize: number
  totalCount: number
  totalPages: number
}

export interface PrinterQueueResponse {
  printerId: number
  queue: QueuedJob[]
  count: number
}

export class PrintQueueService extends BaseService {
  static async getGlobalQueue(page: number = 1, pageSize: number = 50): Promise<GlobalQueueResponse> {
    const path = `${ServerApi.printQueueRoute}?page=${page}&pageSize=${pageSize}`
    return this.get<GlobalQueueResponse>(path)
  }

  static async getPrinterQueue(printerId: number): Promise<PrinterQueueResponse> {
    const path = `${ServerApi.printQueueRoute}/${printerId}`
    return this.get<PrinterQueueResponse>(path)
  }

  static async addToQueue(printerId: number, jobId: number, position?: number, printOptions?: BambuPrintOptions | null): Promise<PrinterQueueResponse> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/add/${jobId}`
    const selectedOptions = printOptions === undefined ? (await FilamentSelectionService.forJobs([{ printerId, jobId }])).find(option => option.printerId === printerId)?.printOptions : printOptions
    return this.post<PrinterQueueResponse>(path, { position, printOptions: selectedOptions || undefined })
  }

  static async removeFromQueue(printerId: number, jobId: number): Promise<PrinterQueueResponse> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/${jobId}`
    return this.delete<PrinterQueueResponse>(path)
  }

  static async reorderQueue(printerId: number, jobIds: number[]): Promise<PrinterQueueResponse> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/reorder`
    return this.put<PrinterQueueResponse>(path, { jobIds })
  }

  static async clearQueue(printerId: number): Promise<{ message: string; printerId: number }> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/clear`
    return this.delete<{ message: string; printerId: number }>(path)
  }

  static async getNextInQueue(printerId: number): Promise<{ printerId: number; nextJob: QueuedJob | null }> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/next`
    return this.get<{ printerId: number; nextJob: QueuedJob | null }>(path)
  }

  static async processQueue(printerId: number): Promise<{ message: string; printerId: number; nextJob: QueuedJob | null; powerBlocked?: boolean; bedCheckBlocked?: boolean }> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/process`
    const { nextJob } = await this.getNextInQueue(printerId)
    if (!nextJob) return { message: 'No jobs in queue', printerId, nextJob: null }
    const options = await FilamentSelectionService.forJobs([{ printerId, jobId: nextJob.id }])
    await ManualBedConfirmationService.confirm([{ printerId, fileName: nextJob.fileName }])
    const result = await this.post<{ message: string; printerId: number; nextJob: QueuedJob | null; powerBlocked?: boolean; bedCheckBlocked?: boolean }>(path, { printOptions: options.find(option => option.printerId === printerId)?.printOptions, expectedJobId: nextJob?.id, requestKey: powerRequestKey() })
    return result.nextJob === null && !result.bedCheckBlocked && !result.powerBlocked ? result : usePowerStore().handleResponse(result)
  }

  static async submitToPrinter(jobId: number, printerId: number): Promise<{ message: string; jobId: number; printerId: number; powerBlocked?: boolean; bedCheckBlocked?: boolean; started?: boolean }> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/submit/${jobId}`
    const options = await FilamentSelectionService.forJobs([{ printerId, jobId }])
    await ManualBedConfirmationService.confirm([{ printerId }])
    return usePowerStore().handleResponse(await this.post<{ message: string; jobId: number; printerId: number; powerBlocked?: boolean; bedCheckBlocked?: boolean; started?: boolean }>(path, { printOptions: options.find(option => option.printerId === printerId)?.printOptions, requestKey: powerRequestKey() }))
  }

  static async createJobFromFile(printerId: number, fileStorageId: string, position?: number, printOptions?: BambuPrintOptions | null): Promise<PrinterQueueResponse> {
    const path = `${ServerApi.printQueueRoute}/${printerId}/from-file`
    const selectedOptions = printOptions === undefined ? (await FilamentSelectionService.forJobs([{ printerId, fileStorageId }])).find(option => option.printerId === printerId)?.printOptions : printOptions
    return this.post<PrinterQueueResponse>(path, {
      fileStorageId,
      addToQueue: true,
      position,
      printOptions: selectedOptions || undefined
    })
  }
}
