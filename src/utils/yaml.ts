/**
 * YAML parsing wrapper around Bun.YAML (built-in, zero-cost).
 */

export function parseYaml(input: string): unknown {
  return Bun.YAML.parse(input)
}

/** YAML serialization counterpart of parseYaml (output ends with a newline). */
export function stringifyYaml(value: unknown): string {
  return Bun.YAML.stringify(value, null, 2) + '\n'
}
