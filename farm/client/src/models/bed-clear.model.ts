export type BedClearOutcome = "completed" | "cancelled" | "failed";
export type BedClearObservation = BedClearOutcome | "printing" | "paused" | "idle" | "unknown";

export interface BedClearState {
  printerId: number;
  required: boolean;
  incidentId: string | null;
  outcome: BedClearOutcome | null;
  fileName: string | null;
  endedAt: string | null;
}
export interface BedClearSnapshot { states: BedClearState[] }
