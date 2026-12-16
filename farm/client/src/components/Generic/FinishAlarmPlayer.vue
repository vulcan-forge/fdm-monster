<template>
  <aside v-if="alarm.active || alarm.notice" class="finish-alarm" aria-live="polite">
    <header>
      <strong>{{ alarm.label || 'Print finished' }}</strong>
      <v-btn icon="close" variant="text" size="small" aria-label="Dismiss alarm" @click="alarm.stop()" />
    </header>
    <p v-if="alarm.notice">{{ alarm.notice }}</p>
    <div v-if="alarm.video" ref="videoHost" class="video-host" />
    <v-btn v-if="alarm.needsGesture && !alarm.video" size="small" @click="alarm.play(alarm.label)">Play alarm</v-btn>
  </aside>
  <v-btn v-else-if="alarm.config?.enabled && !alarm.unlocked" class="enable-finish-sound" size="small"
    prepend-icon="volume_up" @click="alarm.enableHere()">Enable sound here</v-btn>
</template>

<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue'
import { useFinishAlarmStore } from '@/store/finish-alarm.store'
import { getYouTubePlayer } from '@/shared/youtube-player'

const alarm = useFinishAlarmStore()
const videoHost = ref<HTMLElement>()
watch(() => [alarm.video, alarm.videoSequence] as const, async ([videoId, sequence], _, onCleanup) => {
  if (!videoId || !videoHost.value) return
  let canceled = false
  const isCurrent = () => !canceled && alarm.video === videoId && alarm.videoSequence === sequence && alarm.currentPlayback()
  let player: {destroy(): void} | undefined
  const host = videoHost.value
  const frame = document.createElement('iframe')
  const url = new URL('https://www.youtube.com/embed/' + videoId)
  url.search = new URLSearchParams({ enablejsapi: '1', playsinline: '1', origin: location.origin }).toString()
  frame.src = url.href
  frame.title = 'Print finish alarm'
  frame.allow = 'autoplay; encrypted-media; fullscreen'
  frame.referrerPolicy = 'strict-origin-when-cross-origin'
  host.replaceChildren(frame)
  const unavailable = () => {
    if (isCurrent()) alarm.fallbackToChime('This video could not play here. Playing the built-in chime.')
  }
  const timeout = setTimeout(unavailable, 20000)
  onCleanup(() => {
    canceled = true
    clearTimeout(timeout)
    player?.destroy()
    frame.remove()
  })
  try {
    const Player = await getYouTubePlayer()
    if (!isCurrent()) return
    player = new Player(frame, { events: {
      onReady: event => {
        if (!isCurrent()) return
        if (document.hidden) { unavailable(); return }
        event.target.playVideo()
      },
      onStateChange: event => {
        if (!isCurrent()) return
        if (event.data === 1) alarm.mediaStarted()
        if (event.data === 1 || event.data === 2) clearTimeout(timeout)
        if (event.data === 0) alarm.mediaEnded()
      },
      onError: unavailable,
      onAutoplayBlocked: () => {
        if (!isCurrent()) return
        clearTimeout(timeout)
        alarm.fallbackToChime('YouTube autoplay is blocked. Playing the built-in chime.')
      },
    } })
  } catch { unavailable() }
}, { flush: 'post' })
onBeforeUnmount(() => alarm.stop())
</script>

<style scoped>
.finish-alarm { position: fixed; bottom: 20px; right: 16px; z-index: 2200; max-width: calc(100vw - 32px);
  background: rgb(var(--v-theme-surface)); padding: 8px 14px 12px; border: 1px solid rgba(128,128,128,.5);
  border-radius: 8px; box-shadow: 0 4px 20px #0005; }
header { display: flex; gap: 14px; align-items: center; justify-content: space-between; }
strong { overflow-wrap: anywhere; }
p { margin-bottom: 8px; }
.enable-finish-sound { position: fixed; right: 16px; bottom: 16px; z-index: 20; }
.video-host { width: min(480px, calc(100vw - 64px)); min-height: 200px; aspect-ratio: 16 / 9; }
.video-host :deep(iframe) { width: 100%; height: 100%; min-height: 200px; border: 0; display: block; }
</style>
