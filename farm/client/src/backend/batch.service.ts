import { BaseService } from './base.service'
import { ServerApi } from '@/backend/server.api'
import { ReprintFileDto } from '@/models/batch/reprint.dto'
import { usePowerStore } from '@/store/power.store'
import { powerRequestKey } from '@/utils/power-result.utils'
import { FilamentSelectionService } from '@/backend/filament-selection.service'
import { ManualBedConfirmationService } from './manual-bed-confirmation.service'

export class BatchService extends BaseService {
  static async batchConnectUsb(printerIds: number[]) {
    return await this.post('/api/v2/batch/connect/usb', { printerIds })
  }

  static async batchConnectSocket(printerIds: number[]) {
    return await this.post('/api/v2/batch/connect/socket', { printerIds })
  }

  static async batchToggleEnabled(printerIds: number[], enabled: boolean) {
    return await this.post('/api/v2/batch/toggle-enabled', {
      printerIds,
      enabled
    })
  }

  static async batchGetLastPrintedFiles(printerIds: number[]) {
    const path = ServerApi.batchGetLastPrintedFilesRoute
    return await this.post<ReprintFileDto[]>(path, { printerIds })
  }

  static async batchReprintFiles(
    prints: { printerId: number; path: string }[]
  ) {
    const path = ServerApi.batchReprintFilesRoute
    prints = prints.map(print => ({ ...print }))
    const options = await FilamentSelectionService.forJobs(prints)
    await ManualBedConfirmationService.confirm(prints.map(print => ({ printerId: print.printerId, fileName: print.path })))
    const selectedPrints = prints.map(print => ({ ...print, printOptions: options.find(option => option.printerId === print.printerId)?.printOptions }))
    return usePowerStore().handleResponse(await this.post<{powerBlocked?: boolean; bedCheckBlocked?: boolean; started?: boolean; scheduled?: boolean; status?: string; message?: string}>(path, { prints: selectedPrints, requestKey: powerRequestKey() }))
  }
}
