export type BedCheckMode = "test" | "enforce";
export type BedCheckResult = "clear" | "occupied" | "inconclusive" | "unavailable";
export type BedPolygon = [number, number][];

export interface BedReference {
  id: string;
  label: string;
  capturedAt: string;
}

export interface BedInspection {
  printerId: number;
  configuration: string;
  referenceId: string | null;
  referenceIds?: string[];
  frameCount: number;
  id: string;
  result: BedCheckResult;
  reason: string;
  capturedAt: string;
  confidence?: number;
  provider?: string;
  metrics?: Record<string, unknown>;
  selectedReferenceId?: string | null;
  hasDebugImage?: boolean;
}

export interface BedCheckJob {
  printerId: number;
  fileName: string;
}

export interface BedCheckAttempt {
  printerId: number;
  attemptId: string;
  inspectionId: string;
  createdAt: string | number;
  fileName: string;
  status: string;
  result: BedCheckResult;
  reason: string;
  canOverride: boolean;
  jobs: BedCheckJob[];
}

export interface BedCheckPrinterState {
  printerId: number;
  name: string;
  mode: BedCheckMode;
  calibrated: boolean;
  ready: boolean;
  readinessReason: string | null;
  coverageValidated: boolean;
  latestInspection: BedInspection | null;
  blockedAttempts: BedCheckAttempt[];
  bedPolygon: BedPolygon | null;
  references: BedReference[];
  configuration: string;
}

export interface BedCheckSnapshot {
  printers: BedCheckPrinterState[];
}

export interface BedCheckBlockedResponse {
  bedCheckBlocked: true;
  status: "bed-blocked";
  attemptId: string;
  printerId: number;
  inspectionId: string;
  result: BedCheckResult;
  reason: string;
  fileName: string;
  message?: string;
}

export type BedCheckHold = Pick<BedCheckBlockedResponse, "inspectionId" | "printerId" | "result" | "reason">;
export interface BedCheckPermit {
  attemptId: string;
  printerId: number;
  fingerprint: string;
  configuration: string;
  expiresAt: number;
  inspectionId: string;
  overrideId?: string;
}
