import { PrinterDto } from '@/models/printers/printer.model'
import { FloorDto } from '../floors/floor.model'
import { CurrentOrHistoryPayload } from '@/models/printers/printer-current-job.model'

export interface TrackedUpload {
  correlationToken: string
  printerId: number
  startedAt: number
  multerFile: {
    originalname: string
    [k: string]: any
  }
  progress: number | null
  completed: boolean
  completedAt?: number
  success?: boolean | null
  reason?: string | null
  batchId?: string
  phase?: "queued" | "connecting" | "transferring" | "processing" | "checking-bed" | "checking" | "starting" | "awaiting-confirmation" | "waiting" | "complete" | "failed"
}

export interface UploadStates {
  current: TrackedUpload[]
}

export interface SocketState {
  socket: string
  api: string
}

export interface PrinterStateDto {
  connected: {
    payload: any
    receivedAt: number
  }
  plugins: any[]
  events: any[]
  current: {
    payload: CurrentOrHistoryPayload
    receivedAt: number
  }
  history: {
    payload: CurrentOrHistoryPayload
    receivedAt: number
  }
}

export interface SocketIoUpdateMessage {
  printers: PrinterDto[]
  socketStates: Record<number, SocketState>
  printerEvents: Record<number, PrinterStateDto>
  trackedUploads: UploadStates
  floors: FloorDto[]
  [k: string]: any
}
