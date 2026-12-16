<template>
  <section class="bed-region-editor" aria-label="Detection region editor">
    <h4>Detection region</h4>
    <p>Place four corners in order around the actual print surface. Drag a corner, select one and use the arrow keys, or enter its coordinates below. Drawing a region does not prove the whole bed is visible.</p>
    <BedCheckImage :printer-id="printerId" :reference-id="referenceId" :version="referenceVersion" alt="Empty-bed reference with detection region" @loaded="imageReady = true" @unavailable="imageReady = false">
      <template #default="{ imageWidth, imageHeight, ready }">
        <svg v-if="ready" ref="canvas" class="bed-region-canvas" :viewBox="`0 0 ${imageWidth} ${imageHeight}`" preserveAspectRatio="xMidYMid meet" aria-label="Four detection region corners" @pointerdown.self.prevent="moveSelected($event)" @pointermove="dragCorner($event)" @pointerup="stopDrag" @pointercancel="stopDrag">
          <polygon :points="points.map(point => `${point[0] * imageWidth},${point[1] * imageHeight}`).join(' ')" :class="{ invalid: !valid }" />
          <circle v-for="(point, index) in points" :key="index" :cx="point[0] * imageWidth" :cy="point[1] * imageHeight" :r="Math.max(imageWidth, imageHeight) * .013" :class="{ selected: selectedCorner === index }" role="button" :tabindex="disabled ? -1 : 0" :aria-label="`Move region corner ${index + 1} with arrow keys`" @pointerdown.stop.prevent="startDrag(index, $event)" @keydown="moveByKey(index, $event)" @focus="selectedCorner = index" />
        </svg>
      </template>
    </BedCheckImage>
    <p v-if="!bedPolygon" class="region-note">The starting box is a suggestion and has not been saved. Adjust it to your camera view.</p>
    <div class="corner-coordinates">
      <div v-for="(point, index) in points" :key="index" class="corner-row">
        <button type="button" :disabled="disabled" :aria-pressed="selectedCorner === index" @click="selectedCorner = index">Corner {{ index + 1 }}</button>
        <label>X %<input type="number" min="0" max="100" step="0.1" :aria-label="`Corner ${index + 1} X percent`" :value="percentage(point[0])" :disabled="disabled" @input="setNumber(index, 0, $event)" /></label>
        <label>Y %<input type="number" min="0" max="100" step="0.1" :aria-label="`Corner ${index + 1} Y percent`" :value="percentage(point[1])" :disabled="disabled" @input="setNumber(index, 1, $event)" /></label>
      </div>
    </div>
    <p v-if="!valid" role="status" class="region-error">Use a convex four-corner region covering at least 8% of the image. Corners must not cross.</p>
    <div class="region-actions"><button type="button" :disabled="disabled || !imageReady || !valid || !dirty" @click="save">Save detection region</button><button type="button" :disabled="disabled || !dirty" @click="reset">Reset region edits</button></div>
    <p class="region-note">Saving changes clears coverage approval and returns B1 to test mode.</p>
  </section>
