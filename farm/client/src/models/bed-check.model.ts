export type BedCheckMode = 'test' | 'enforce'
export type BedCheckResult = 'clear' | 'occupied' | 'inconclusive' | 'unavailable'
export type BedPolygon = [number, number][]

export interface BedCheckReference {
  id: string
  label: string
  capturedAt: string | number
}

export interface BedCheckInspection {
  id: string
  result: BedCheckResult
  reason: string
  capturedAt: string | number
  confidence?: number
  provider?: string
  metrics?: Record<string, unknown>
  selectedReferenceId?: string | null
  hasDebugImage?: boolean
}

export interface BedCheckJob {
  printerId: number
  fileName: string
}

export interface BedCheckAttempt {
  printerId: number
  attemptId: string
  inspectionId: string
  createdAt: string | number
  fileName: string
  status: string
  result: BedCheckResult
  reason: string
  canOverride: boolean
  jobs: BedCheckJob[]
}

export interface BedCheckPrinter {
  printerId: number
  name: string
  mode: BedCheckMode
  calibrated: boolean
  ready: boolean
  readinessReason: string | null
  coverageValidated: boolean
  latestInspection: BedCheckInspection | null
  blockedAttempts: BedCheckAttempt[]
  bedPolygon: BedPolygon | null
  references: BedCheckReference[]
  configuration: string
}

export interface BedCheckSnapshot {
  printers: BedCheckPrinter[]
}

export interface BedCheckBlockedResponse {
  bedCheckBlocked: true
  status: 'bed-blocked'
  attemptId: string
  printerId: number
  inspectionId: string
  result: BedCheckResult
  reason: string
  fileName: string
  message?: string
}

export function isBedCheckBlocked(value: unknown): value is BedCheckBlockedResponse {
  const result = value as Partial<BedCheckBlockedResponse> | null
  return result?.bedCheckBlocked === true && typeof result.attemptId === 'string' && !!result.attemptId &&
    Number.isInteger(result.printerId) && typeof result.inspectionId === 'string' && !!result.inspectionId
}

export function bedCheckResultLabel(result: BedCheckResult): string {
  return result === 'clear' ? 'Bed appears empty' : result === 'occupied' ? 'Object detected' : result === 'inconclusive' ? 'Check inconclusive' : 'Camera check unavailable'
}

export function validBedPolygon(polygon: BedPolygon | null | undefined): boolean {
  if (!Array.isArray(polygon) || polygon.length !== 4 || polygon.some(point => !Array.isArray(point) || point.length !== 2 || point.some(value => !Number.isFinite(value) || value < 0 || value > 1))) return false
  const crosses = polygon.map((point, index) => {
    const next = polygon[(index + 1) % 4], after = polygon[(index + 2) % 4]
    return (next[0] - point[0]) * (after[1] - next[1]) - (next[1] - point[1]) * (after[0] - next[0])
  })
  const area = Math.abs(polygon.reduce((sum, point, index) => sum + point[0] * polygon[(index + 1) % 4][1] - polygon[(index + 1) % 4][0] * point[1], 0)) / 2
  return area >= 0.08 - 1e-9 && (crosses.every(value => value > 1e-9) || crosses.every(value => value < -1e-9))
}
