import { defineStore } from "pinia";
import { TrackedUpload } from "@/models/socketio-messages/socketio-message.model";
import { ref, computed } from "vue";

export const useTrackedUploadsStore = defineStore("tracked-uploads", () => {
  const current = ref<TrackedUpload[]>([]);
  const ownDispatchBatches = new Set<string>();
  const stages = ['queued', 'connecting', 'transferring', 'processing', 'checking-bed', 'checking', 'starting', 'awaiting-confirmation', 'waiting', 'complete', 'failed'];

  function registerDispatchBatch(batchId: string) {
    ownDispatchBatches.add(batchId);
  }

  function ownsDispatchBatch(batchId: string) { return ownDispatchBatches.has(batchId); }

  const activeUploads = computed(() => {
    return current.value.filter((u) => !u.completed);
  });

  function setUploads(uploads: TrackedUpload[]) {
    const previous = new Map(current.value.map(upload => [upload.correlationToken, upload]))
    const merged = uploads.map(upload => {
      const before = previous.get(upload.correlationToken)
      if (before && upload.startedAt < before.startedAt) return before
      if (before && ['waiting', 'failed'].includes(before.phase ?? '') && upload.startedAt > before.startedAt) return { ...upload }
      if (before?.completed && !upload.completed) return before
      if (before?.completed && upload.completed && before.success !== upload.success) return before
      if (before?.phase && upload.phase && !upload.completed && stages.indexOf(upload.phase) < stages.indexOf(before.phase)) return before
      return { ...upload, progress: before && before.phase === upload.phase && before.progress !== null && upload.progress !== null ? Math.max(before.progress, upload.progress) : upload.progress }
    })
    const changed = merged.filter(upload => {
      const before = previous.get(upload.correlationToken)
      if (!before && upload.completed) return Date.now() - (upload.completedAt ?? 0) < 30000
      return !before || JSON.stringify(before) !== JSON.stringify(upload)
    })
    current.value.splice(0);
    current.value.push(...merged);
    return changed
  }

  return {
    current,
    setUploads,
    activeUploads,
    registerDispatchBatch,
    ownsDispatchBatch,
  };
});
