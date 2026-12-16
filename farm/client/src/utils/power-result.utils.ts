export interface PowerStartResponse {
  powerBlocked?: boolean
  bedCheckBlocked?: boolean
  attemptId?: string
  status?: string
  started?: boolean
  scheduled?: boolean
  message?: string
}
export function powerRequestKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}
export function powerStartOutcome(result: PowerStartResponse | null | undefined): 'blocked' | 'bed-blocked' | 'started' | 'scheduled' | 'pending' {
  if (result?.bedCheckBlocked && result.attemptId) return 'bed-blocked'
  if (result?.powerBlocked && result.attemptId) return 'blocked'
  if (result?.started === true && (!result.status || result.status === 'started')) return 'started'
  if ((result?.scheduled === true || result?.status === 'scheduled') && result.attemptId) return 'scheduled'
  if (['claimed', 'uploading', 'starting'].includes(result?.status || '') && result?.attemptId) return 'pending'
  const status = result?.status
  const error = new Error(result?.message || (status === 'uncertain'
    ? 'The print start is unconfirmed. Check the printer and attempt history before retrying; nothing will be resent automatically.'
    : status === 'failed' || status === 'cancelled' ? `This print request ${status}. It was not resent.`
    : 'The server did not confirm the result of this print request. Check the printer and attempt history before retrying.'))
  Object.assign(error, { powerStatus: status || 'unknown' })
  throw error
}
