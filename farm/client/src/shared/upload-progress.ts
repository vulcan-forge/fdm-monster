import type { TrackedUpload } from '@/models/socketio-messages/socketio-message.model'
import type { ProgressMessage } from '@/shared/snackbar.composable'

export const uploadPhaseTitle = {
  queued: 'Waiting to upload',
  connecting: 'Connecting to printer',
  transferring: 'Sending to printer',
  processing: 'Finishing upload',
  'checking-bed': 'Checking camera bed state',
  checking: 'Checking circuit and printer',
  starting: 'Requesting print start',
  'awaiting-confirmation': 'Waiting for printer confirmation',
  complete: 'Printer accepted job',
  waiting: 'Waiting for decision',
  failed: 'Print preparation failed',
} as const

export function dispatchBatchProgress(batchId: string, uploads: TrackedUpload[], printerName: (id: number) => string): ProgressMessage {
  const printers = uploads.map(upload => {
    const stage = upload.phase ?? (upload.completed ? upload.success === false ? 'failed' : 'complete' : 'transferring')
    return {
      key: upload.correlationToken,
      printerId: upload.printerId,
      title: `${printerName(upload.printerId)}: ${uploadPhaseTitle[stage]}`,
      value: (stage === 'transferring' || stage === 'complete') && upload.progress !== null ? Math.min(100, Math.max(0, upload.progress * 100)) : null,
      completed: upload.completed,
      stage,
      success: upload.success ?? undefined,
      reason: upload.reason ?? undefined,
    }
  })
  const completed = printers.every(printer => printer.completed)
  const failed = printers.some(printer => printer.success === false)
  const waiting = printers.some(printer => printer.stage === 'waiting')
  const accepted = printers.filter(printer => printer.success === true).length
  const stage = !completed ? 'processing' : failed ? 'failed' : waiting ? 'waiting' : 'complete'
  const fileName = uploads[0]?.multerFile.originalname ?? 'Print file'
  const title = !completed ? `Preparing ${fileName} (${accepted}/${printers.length} accepted)`
    : failed ? `Print preparation failed: ${fileName}` : waiting ? `File stored; waiting for decision: ${fileName}` : `Printer${printers.length === 1 ? '' : 's'} accepted job: ${fileName}`
  return { key: batchId, title, value: completed && !failed && !waiting ? 100 : null, completed, stage, success: completed && !waiting ? !failed : undefined, printers, revision: Math.max(...uploads.map(upload => upload.startedAt)) }
}
