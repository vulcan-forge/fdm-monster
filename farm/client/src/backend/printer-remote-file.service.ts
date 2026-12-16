import { BaseService } from "@/backend/base.service";
import { ServerApi } from "@/backend/server.api";
import { FilesDto } from "@/models/printers/printer-file.model";
import { PrinterDto } from "@/models/printers/printer.model";
import { useSnackbar } from "@/shared/snackbar.composable";
import { downloadFileByBlob } from "@/utils/download-file.util";
import { uploadErrorMessage } from '@/utils/error.utils'
import { PowerService } from '@/backend/power.service'
import { usePowerStore } from '@/store/power.store'
import { powerRequestKey, powerStartOutcome } from '@/utils/power-result.utils'
import { FilamentSelectionService } from '@/backend/filament-selection.service'
import { isPrintPreparationCancelled } from '@/models/print-preparation.model'
import { ManualBedConfirmationService } from './manual-bed-confirmation.service'
import { useTrackedUploadsStore } from '@/store/tracked-uploads.store'
import { dispatchBatchProgress } from '@/shared/upload-progress'

export class PrinterRemoteFileService extends BaseService {
  static async getFiles(printerId: number, recursive = false, startDir?: string) {
    let path = `${ServerApi.printerRemoteFilesRoute}/${printerId}?recursive=${recursive}`;
    if (startDir) {
      path += `&startDir=${encodeURIComponent(startDir)}`;
    }

    return await this.get<FilesDto>(path);
  }

  static async getThumbnail(printerId: number) {
    const path = `${ServerApi.printerRemoteFilesRoute}/${printerId}/thumbnail`;

    return await this.get<{
      id: string
      thumbnailBase64: string
    }>(path)
  }

  static async selectAndPrintFile(
    printerId: number,
    filePath: string,
    print = true,
  ) {
    const path = ServerApi.printerFilesStartPrintRoute(printerId);
    const options = print ? await FilamentSelectionService.forJobs([{ printerId, path: filePath }]) : []
    if (print) await ManualBedConfirmationService.confirm([{ printerId, fileName: filePath }])
    const response = await this.post(path, { filePath, print, printOptions: options.find(option => option.printerId === printerId)?.printOptions, requestKey: powerRequestKey() });
    return print ? await usePowerStore().handleResponse(response) : response;
  }

  static async uploadFile(printer: PrinterDto, file: File, startPrint: boolean = true) {
    if (startPrint) return this.uploadAndPrintBatch([printer], file)
    const path = ServerApi.printerFilesUploadRoute(printer.id);

    const formData = new FormData();
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    const snackbar = useSnackbar()
    const label = `${file.name} → ${printer.name}`
    formData.append('clientUploadId', key)
    formData.append("startPrint", startPrint.toString());
    formData.append("files[0]", file);

    try {
      await PowerService.checkPrintFilenames([{ printerId: printer.id, path: file.name }])
      snackbar.openProgressMessage(key, `Sending to server: ${label}`, null, false, { stage: 'uploading' })
      const response = await this.postUpload(path, formData, {
      onUploadProgress: (progress) => {
        const value = progress.total && progress.total > 0 ? Math.min(100, 100 * progress.loaded / progress.total) : null
        snackbar.openProgressMessage(
          key,
          value === 100 ? `Connecting to printer: ${label}` : `Sending to server: ${label}`,
          value === 100 ? null : value,
          false,
          { stage: value === 100 ? 'connecting' : 'uploading' },
        );
      },
      });
      const outcome = startPrint ? (response.data?.printStartConfirmed ? 'Uploaded; printer accepted job' : 'Uploaded; print requested') : 'Upload complete'
      snackbar.openProgressMessage(key, `${outcome}: ${label}`, 100, true, { stage: 'complete', success: true })
      return response
    } catch (error) {
      snackbar.openProgressMessage(key, `Upload failed: ${label}`, null, true, { stage: 'failed', success: false, reason: uploadErrorMessage(error) })
      throw error
    }
  }

