import type { ObjectDirective } from 'vue'

// Chromium can retain a detached MJPEG image's HTTP connection. Clear the
// source while the element is still mounted so closing or refreshing a camera
// releases its connection before another preview opens.
export const vReleaseCameraStream: ObjectDirective<HTMLImageElement> = {
  beforeUnmount(image) {
    image.removeAttribute('src')
  },
}
