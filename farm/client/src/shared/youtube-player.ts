interface YouTubePlayer {
  destroy(): void
  playVideo(): void
}
interface PlayerOptions {
  events: {
    onReady(event: {target: YouTubePlayer}): void
    onStateChange(event: {data: number}): void
    onError(event: {data: number}): void
    onAutoplayBlocked(): void
  }
}
type PlayerConstructor = new (frame: HTMLIFrameElement, options: PlayerOptions) => YouTubePlayer
const apiWindow = window as Window & {
  YT?: {Player?: PlayerConstructor}
  onYouTubeIframeAPIReady?: () => void
}
let pending: Promise<PlayerConstructor> | undefined

export function getYouTubePlayer(): Promise<PlayerConstructor> {
  if (apiWindow.YT?.Player) return Promise.resolve(apiWindow.YT.Player)
  if (pending) return pending
  pending = new Promise<PlayerConstructor>((resolve, reject) => {
    const script = document.createElement('script')
    const failed = () => {
      clearTimeout(timeout)
      pending = undefined
      script.remove()
      reject(new Error('YouTube player unavailable'))
    }
    const timeout = setTimeout(failed, 12000)
    const previous = apiWindow.onYouTubeIframeAPIReady
    apiWindow.onYouTubeIframeAPIReady = () => {
      previous?.()
      if (!apiWindow.YT?.Player) return failed()
      clearTimeout(timeout)
      resolve(apiWindow.YT.Player)
    }
    script.src = 'https://www.youtube.com/iframe_api'
    script.referrerPolicy = 'strict-origin-when-cross-origin'
    script.onerror = failed
    document.head.appendChild(script)
  })
  return pending
}