  static async uploadAndPrintBatch(printers: PrinterDto[], file: File) {
    if (!printers.length) return
    printers = printers.map(printer => ({ ...printer }))
    const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    const snackbar = useSnackbar()
    const label = `${file.name} → ${printers.map(printer => printer.name).join(', ')}`
    let uploadStarted = false
    try {
      const options = await FilamentSelectionService.forUpload(printers, file)
      await ManualBedConfirmationService.confirm(printers.map(printer => ({ printerId: printer.id, fileName: file.name })))
      uploadStarted = true
      useTrackedUploadsStore().registerDispatchBatch(key)
      snackbar.openProgressMessage(key, `Sending to server: ${label}`, null, false, { stage: 'uploading' })
      const response = await PowerService.upload(printers.map(printer => printer.id), file, key, progress => {
        const value = progress.total && progress.total > 0 ? Math.min(100, 100 * progress.loaded / progress.total) : null
        snackbar.openProgressMessage(key, value === 100 ? `Preparing printer uploads: ${label}` : `Sending to server: ${label}`, value === 100 ? null : value, false, { stage: value === 100 ? 'connecting' : 'uploading' })
      }, options)
      const result = await usePowerStore().handleResponse(response.data)
      const outcome = powerStartOutcome(result)
      const message = outcome === 'bed-blocked' ? 'File stored; waiting for B1 camera bed decision' : outcome === 'blocked' ? 'File stored; waiting for power decision' : outcome === 'started' ? 'Uploaded; printer accepted job' : outcome === 'scheduled' ? 'Existing scheduled request; nothing resent' : 'Server is already processing this request; nothing resent'
      const batchUploads = useTrackedUploadsStore().current.filter(upload => upload.batchId === key)
      if (outcome === 'started' && batchUploads.length) {
        const progress = dispatchBatchProgress(key, batchUploads.map(upload => ({ ...upload, completed: true, success: true, phase: 'complete', progress: 1 })), id => printers.find(printer => printer.id === id)?.name ?? `Printer ${id}`)
        snackbar.openProgressMessage(key, progress.title, progress.value, true, progress)
      } else {
        snackbar.openProgressMessage(key, `${message}: ${label}`, outcome === 'started' ? 100 : null, true,
          outcome === 'started' ? { stage: 'complete', success: true }
            : { stage: 'waiting', reason: outcome === 'bed-blocked' ? 'Printing is waiting for your camera bed decision.' : outcome === 'blocked' ? 'Printing is waiting for your power decision.' : 'Check the power request status; a new print start has not been confirmed.' })
      }
      return response
    } catch (error) {
      const unknown = !(error as any)?.response && !['failed', 'cancelled'].includes((error as any)?.powerStatus || '')
      if (isPrintPreparationCancelled(error)) throw error
      if (!uploadStarted) {
        snackbar.openProgressMessage(key, `Print preparation failed: ${label}`, null, true, { stage: 'failed', success: false, reason: uploadErrorMessage(error) })
        throw error
      }
      const reason = uploadErrorMessage(error)
      snackbar.openProgressMessage(key, `${unknown ? 'Print result unconfirmed' : 'Upload failed'}: ${label}`, null, true, { stage: 'failed', success: false, reason: unknown ? `Check the printer and power attempt history before retrying; the server may still be processing this request. ${reason}` : reason })
      await usePowerStore().refresh()
      throw error
    }
  }

  static async deleteFileOrFolder(printerId: number, path: string) {
    const urlPath = `${
      ServerApi.printerRemoteFilesRoute
    }/${printerId}?path=${encodeURIComponent(path)}`;
    return this.delete(urlPath);
  }

  static async downloadFile(printerId: number, path: string) {
    const urlPath = `${
      ServerApi.printerRemoteFilesRoute
    }/${printerId}/download/${encodeURIComponent(path)}`;
    const arrayBuffer = await this.getDownload(urlPath);
    downloadFileByBlob(arrayBuffer.data, path);
  }
}
