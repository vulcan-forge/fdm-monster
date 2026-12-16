import { defineStore } from 'pinia'
import { ref } from 'vue'
import { FilamentSelectionCancelled, initialFilamentChoice, selectedPrintOptions, validFilamentChoice } from '@/models/filament-selection.model'
import type { FilamentChoice, PreparedPrinter, PrinterPrintOptions } from '@/models/filament-selection.model'

export const useFilamentSelectionStore = defineStore('filamentSelection', () => {
  const prompts = ref<Array<{ choices: FilamentChoice[]; resolve: (value: PrinterPrintOptions[]) => void; reject: (error: Error) => void }>>([])
  function select(printers: PreparedPrinter[]): Promise<PrinterPrintOptions[]> {
    if (!printers.length) return Promise.resolve([])
    return new Promise((resolve, reject) => prompts.value.push({ choices: printers.map(initialFilamentChoice), resolve, reject }))
  }
  function confirm() {
    const prompt = prompts.value[0]
    if (!prompt || !prompt.choices.every(validFilamentChoice)) return
    const result = prompt.choices.map(selectedPrintOptions)
    prompts.value.shift()
    prompt.resolve(result)
  }
  function cancel() {
    const prompt = prompts.value.shift()
    prompt?.reject(new FilamentSelectionCancelled())
  }
  return { prompts, select, confirm, cancel }
})
