export type ChangeLogType = 'feature' | 'improvement' | 'fix' | 'pilot';

export interface ChangeLogEntry {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly bullets: readonly string[];
  readonly type: ChangeLogType;
  readonly occurredAt: string;
  readonly timestampSource: string;
  readonly timestampPrecision: 'verified' | 'recorded';
}

// Historical offline fallback only. New releases are discovered by the server's
// automatic change-log monitor; publish friendly summaries as release metadata.
export const changeLogEntries: readonly ChangeLogEntry[] = [
  {
    id: 'b1-camera-calibration-mobile',
    title: 'B1 camera checks fit smaller screens',
    summary: 'Calibration controls are easier to read and use on a phone.',
    bullets: [
      'Reference labels and action buttons fit without overlapping.',
      'Review the bed area, images and calibration actions in a scrollable dialog.',
    ],
    type: 'fix',
    occurredAt: '2026-11-10T15:32:38.795Z',
    timestampSource: 'Deployment record',
    timestampPrecision: 'recorded',
  },
  {
    id: 'b1-camera-calibration',
    title: 'Calibrate B1 camera bed checks',
    summary: 'Save empty-bed examples and mark the bed area before evaluating camera checks.',
    bullets: [
      'Keep up to five labelled reference photos for different plate appearances.',
      'Draw the bed area and review the latest camera image, difference image and check result.',
      'Coverage approval requires explicit confirmation and position tests. Calibration changes return B1 to Test mode.',
      'B1 remains in Test mode; automatic bed clearance has not been validated.',
    ],
    type: 'improvement',
    occurredAt: '2026-11-10T15:26:59.086Z',
    timestampSource: 'Live deployment verification',
    timestampPrecision: 'verified',
  },
  {
    id: 'bed-clear-prompt-after-active-print',
    title: 'Bed-cleared prompts wait until printing stops',
    summary: 'A previous bed reminder no longer covers a printer that is currently printing.',
    bullets: [
      'Hide the confirmation popup while a print is active, including when it is paused.',
      'Keep the reminder pending so it can be confirmed after the print finishes, is cancelled or fails.',
      'Starting a print elsewhere does not automatically confirm that the bed was cleared.',
    ],
    type: 'fix',
    occurredAt: '2026-11-10T14:49:19.940Z',
    timestampSource: 'Live browser verification',
    timestampPrecision: 'verified',
  },
  {
    id: 'b1-pre-print-camera-pilot',
    title: 'B1 pre-print camera pilot',
    summary: 'Introduced camera checks for B1 with a way to review the result before relying on it.',
    bullets: [
      'The pilot defaults to Test mode: camera results are recorded without automatically blocking prints.',
      'Run a camera check manually without starting a print, and review clear, occupied, inconclusive or unavailable results.',
      'If Enforce mode is enabled, a blocked request can be retried or given one explicit override for that request only.',
      'Automatic bed clearance has not been validated. Existing printer and bed-cleared checks still apply.',
    ],
    type: 'pilot',
    occurredAt: '2026-11-09T22:02:10.002Z',
    timestampSource: 'Live deployment verification',
    timestampPrecision: 'verified',
  },
  {
    id: 'b1-live-camera-feed-restored',
    title: 'B1 live camera connected',
    summary: 'View B1 live in FDM Monster after its connection and blank-feed fixes.',
    bullets: [
      'Connect the B1 camera to FDM Monster.',
      'Fix the blank camera view so the live feed can be watched in FDM Monster.',
    ],
    type: 'fix',
    occurredAt: '2026-11-09T21:35:39.000Z',
    timestampSource: 'Service start record',
    timestampPrecision: 'recorded',
  },
  {
    id: 'current-error-controls-and-severity',
    title: 'Clear errors only when a fault is current',
    summary: 'Printer cards distinguish active errors from warnings and old notices.',
    bullets: [
      'Red indicators show errors and yellow indicators show warnings.',
      'On supported printers, the clear-error action appears for a current printer fault rather than an old failed print or an ordinary pause.',
      'Recovered, offline or disabled printers do not offer a clear action for a cached fault.',
    ],
    type: 'fix',
    occurredAt: '2026-11-09T21:17:10.662Z',
    timestampSource: 'Live browser verification',
    timestampPrecision: 'verified',
  },
  {
    id: 'printer-error-hover-and-click-details',
    title: 'Error details open when you need them',
    summary: 'View an error explanation from its indicator without filling the printer card with messages.',
    bullets: [
      'Hover over the error indicator to see its codes and explanations.',
      'Click or tap to keep the details open, including on a phone.',
      'Close the details with the close button, Escape or a click outside the panel.',
    ],
    type: 'improvement',
    occurredAt: '2026-11-09T21:08:33.157Z',
    timestampSource: 'Live browser verification',
    timestampPrecision: 'verified',
  },
  {
    id: 'per-printer-bed-cleared-confirmation',
    title: 'Confirm the bed is clear after each print',
    summary: 'Each printer has its own reminder after a print finishes, is cancelled or fails.',
    bullets: [
      'Confirm that the print bed was cleared on the individual printer card.',
      'The reminder survives a page reload and stays until someone confirms it.',
      'Confirmation is shared across browsers, and new starts from FDM Monster wait for it.',
    ],
    type: 'feature',
    occurredAt: '2026-11-09T21:07:49.722Z',
    timestampSource: 'Live deployment verification',
    timestampPrecision: 'verified',
  },
  {
    id: 'bambu-error-codes-and-meanings',
    title: 'Bambu errors explained on each printer',
    summary: 'See the error code reported by a Bambu printer together with an explanation.',
    bullets: [
      'Show print error codes and printer warnings on the affected printer card.',
      'Include a plain-language meaning and a troubleshooting guide when available.',
      'Keep an unfamiliar code visible even when its explanation is not yet available.',
    ],
    type: 'feature',
    occurredAt: '2026-11-09T20:05:48.837Z',
    timestampSource: 'Live browser verification',
    timestampPrecision: 'verified',
  },
];
