/** Background work of the session, as the REPL last reported it. */
export type InflightWork = {
  tasks: number
  queued: number
  kinds: string[]
}

// No reader is visible in this build
let latestInflightWork: InflightWork = { tasks: 0, queued: 0, kinds: [] }

export function reportInflightWork(work: InflightWork): void {
  latestInflightWork = work
}
