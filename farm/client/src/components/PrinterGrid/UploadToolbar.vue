<script setup lang="ts">
import { computed } from "vue";
import { useDialog } from "@/shared/dialog.composable";
import { DialogName } from "@/components/Generic/Dialogs/dialog.constants";
import { convertMultiPrinterFileToQueue } from "@/utils/uploads-state.utils";
import { PrinterDto } from "@/models/printers/printer.model";
import { PrintersService } from "@/backend";
import { usePrinterStore } from "@/store/printer.store";
import { usePrinterStateStore } from "@/store/printer-state.store";
import { useUploadsStore } from "@/store/uploads.store";
import { useSnackbar } from "@/shared/snackbar.composable";
import { formatFileSize } from "@/utils/file-size.util";

const printersStore = usePrinterStore()
const printerStateStore = usePrinterStateStore()
const uploadsStore = useUploadsStore()
const snackbar = useSnackbar()

const selectedFile = ref<File | undefined>(undefined)
const fileUpload = ref<HTMLInputElement | null>(null)
const hasPrintersSelected = computed(
  () => printersStore.selectedPrinters.length > 0
)
const selectedPrinters = computed(() => printersStore.selectedPrinters)

const filesSelected = () => {
  if (fileUpload.value && fileUpload.value.files) {
    selectedFile.value = fileUpload.value.files[0]
  } else {
    selectedFile.value = undefined
  }
}
const deselectFile = () => {
  if (fileUpload.value) {
    fileUpload.value.value = ''
    selectedFile.value = undefined
  }
}
const batchReprintFiles = async () => {
  const printerIds = printersStore.selectedPrinters?.map((p) => p.id) ?? []
  const output = await useDialog(DialogName.BatchReprintDialog).handleAsync(
    printerIds as any
  )
  console.log('[PrinterGridView] Dialog completed', output)
}
const uploadFile = (startPrint: boolean) => {
  const selectedPrintersValue = selectedPrinters.value
  const accessiblePrinters = selectedPrintersValue.filter((p) =>
    printerStateStore.isApiResponding(p.id)
  )

  if (!selectedFile.value) return

  // Checking and informing user
  const incompleteListCount =
    selectedPrintersValue.length - accessiblePrinters.length
  if (incompleteListCount > 0) {
    snackbar.openInfoMessage({
      title: `${incompleteListCount} printers inaccessible`,
      subtitle: 'These were skipped from uploading.'
    })
  }

  const uploads = convertMultiPrinterFileToQueue(
    accessiblePrinters,
    selectedFile.value,
    startPrint
  )
  uploadsStore.queueUploads(uploads)

  if (fileUpload.value) {
    fileUpload.value.value = ''
  }
  clearSelectedPrinters()
}
const deselectPrinter = (printer: PrinterDto) => {
  printersStore.toggleSelectedPrinter(printer)
}
const clearSelectedPrinters = () => {
  printersStore.clearSelectedPrinters()
}

const openPrinter = (printer: PrinterDto) => {
  PrintersService.openPrinterURL(printer.printerURL)
}
</script>

<template>
<section class="upload-toolbar" v-drop-upload="{ printers: selectedPrinters }">
<div class="upload-selection"><span v-if="!selectedPrinters.length" class="selection-hint">Select printers to upload</span><v-chip v-for="p in selectedPrinters" :key="p.id" closable size="small" @click="openPrinter(p)" @click:close="deselectPrinter(p)">{{ p.name }}</v-chip></div>
<div v-if="selectedFile" class="selected-upload-file"><span :title="selectedFile.name">{{ selectedFile.name }}</span><small>{{ formatFileSize(selectedFile.size) }}</small><button type="button" aria-label="Remove selected file" @click="deselectFile()">?</button></div>
<div class="upload-actions">        <v-btn
          :disabled="!hasPrintersSelected"
          color="primary"
          variant="elevated"
          size="small"
          @click="batchReprintFiles()"
        >
          <v-icon class="pr-2" size="small">refresh</v-icon>
          Batch reprint
        </v-btn>
        <v-btn
          :disabled="selectedPrinters.length === 0"

          variant="elevated"
          size="small"
          @click="clearSelectedPrinters()"
        >
          <v-icon class="pr-2" size="small">delete</v-icon>
          Clear all ({{ selectedPrinters.length }})
        </v-btn>
        <v-btn

          variant="elevated"
          size="small"
          @click="fileUpload?.click()"
        >
          Select gcode file
        </v-btn>
        <v-btn
          :disabled="!selectedFile"

          color="success"
          variant="elevated"
          size="small"
          @click="uploadFile(false)"
        >
          Upload only
        </v-btn>
        <v-btn
          :disabled="!selectedFile"

          color="success"
          variant="elevated"
          size="small"
          @click="uploadFile(true)"
        >
          Upload and print
        </v-btn>
        <input
          ref="fileUpload"
          :multiple="false"
          accept=".gcode,.3mf,.bgcode"
          style="display: none"
          type="file"
          @change="filesSelected()"
        />
</div>
</section>
</template>
<style scoped>
.upload-toolbar { padding: 12px 16px; border-top: 1px solid #ffffff08; border-bottom: 1px solid #ffffff08; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; min-width: 0; }
.upload-selection { display: flex; flex-wrap: wrap; gap: 5px; flex: 1 1 150px; min-width: 0; }.selection-hint { font-size: 11px; color: #92a198; }
.upload-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; justify-content: flex-end; }.upload-actions :deep(.v-btn) { font-size: 10px; letter-spacing: .3px; }
.selected-upload-file { display: flex; gap: 8px; align-items: center; max-width: 100%; min-width: 0; font-size: 11px; padding: 5px 8px; border-radius: 6px; background: #ffffff08; }.selected-upload-file span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }.selected-upload-file small { white-space: nowrap; }.selected-upload-file button { font-size: 16px; padding: 0 3px; }
@media(max-width: 700px) { .upload-toolbar { padding: 10px; }.upload-actions { justify-content: flex-start; width: 100%; } }
</style>
