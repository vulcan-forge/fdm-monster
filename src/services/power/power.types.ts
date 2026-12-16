import type { BedCheckHold } from "../bed-check/bed-check.types";
import type { BambuPrintOptions } from "../bambu/bambu-print-options";
export type PowerDriver = "shelly" | "tasmota" | "swidget";
export type PowerAttemptStatus =
  | "bed-blocked"
  | "blocked"
  | "scheduled"
  | "claimed"
  | "uploading"
  | "starting"
  | "started"
  | "cancelled"
  | "failed"
  | "uncertain";
export interface PowerCircuit {
  id: string;
  name: string;
  maxWatts: number;
  createdAt: number;
  updatedAt: number;
}
export interface PowerMeterInput {
  name: string;
  host: string;
  driver: PowerDriver;
  printerId: number;
  circuitId: string;
  password?: string;
  username?: string;
  channel?: number;
  expectedMac?: string;
}
export interface PowerMeter extends PowerMeterInput {
  id: string;
  expectedMac: string;
  createdAt: number;
  updatedAt: number;
}
export interface PowerReading {
  watts: number;
  mac: string;
  relayOn: boolean;
  sampledAt: number;
  voltage?: number;
}
export interface PowerMeterPublic extends Omit<PowerMeter, "password" | "username"> {
  hasPassword: boolean;
  reading: PowerReading | null;
  error: string | null;
}
export interface PowerPrinterSetting {
  printerId: number;
  startupWatts: number;
}
export interface PowerPrinterState {
  exists: boolean;
  enabled: boolean;
  busy: boolean;
  connected?: boolean;
  thermalReady?: boolean;
  printerType?: number;
  identity?: string;
  name?: string;
}
export interface PowerJobInput {
  printOptions?: BambuPrintOptions;
  printerId: number;
  fileName: string;
  localPath?: string;
  remotePath?: string;
  fileHash?: string;
  size?: number;
  printerSnapshot?: Record<string, unknown>;
  sourceJobId?: number;
}
export interface PowerJob extends PowerJobInput {
  registeredJobId?: number;
  localPath?: string;
  fileHash?: string;
  size?: number;
}
export interface PowerAttempt {
  bedCheck?: BedCheckHold;
  id: string;
  requestKey: string;
  jobs: PowerJob[];
  status: PowerAttemptStatus;
  createdAt: number;
  updatedAt: number;
  dueAt: number | null;
  delayMinutes: number | null;
  reason: string | null;
  automatic: boolean;
}
export interface PowerReservation {
  id: string;
  attemptId: string;
  printerId: number;
  circuitId: string;
  startupWatts: number;
  createdAt: number;
  activeObservedAt?: number;
}
export interface PowerAlert {
  id: string;
  printerId: number;
  attemptId: string | null;
  code: string;
  message: string;
  severity: "error";
  source: "power";
  createdAt: number;
  dismissedAt: number | null;
}
export interface PowerCircuitAssessment {
  circuitId: string;
  name: string;
  maxWatts: number;
  currentWatts: number;
  reservedWatts: number;
  projectedWatts: number;
  availableWatts: number;
  meterIds: string[];
}
export interface PowerAssessment {
  allowed: boolean;
  reason?: string;
  circuits: PowerCircuitAssessment[];
}
export interface PowerState {
  enabled: boolean;
  circuits: PowerCircuit[];
  meters: PowerMeterPublic[];
  printerSettings: PowerPrinterSetting[];
  attempts: PowerAttempt[];
  alerts: PowerAlert[];
  reservations: PowerReservation[];
}
export interface PowerMeterProvider {
  read(meter: PowerMeterInput): Promise<PowerReading>;
  switch(meter: PowerMeterInput, on: boolean): Promise<PowerReading>;
}
export interface PowerInitializeOptions {
  basePath?: string;
  now?: () => number;
  printerState?: (printerId: number) => Promise<PowerPrinterState>;
  provider?: PowerMeterProvider;
  staleAfterMs?: number;
}
