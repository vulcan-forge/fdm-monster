<template>
  <v-dialog :model-value="!!prompt" max-width="900" persistent>
    <section v-if="prompt" class="manual-bed-dialog" role="document" aria-labelledby="manual-bed-title">
      <h2 id="manual-bed-title">Confirm the print bed is clear</h2>
      <p>Inspect the live camera feed for each printer before continuing. Remove all prints, supports, tools, and debris from the entire print bed.</p>
      <p class="bed-caption">Each camera reconnects when this window opens or you refresh it. If a feed is frozen or does not show the entire bed, check the printer in person.</p>
      <p v-if="prompt.expired" class="bed-warning" role="alert">This confirmation expired. Refresh the live cameras and check every print bed again before continuing.</p>

      <section v-for="choice in prompt.choices" :key="choice.printer.printerId" class="printer-bed" :aria-labelledby="`manual-bed-printer-${choice.printer.printerId}`">
        <h3 :id="`manual-bed-printer-${choice.printer.printerId}`">{{ choice.printer.name }}</h3>
        <p v-if="choice.printer.fileName" class="bed-file">Print file: {{ choice.printer.fileName }}</p>
        <div v-if="choice.cameras.length" class="bed-camera-grid">
          <figure v-for="(camera, index) in choice.cameras" :key="`${choice.printer.printerId}-${index}-${camera.generation}`" class="bed-camera">
            <figcaption>Live camera: {{ camera.stream.name || `Camera ${index + 1}` }}</figcaption>
            <div class="bed-camera-frame" :style="cameraFrameStyle(camera.stream)">
              <img
                v-release-camera-stream
                v-if="camera.status !== 'unavailable' && !prompt.expired"
                :src="manualBedCameraURL(camera.stream.streamURL, camera.generation)"
                :alt="`Live camera feed of ${choice.printer.name}: ${camera.stream.name || `Camera ${index + 1}`}`"
                :style="cameraTransform(camera.stream)"
                :class="{ 'bed-camera-loading': camera.status === 'loading' }"
                @load="selection.cameraLoaded(choice.printer.printerId, index, camera.generation)"
                @error="selection.cameraFailed(choice.printer.printerId, index, camera.generation)"
              />
              <span v-if="prompt.expired" class="bed-camera-message">Refresh required</span>
              <span v-else-if="camera.status === 'loading'" class="bed-camera-message" role="status">Connecting to live camera...</span>
              <span v-else-if="camera.status === 'unavailable'" class="bed-camera-message bed-warning" role="status">Live camera feed unavailable. The current bed state is unknown.</span>
            </div>
            <p v-if="camera.status === 'loaded' && !prompt.expired" class="bed-caption">Feed loaded at {{ loadedTime(camera.loadedAt) }}. Check that the image is updating and the entire bed is visible.</p>
          </figure>
        </div>
        <p v-else class="bed-warning" role="status">No live camera is configured for this printer. The current bed state is unknown.</p>
        <p v-if="manualBedNeedsPhysicalCheck(choice)" class="bed-warning">Check the entire print bed at the printer in person before confirming.</p>
      </section>

      <footer>
        <button type="button" @click="selection.cancel()">Cancel print</button>
        <button type="button" @click="selection.refresh()">Refresh live cameras</button>
        <button type="button" class="bed-primary" :disabled="!selection.canConfirm" @click="selection.confirm()">Confirm Cleared</button>
      </footer>
    </section>
  </v-dialog>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useManualBedConfirmationStore } from '@/store/manual-bed-confirmation.store'
import { manualBedCameraURL, manualBedNeedsPhysicalCheck } from '@/models/manual-bed-confirmation.model'
import type { CameraStream } from '@/models/camera-streams/camera-stream'
import { vReleaseCameraStream } from '@/shared/release-camera-stream.directive'

