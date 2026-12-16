import type { ProgressMessage } from '@/shared/snackbar.composable'

export interface UploadProgressRecord extends ProgressMessage {
  updatedAt: number
  dismissAt?: number
}

const stages = ['uploading', 'queued', 'connecting', 'transferring', 'processing', 'checking-bed', 'checking', 'starting', 'awaiting-confirmation', 'complete', 'waiting', 'failed']

export function updateUploadProgress(records: UploadProgressRecord[], event: ProgressMessage, now = Date.now()) {
  const record = records.find(item => item.key === event.key)
  const resumed = (record?.stage === 'waiting' || record?.stage === 'failed') && event.revision !== undefined && event.revision > (record.revision ?? 0)
  // A late browser callback or repeated socket snapshot must not reopen a finished upload.
  if (!resumed && record?.completed && !event.completed) return
  if (!resumed && record?.completed && event.completed && record.success !== undefined && event.success !== undefined && record.success !== event.success) return
  if (!resumed && record?.stage === 'waiting' && event.stage === 'complete') return
  if (!resumed && record?.stage && event.stage && !event.completed && stages.indexOf(event.stage) < stages.indexOf(record.stage)) return
  const value = event.success === true && event.completed ? 100
    : event.value !== null && Number.isFinite(event.value) ? Math.max(0, Math.min(100, event.value)) : null
  const next = { ...event, printers: event.printers ?? record?.printers, value, updatedAt: now, dismissAt: event.completed && event.success !== false && event.stage !== 'waiting' ? now + 6000 : undefined }
  if (record) {
    if (record.completed && event.completed && record.stage === event.stage && record.title === event.title && JSON.stringify(record.printers) === JSON.stringify(next.printers)) return
    Object.assign(record, next)
  } else records.push(next)
}

export function progressHeadline(records: UploadProgressRecord[]) {
  if (records.some(record => record.printers?.length && !record.completed)) return 'Preparing prints'
  if (records.some(record => !record.completed)) return 'Uploading files'
  if (records.some(record => record.stage === 'waiting')) return 'Print waiting for decision'
  if (records.some(record => record.printers?.length)) return records.some(record => record.success === false) ? 'Print preparation failed' : 'Printers accepted jobs'
  return records.some(record => record.success === false) ? 'Upload failed' : 'Upload complete'
}
