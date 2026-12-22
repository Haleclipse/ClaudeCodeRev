let unusedSlot: unknown = null

// The slot is written and never read; nothing calls this at runtime.
export function setUnusedSlot(value: unknown): void {
  unusedSlot = value
}
