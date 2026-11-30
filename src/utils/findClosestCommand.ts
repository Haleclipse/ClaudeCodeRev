/**
 * Finds the command (or alias) closest to a mistyped name. The tolerated edit
 * distance is 1 for inputs of up to 3 characters, 2 otherwise; candidates whose
 * length differs from the input by more than that are skipped.
 */
export function findClosestCommand(
  input: string,
  commands: { name: string; aliases?: string[] }[],
): string | undefined {
  const candidates = commands.flatMap(c => [c.name, ...(c.aliases ?? [])])
  const maxDistance = input.length <= 3 ? 1 : 2
  let best: string | undefined
  let bestDistance = maxDistance + 1
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - input.length) > maxDistance) continue
    const distance = levenshteinDistance(input, candidate)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return best
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]!
      row[j] =
        a[i - 1] === b[j - 1]
          ? prev
          : 1 + Math.min(prev, row[j]!, row[j - 1]!)
      prev = current
    }
  }
  return row[b.length]!
}
