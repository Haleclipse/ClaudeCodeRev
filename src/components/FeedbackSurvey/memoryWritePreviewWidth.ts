// Width of the memory write preview, shared by the survey hook (which counts the
// preview's rows) and the view (which renders it)
export function memoryWritePreviewWidth(columns: number): number {
  return Math.max(20, columns - 6)
}