</template>
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import BedCheckImage from './BedCheckImage.vue'
import { validBedPolygon } from '@/models/bed-check.model'
import type { BedPolygon } from '@/models/bed-check.model'
const props = defineProps<{ printerId: number; bedPolygon?: BedPolygon | null; configuration?: string; referenceId?: string; referenceVersion: number; disabled?: boolean }>()
const emit = defineEmits<{ save: [polygon: BedPolygon] }>()
const suggested: BedPolygon = [[.15, .35], [.85, .35], [.85, .9], [.15, .9]]
const clone = (polygon: BedPolygon) => polygon.map(point => [...point] as [number, number])
const points = ref<BedPolygon>(clone(props.bedPolygon || suggested))
const canvas = ref<SVGSVGElement>(), selectedCorner = ref(0), draggingCorner = ref<number | null>(null), imageReady = ref(false)
const valid = computed(() => validBedPolygon(points.value))
const dirty = computed(() => JSON.stringify(points.value) !== JSON.stringify(props.bedPolygon || null))
const percentage = (value: number) => Math.round(value * 1000) / 10
const clamp = (value: number) => Math.max(0, Math.min(1, value))
function reset() { points.value = clone(props.bedPolygon || suggested); selectedCorner.value = 0 }
watch(() => [props.printerId, props.configuration, JSON.stringify(props.bedPolygon)], reset)
watch(() => [props.printerId, props.referenceId, props.referenceVersion], () => { imageReady.value = false })
function setNumber(index: number, axis: number, event: Event) {
  const value = (event.target as HTMLInputElement).valueAsNumber
  if (!props.disabled && Number.isFinite(value)) points.value[index][axis] = clamp(value / 100)
}
function eventPosition(event: PointerEvent): [number, number] | null {
  const svg = canvas.value, transform = svg?.getScreenCTM()
  if (!svg || !transform) return null
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse())
  return [clamp(point.x / svg.viewBox.baseVal.width), clamp(point.y / svg.viewBox.baseVal.height)]
}
function moveSelected(event: PointerEvent) {
  if (props.disabled) return
  const point = eventPosition(event)
  if (point) points.value[selectedCorner.value] = point
}
function startDrag(index: number, event: PointerEvent) {
  if (props.disabled) return
  selectedCorner.value = index; draggingCorner.value = index
  canvas.value?.setPointerCapture(event.pointerId)
}
function dragCorner(event: PointerEvent) {
  if (props.disabled || draggingCorner.value === null) return
  const point = eventPosition(event)
  if (point) points.value[draggingCorner.value] = point
}
function stopDrag(event: PointerEvent) {
  draggingCorner.value = null
  if (canvas.value?.hasPointerCapture(event.pointerId)) canvas.value.releasePointerCapture(event.pointerId)
}
function moveByKey(index: number, event: KeyboardEvent) {
  if (props.disabled || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
  event.preventDefault()
  const axis = event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? 0 : 1
  const direction = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
  points.value[index][axis] = clamp(points.value[index][axis] + direction * (event.shiftKey ? .01 : .001))
}
function save() { if (!props.disabled && imageReady.value && valid.value && dirty.value) emit('save', clone(points.value)) }
</script>
<style scoped>
.bed-region-editor { margin-top:20px; padding-top:16px; border-top:1px solid #46594c; min-width:0; }.bed-region-editor h4 { font-size:15px; }.bed-region-editor p { font-size:12px; line-height:1.5; margin:10px 0; }.bed-region-canvas { position:absolute; inset:0; width:100%; height:100%; touch-action:none; }.bed-region-canvas polygon { fill:#80df9f20; stroke:#82dda2; stroke-width:2; vector-effect:non-scaling-stroke; pointer-events:none; }.bed-region-canvas polygon.invalid { fill:#ef9b8320; stroke:#efa58c; }.bed-region-canvas circle { fill:#244f35; stroke:#cff6da; stroke-width:2; vector-effect:non-scaling-stroke; cursor:grab; }.bed-region-canvas circle.selected,.bed-region-canvas circle:focus { fill:#edce83; outline:none; }.corner-coordinates { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; margin-top:12px; }.corner-row { display:grid; grid-template-columns:max-content minmax(0,1fr) minmax(0,1fr); align-items:center; gap:8px; min-width:0; }.corner-row label { display:grid; grid-template-columns:minmax(0,1fr); gap:3px; font-size:11px; width:100%; min-width:0; max-width:100%; box-sizing:border-box; }.corner-row input { width:100%; min-width:0; max-width:100%; box-sizing:border-box; padding:7px; border:1px solid #6c8374; border-radius:5px; background:#152019; color:inherit; }.bed-region-editor button { padding:8px; font-size:11px; border:1px solid #698473; border-radius:5px; color:inherit; cursor:pointer; }.bed-region-editor button[aria-pressed=true] { background:#365342; }.bed-region-editor button:disabled { opacity:.5; cursor:default; }.region-actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }.region-note { color:#acbdb0; }.region-error { color:#ffb6a2; }@media(max-width:600px){.corner-coordinates{grid-template-columns:1fr}}
</style>
