import type { EventBusKey } from '@vueuse/core'
import { useEventBus } from '@vueuse/core'

export const progressMessageKey: EventBusKey<{ name: 'progress-message' }> =
  Symbol('Progress snackbar message event symbol')
export const infoMessageKey: EventBusKey<{ name: 'info-message' }> = Symbol(
  'Info snackbar message event symbol'
)
export const errorMessageKey: EventBusKey<{ name: 'error-message' }> = Symbol(
  'Error snackbar message event symbol'
)

export interface InfoMessage {
  title: string
  subtitle?: string | null
  warning?: boolean
  timeout?: number
}

export interface ErrorMessage {
  title: string
  subtitle?: string | null
  timeout?: number
}

export interface ProgressMessage {
  key: string
  title: string
  value: number | null
  completed: boolean
  stage?: 'uploading' | 'queued' | 'connecting' | 'transferring' | 'processing' | 'checking-bed' | 'checking' | 'starting' | 'awaiting-confirmation' | 'complete' | 'waiting' | 'failed'
  success?: boolean
  reason?: string
  printers?: PrinterProgressMessage[]
  revision?: number
}

export interface PrinterProgressMessage {
  key: string
  printerId: number
  title: string
  value: number | null
  completed: boolean
  stage: NonNullable<ProgressMessage['stage']>
  success?: boolean
  reason?: string
}

export function useSnackbar() {
  const { emit: emitProgressMessage, on: onProgressMessage } =
    useEventBus<ProgressMessage>(progressMessageKey)
  const { emit: emitInfoMessage, on: onInfoMessage } =
    useEventBus<InfoMessage>(infoMessageKey)
  const { emit: emitErrorMessage, on: onErrorMessage } =
    useEventBus<ErrorMessage>(errorMessageKey)

  return {
    openProgressMessage: (
      key: string,
      title: string,
      value: number | null,
      completed: boolean,
      details: Partial<Pick<ProgressMessage, 'stage' | 'success' | 'reason' | 'printers' | 'revision'>> = {}
    ) =>
      emitProgressMessage({
        key,
        title,
        value,
        completed,
        ...details
      } as ProgressMessage),
    openInfoMessage: (data: InfoMessage) => emitInfoMessage(data),
    info: (title: string, subtitle?: string, timeout?: number) =>
      emitInfoMessage({ title, subtitle, timeout }),
    openErrorMessage: (errorData: ErrorMessage) => emitErrorMessage(errorData),
    error: (title: string, subtitle?: string) =>
      emitErrorMessage({ title, subtitle }),
    onProgressMessage,
    onInfoMessage,
    onErrorMessage
  }
}
