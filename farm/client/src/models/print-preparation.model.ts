import { isFilamentSelectionCancelled } from './filament-selection.model'
import { isManualBedConfirmationCancelled } from './manual-bed-confirmation.model'

export const isPrintPreparationCancelled = (error: unknown): boolean =>
  isFilamentSelectionCancelled(error) || isManualBedConfirmationCancelled(error)
