import { defineStore } from 'pinia'
import {
  FailedQueuedUpload,
  QueuedUpload
} from '@/models/uploads/queued-upload.model'
import { PrinterRemoteFileService } from '@/backend'
import { isPrintPreparationCancelled } from '@/models/print-preparation.model'

export interface UploadsState {
  queuedUploads: QueuedUpload[]
  failedUploads: FailedQueuedUpload[]
  uploadingNow: boolean
}

export const useUploadsStore = defineStore('Uploads', {
  state: (): UploadsState => ({
    queuedUploads: [],
    failedUploads: [],
    uploadingNow: false
  }),
  getters: {
    hasPendingUploads(state) {
      return state.queuedUploads?.length > 0
    },
    isUploadingNow(state) {
      return state.uploadingNow
    },
    nextUpload(state) {
      return state.queuedUploads[0]
    }
  },
  actions: {
    queueUploads(uploads: QueuedUpload[]) {
      this.failedUploads = []
      this.queuedUploads.push(...uploads)
    },
    cancelUploads() {
      this.queuedUploads = []
      this.failedUploads = []
    },
    async handleNextUpload() {
      // Dont upload when queue empty
      if (!this.queuedUploads?.length || this.uploadingNow) return
      this.uploadingNow = true;
      const { file, startPrint, batchId } = this.nextUpload;
      const batch = startPrint && batchId
        ? this.queuedUploads.filter(upload => upload.startPrint && upload.batchId === batchId && upload.file === file)
        : [this.nextUpload]
      // We'd rather fail fast and avoid the same upload failing many times
      this.queuedUploads = this.queuedUploads.filter(upload => !batch.includes(upload));

      try {
        if (startPrint) await PrinterRemoteFileService.uploadAndPrintBatch(batch.map(upload => upload.printer), file)
        else await PrinterRemoteFileService.uploadFile(batch[0].printer, file, false);
      } catch (error: unknown) {
        if (!isPrintPreparationCancelled(error)) this.failedUploads.push(...batch.map(upload => ({ ...upload, error, startPrint: false })))
        // The upload service already displays this failure in its persistent
        // progress notice. A second snackbar obscures the first one.
      } finally {
        this.uploadingNow = false
        if (this.queuedUploads.length) void this.handleNextUpload()
      }
    }
  }
})
