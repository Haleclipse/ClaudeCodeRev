/**
 * djb2 string hash — fast non-cryptographic hash returning a signed 32-bit int.
 * Deterministic across runtimes (unlike Bun.hash which uses wyhash). Use when
 * you need on-disk-stable output (e.g. cache directory names that must survive
 * runtime upgrades).
 */
export function djb2Hash(str: string): number {
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0
  }
  return hash
}

/**
 * Hash arbitrary content for change detection. Bun.hash is ~100x faster than
 * sha256 and collision-resistant enough for diff detection (not crypto-safe).
 */
export function hashContent(content: string): string {
  return Bun.hash(content).toString()
}

/**
 * Hash two strings without allocating a concatenated temp string, by
 * seed-chaining wyhash (hash(a) feeds as seed to hash(b)). Seed-chaining
 * naturally disambiguates ("ts","code") vs ("tsc","ode") so no separator is
 * needed.
 */
export function hashPair(a: string, b: string): string {
  return Bun.hash(b, Bun.hash(a)).toString()
}
