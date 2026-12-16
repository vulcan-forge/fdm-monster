import { ref } from 'vue'
import { defineStore } from 'pinia'
import { FinishAlarmService, type FinishAlarmSettings } from '@/backend/finish-alarm.service'
import { claimFinishAlarm } from '@/shared/claim-finish-alarm'
import { usePrinterStore } from '@/store/printer.store'
import chime from '@/assets/finish-chime.wav?url'

interface FinishEvent {
  jobId: number
  printerId: number
  printerName?: string
  fileName: string
  finishedAt: number
}

const maxCompletionAge = 30_000
const maxTrackStartup = 4_000

export const useFinishAlarmStore = defineStore('finish-alarm', () => {
  const config = ref<FinishAlarmSettings | null>(null)
  const notice = ref('')
  const label = ref('')
  const video = ref('')
  const videoSequence = ref(0)
  const needsGesture = ref(false)
  const active = ref(false)
  const unlocked = ref(false)
  let audio: HTMLAudioElement | undefined
  let objectUrl = ''
  let loadedVersion: string | null = null
  let configRequest = 0
  let loadingConfig: Promise<void> | null = null
  let playback = 0
  let session = 0
  const latestPlayed = new Map<number, number>()
  let clock: { farm: number, wall: number, monotonic: number } | null = null
  let deadline: number | null = null
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let labelTimer: ReturnType<typeof setTimeout> | undefined
  let started = false
  // The monotonic clock covers backward wall-clock changes. Wall time also
  // advances while asleep on platforms where performance.now() does not.
  const farmNow = () => clock ? clock.farm + Math.max(Date.now() - clock.wall, performance.now() - clock.monotonic) : Date.now()

  function currentPlayback(id = playback) {
    if (id !== playback) return false
    if (!started && deadline !== null && farmNow() >= deadline) {
      stop()
      return false
    }
    return true
  }

  function mediaStarted(id = playback) {
    if (!currentPlayback(id)) return
    started = true
    clearTimeout(startupTimer)
    clearTimeout(expiryTimer)
  }

  function mediaEnded(id = playback) {
    if (id !== playback) return
    if (deadline === null) { stop(); return }
    clearTimeout(startupTimer)
    clearTimeout(expiryTimer)
    playback++
    video.value = ''
    notice.value = ''
    needsGesture.value = false
    labelTimer = setTimeout(stop, 10_000)
  }

  function stop() {
    playback++
    clearTimeout(startupTimer)
    clearTimeout(expiryTimer)
    clearTimeout(labelTimer)
    deadline = null
    started = false
    audio?.pause()
    video.value = ''
    active.value = false
    label.value = ''
    notice.value = ''
  }

  function discardTrack() {
    if (objectUrl) URL.revokeObjectURL(objectUrl)
    objectUrl = ''
    loadedVersion = null
  }

  function apply(value: FinishAlarmSettings) {
    configRequest++
    const previous = config.value
    if (!previous || previous.enabled !== value.enabled || previous.source !== value.source ||
        previous.youtubeId !== value.youtubeId || previous.mp3Version !== value.mp3Version) {
      if (previous) session++
      stop()
    }
    if (loadedVersion !== value.mp3Version) discardTrack()
    config.value = value
  }

  function refresh() {
    const id = ++configRequest
    const request = FinishAlarmService.settings(now => {
      if (id === configRequest) clock = { farm: now, wall: Date.now(), monotonic: performance.now() }
    }).then(settings => { if (id === configRequest) apply(settings) })
    loadingConfig = request
    return request.finally(() => { if (loadingConfig === request) loadingConfig = null })
  }

  function reset() {
    configRequest++
    session++
    latestPlayed.clear()
    loadingConfig = null
    stop()
    discardTrack()
    config.value = null
    needsGesture.value = false
  }

  function player() {
    if (!audio) audio = new Audio()
    return audio
  }

  async function playAudio(url: string, id: number) {
    if (!currentPlayback(id)) return
    const element = player()
    element.onended = () => mediaEnded(id)
    element.src = url
    try {
      await element.play()
      if (currentPlayback(id)) {
        mediaStarted(id)
        needsGesture.value = false
        unlocked.value = true
      }
    } catch (error) {
      if (!currentPlayback(id)) return
      clearTimeout(startupTimer)
      active.value = false
      needsGesture.value = true
      notice.value = error instanceof Error && error.name === 'NotAllowedError'
        ? 'Your browser needs a click to play this alarm.'
        : 'The browser could not play this audio. Try the built-in chime or another MP3.'
    }
  }

  async function play(title = 'Alarm preview', expiresAt: number | null = null) {
    const current = config.value
    if (!current) return
    stop()
    const id = playback
    deadline = expiresAt
    if (!currentPlayback(id)) return
    if (expiresAt !== null) {
      expiryTimer = setTimeout(stop, expiresAt - farmNow())
      if (current.source !== 'chime' && !(current.source === 'youtube' && document.hidden)) {
        startupTimer = setTimeout(() => fallbackToChime('The selected track took too long to start. Playing the built-in chime.'), maxTrackStartup)
      }
    }
    label.value = title
    active.value = true
    if (current.source === 'youtube' && current.youtubeId && !document.hidden) {
      videoSequence.value++
      video.value = current.youtubeId
      return
    }
    if (current.source === 'mp3') {
      try {
        if (!objectUrl || loadedVersion !== current.mp3Version) {
          const blob = await FinishAlarmService.audio()
          if (!currentPlayback(id)) return
          discardTrack()
          objectUrl = URL.createObjectURL(blob)
          loadedVersion = current.mp3Version
        }
        await playAudio(objectUrl, id)
        return
      } catch {
        if (!currentPlayback(id)) return
        clearTimeout(startupTimer)
        notice.value = 'Could not load the MP3. Playing the built-in chime.'
      }
    }
    await playAudio(chime, id)
  }

  function fallbackToChime(message: string) {
    if (!currentPlayback()) return
    if (deadline !== null && started) { stop(); return }
    clearTimeout(startupTimer)
    const id = ++playback
    audio?.pause()
    video.value = ''
    notice.value = message
    void playAudio(chime, id)
  }

  function enableHere() {
    stop()
    label.value = 'Sound check'
    active.value = true
    return playAudio(chime, playback)
  }

  async function finish(event: FinishEvent) {
    if (!Number.isSafeInteger(event?.jobId) || event.jobId <= 0 || !Number.isSafeInteger(event.printerId) ||
        event.printerId <= 0 || !Number.isSafeInteger(event.finishedAt)) return
    const connection = session
    if (!config.value) await (loadingConfig ?? refresh()).catch(() => {})
    const expiresAt = event.finishedAt + maxCompletionAge
    const isCurrent = () => config.value?.enabled && session === connection && event.finishedAt >= (latestPlayed.get(event.printerId) ?? 0) &&
      event.finishedAt <= farmNow() + 2000 && farmNow() < expiresAt
    if (!isCurrent()) return
    // Give visible and previously interacted-with tabs first opportunity to play.
    const delay = (document.hidden ? 280 : 0) + (navigator.userActivation?.hasBeenActive ? 0 : 550)
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    if (!isCurrent() || !await claimFinishAlarm(String(event.printerId) + ':' + event.jobId) || !isCurrent()) return
    latestPlayed.set(event.printerId, event.finishedAt)
    const printer = event.printerName || usePrinterStore().printers?.find(p => p.id === event.printerId)?.name || 'Printer ' + event.printerId
    await play(['Print finished', printer, event.fileName].filter(Boolean).join(' · '), expiresAt)
  }

  return { config, notice, label, video, videoSequence, active, needsGesture, unlocked, refresh, reset, apply, stop, play, finish,
    currentPlayback, mediaStarted, mediaEnded, fallbackToChime, enableHere }
})
