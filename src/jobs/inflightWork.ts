/** Background work of the session, as the REPL last reported it. */
export type InflightWork = {
  tasks: number
  queued: number
  kinds: string[]
}

let latestInflightWork: InflightWork = { tasks: 0, queued: 0, kinds: [] }

export function reportInflightWork(work: InflightWork): void {
  latestInflightWork = work
}

/** A copy of the last reported background work. */
export function getInflightWork(): InflightWork {
  return { ...latestInflightWork }
}
