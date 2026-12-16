<template>
  <figure class="bed-check-image">
    <div v-if="imageUrl" class="bed-check-image-frame">
      <img :src="imageUrl" :alt="alt" @error="imageFailed" @load="imageLoaded" />
      <slot :image-width="imageWidth" :image-height="imageHeight" :ready="imageReady" />
    </div>
    <p v-else-if="loading" role="status">Loading camera image...</p>
    <p v-else role="status">{{ error || 'Camera image unavailable.' }}</p>
    <figcaption>{{ alt }}</figcaption>
  </figure>
</template>
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { BedCheckService } from '@/backend/bed-check.service'
const props = defineProps<{ printerId: number; inspectionId?: string; referenceId?: string; difference?: boolean; version?: number; alt: string }>()
const emit = defineEmits<{ loaded: [size: { width: number; height: number }]; unavailable: [] }>()
const imageUrl = ref(''), error = ref(''), loading = ref(false)
const imageWidth = ref(0), imageHeight = ref(0), imageReady = ref(false)
let requestVersion = 0
function releaseImage() { if (imageUrl.value) URL.revokeObjectURL(imageUrl.value); imageUrl.value = '' }
function imageFailed() { releaseImage(); imageReady.value = false; error.value = 'Could not display this camera image.'; emit('unavailable') }
function imageLoaded(event: Event) {
  const image = event.target as HTMLImageElement
  imageWidth.value = image.naturalWidth; imageHeight.value = image.naturalHeight
  imageReady.value = imageWidth.value > 0 && imageHeight.value > 0
  if (imageReady.value) emit('loaded', { width: imageWidth.value, height: imageHeight.value })
}
watch(() => [props.printerId, props.inspectionId, props.referenceId, props.difference, props.version], async () => {
  const version = ++requestVersion
  releaseImage(); loading.value = true; error.value = ''; imageReady.value = false
  try {
    const blob = props.referenceId || props.difference
      ? await BedCheckService.image(props.printerId, props.inspectionId, { referenceId: props.referenceId, difference: props.difference })
      : await BedCheckService.image(props.printerId, props.inspectionId)
    if (version !== requestVersion) return
    if (!blob.type.startsWith('image/')) throw new Error('Unsupported camera image.')
    imageUrl.value = URL.createObjectURL(blob)
  } catch {
    if (version === requestVersion) { error.value = 'Could not load this camera image. Check the connection and try again.'; emit('unavailable') }
  } finally { if (version === requestVersion) loading.value = false }
}, { immediate: true })
onBeforeUnmount(() => { requestVersion++; releaseImage() })
</script>
<style scoped>
.bed-check-image { margin:0; min-width:0; border:1px solid #46584a; border-radius:8px; overflow:hidden; background:#111813; }.bed-check-image img { display:block; width:100%; max-height:340px; object-fit:contain; }.bed-check-image p { padding:28px 14px; font-size:12px; color:#bfcdc3; }.bed-check-image figcaption { padding:8px 10px; font-size:11px; color:#bfcdc3; }
.bed-check-image-frame { position:relative; }
</style>
