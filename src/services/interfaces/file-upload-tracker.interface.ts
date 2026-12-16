export type DispatchUploadPhase =
  | "queued"
  | "connecting"
  | "transferring"
  | "processing"
  | "checking-bed"
  | "checking"
  | "starting"
  | "awaiting-confirmation"
  | "waiting"
  | "complete"
  | "failed";

export interface TrackedUpload {
  batchId?: string;
  controllerManaged?: boolean;
  phase?: DispatchUploadPhase;
  correlationToken: string;
  printerId: number;
  startedAt: number;
  multerFile: {
    originalname: string;
    [k: string]: any;
  };
  progress: number | null;
  completed: boolean;
  completedAt: number | null;
  success: boolean | null;
  reason: string | null;
}
