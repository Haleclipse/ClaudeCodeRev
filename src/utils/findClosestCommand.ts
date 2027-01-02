/**
 * Finds the command (or alias) closest to a mistyped name. The tolerated edit
 * distance is `maxEditDistance` (default 1); candidates whose length differs
 * from the input by more than that are skipped.
 */
export function findClosestCommand(
  input: string,
  commands: { name: string; aliases?: string[] }[],
  { maxEditDistance = 1 }: { maxEditDistance?: number } = {},
): string | undefined {
  const candidates = commands.flatMap(c => [c.name, ...(c.aliases ?? [])])
  let best: string | undefined
  let bestDistance = maxEditDistance + 1
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - input.length) > maxEditDistance) continue
    const distance = editDistance(input, candidate)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}

/** Edit distance where swapping two adjacent characters counts as one edit. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  const aLength = a.length
  const bLength = b.length
  const table = Array.from({ length: aLength + 1 }, (_, i) =>
    Array.from({ length: bLength + 1 }, (_, j) =>
      i === 0 ? j : j === 0 ? i : 0,
    ),
  )
  for (let i = 1; i <= aLength; i++) {
    for (let j = 1; j <= bLength; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      table[i]![j] = Math.min(
        table[i - 1]![j]! + 1,
        table[i]![j - 1]! + 1,
        table[i - 1]![j - 1]! + cost,
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        table[i]![j] = Math.min(table[i]![j]!, table[i - 2]![j - 2]! + 1)
      }
    }
  }
  return table[aLength]![bLength]!
}
