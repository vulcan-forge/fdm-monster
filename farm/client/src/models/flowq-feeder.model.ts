type Health = "healthy" | "fault" | "unknown" | "offline" | "missing" | "identity_mismatch" | "stale";
type Action = "monitoring" | "no_fault" | "would_pause" | "not_printing" | "pause_pending" | "paused" | "blocked" | "pause_failed";
export interface FlowqFeederStatus {
  feederId: string;
  printerId: number;
  name?: string;
  online?: boolean;
  firmwareVersion?: string;
  printerEnabled?: boolean;
  protectionEligible: boolean;
  stateA?: string | null;
  stateB?: string | null;
  receivedAt?: number;
  health: Health;
  faults: string[];
  action: Action;
  message: string;
  lastPauseAt?: number;
}
export interface FlowqPrinterSnapshot {
  configured: boolean;
  enabled: boolean;
  stale: boolean;
  lastSuccessAt: string | null;
  pollingIntervalMs: number;
  feeders: { printerId: number; online: boolean; stateA: string | null; stateB: string | null; receivedAt: string | null;
    health: "healthy" | "fault" | "unknown" | "offline" | "stale" }[];
}

export interface FlowqMonitorStatus {
  configured: boolean
  enabled: boolean
  dryRun: boolean
  authentication: { authenticated: boolean; signingIn: boolean }
  faultRulesConfigured: boolean
  automaticPauseReady: boolean
  configuredFaultStates: string[]
  coverage: string
  pollingIntervalMs: number
  lastPollAt: number | null
  lastSuccessAt: number | null
  stale: boolean
  error: string | null
  feeders: FlowqFeederStatus[]
}