const selection = useManualBedConfirmationStore()
const prompt = computed(() => selection.prompt)
const loadedTime = (value?: number) => value === undefined ? 'an unknown time' : new Date(value).toLocaleTimeString()
function cameraBounds(camera: CameraStream) {
  const [width, height] = (camera.aspectRatio || '16:9').split(/[:/]/).map(Number)
  const aspect = Number.isFinite(width / height) && width > 0 && height > 0 ? width / height : 16 / 9
  const angle = (camera.rotationClockwise || 0) * Math.PI / 180
  const cosine = Math.abs(Math.cos(angle)) < 1e-10 ? 0 : Math.abs(Math.cos(angle))
  const sine = Math.abs(Math.sin(angle)) < 1e-10 ? 0 : Math.abs(Math.sin(angle))
  return { aspect, width: cosine * aspect + sine, height: sine * aspect + cosine }
}
function cameraFrameStyle(camera: CameraStream) {
  const bounds = cameraBounds(camera)
  return { aspectRatio: `${bounds.width} / ${bounds.height}` }
}
function cameraTransform(camera: CameraStream) {
  const bounds = cameraBounds(camera)
  const transforms = ['translate(-50%, -50%)']
  if (camera.rotationClockwise) transforms.push(`rotate(${camera.rotationClockwise}deg)`)
  if (camera.flipHorizontal || camera.flipVertical) transforms.push(`scale(${camera.flipHorizontal ? -1 : 1}, ${camera.flipVertical ? -1 : 1})`)
  return { width: `${bounds.aspect / bounds.width * 100}%`, height: `${100 / bounds.height}%`, transform: transforms.join(' ') }
}
</script>

<style scoped>
.manual-bed-dialog{background:rgb(var(--v-theme-surface));color:rgb(var(--v-theme-on-surface));padding:24px;border:1px solid #657368;border-radius:12px;max-height:88dvh;overflow:auto}.manual-bed-dialog h2{font-size:22px;line-height:1.3;margin-bottom:12px}.manual-bed-dialog h3{font-size:17px;margin-bottom:10px}.manual-bed-dialog p{font-size:14px;line-height:1.5;margin-bottom:12px;overflow-wrap:anywhere}.manual-bed-dialog .bed-caption{font-size:12px;opacity:.75}.printer-bed{border:1px solid #657368;border-radius:8px;padding:16px;margin-top:16px;min-width:0}.bed-file{overflow-wrap:anywhere}.bed-camera-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:16px}.bed-camera{min-width:0}.bed-camera figcaption{font-size:13px;margin-bottom:7px;overflow-wrap:anywhere}.bed-camera-frame{position:relative;background:#101711;overflow:hidden;width:100%;border:1px solid #536258;border-radius:6px;margin-bottom:8px}.bed-camera-frame img{position:absolute;left:50%;top:50%;object-fit:contain;display:block}.bed-camera-frame .bed-camera-loading{opacity:0}.bed-camera-message{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:20px;font-size:13px;line-height:1.5;color:#e7eee9}.bed-warning{color:#edcb91}.bed-camera-frame .bed-warning{color:#edcb91}.manual-bed-dialog footer{display:flex;justify-content:flex-end;gap:12px;margin-top:24px;flex-wrap:wrap}.manual-bed-dialog button{border:1px solid #7c8b80;border-radius:7px;padding:10px 14px;font-size:14px;cursor:pointer}.manual-bed-dialog .bed-primary{background:#257a55;color:#fff;flex:1 1 100%;min-height:54px;padding:14px 28px;font-size:17px;font-weight:600}.manual-bed-dialog button:disabled{opacity:.5;cursor:default}.manual-bed-dialog button:focus-visible{outline:2px solid #a1dcb6;outline-offset:3px}@media(max-width:600px){.manual-bed-dialog{padding:16px}.printer-bed{padding:12px}.bed-camera-grid{grid-template-columns:1fr}.manual-bed-dialog footer button{flex:1 1 100%}}
</style>
