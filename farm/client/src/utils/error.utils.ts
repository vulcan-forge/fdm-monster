export function errorSummary(e: any) {
  return e.message ? `${e.message}\n ${e.stack}` : `'${e}'`
}

export function uploadErrorMessage(error: unknown): string {
  if (!error || typeof error !== 'object') {
    return 'Upload failed. Check the server connection and try again.'
  }

  const failure = error as {
    response?: { status?: number; data?: { error?: unknown; message?: unknown } }
    message?: unknown
    code?: string
  }
  const data = failure.response?.data
  const serverError = data?.error
  const reason = typeof serverError === 'string'
    ? serverError
    : serverError && typeof serverError === 'object' && 'message' in serverError
      ? serverError.message
      : data?.message

  if (typeof reason === 'string' && reason.trim()) return reason
  if (failure.response?.status) return `Server returned HTTP ${failure.response.status}.`
  if (failure.code === 'ECONNABORTED' || failure.code === 'ETIMEDOUT') {
    return 'Upload timed out. Check the server connection before retrying.'
  }
  if (typeof failure.message === 'string' && failure.message.trim()) return failure.message
  return 'Upload failed. Check the server connection and try again.'
}
