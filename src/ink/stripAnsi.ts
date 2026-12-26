/** Strips ANSI escape sequences with Bun's native stripper. */
export function stripAnsi(text: string): string {
  return Bun.stripANSI(text)
}
