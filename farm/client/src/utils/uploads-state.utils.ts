import { PrinterDto } from '@/models/printers/printer.model'
import { QueuedUpload } from '@/models/uploads/queued-upload.model'
const uploadBatchId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

/**
 * Multiple files => 1 printer
 */
export function convertPrinterMultiFileToQueue(
  printer: PrinterDto,
  files: File[],
  startPrint: boolean = true
): QueuedUpload[] {
  if (!printer) return []

  return files.map((f) => {
    return {
      file: f,
      printer,
      startPrint,
      batchId: uploadBatchId(),
    }
  }) as QueuedUpload[]
}

export function convertMultiPrinterFileToQueue(
  printers: PrinterDto[],
  file: File,
  startPrint: boolean = true
) {
  if (!printers?.length || !file) return []
  const batchId = uploadBatchId()

  return printers.map((p) => {
    return {
      file,
      printer: p,
      startPrint,
      batchId,
    }
  }) as QueuedUpload[]
}
