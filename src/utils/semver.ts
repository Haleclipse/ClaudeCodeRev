/**
 * Semver comparison utilities on top of Bun.semver.
 */

export function gt(a: string, b: string): boolean {
  return Bun.semver.order(a, b) === 1
}

export function gte(a: string, b: string): boolean {
  return Bun.semver.order(a, b) >= 0
}

export function lt(a: string, b: string): boolean {
  return Bun.semver.order(a, b) === -1
}

export function lte(a: string, b: string): boolean {
  return Bun.semver.order(a, b) <= 0
}

export function satisfies(version: string, range: string): boolean {
  return Bun.semver.satisfies(version, range)
}

export function order(a: string, b: string): -1 | 0 | 1 {
  return Bun.semver.order(a, b)
}
