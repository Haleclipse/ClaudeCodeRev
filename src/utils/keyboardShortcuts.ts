// Characters that macOS Option+key produces which the keybinding resolver reads
// as meta+key when they arrive without meta or ctrl, for terminals that don't
// have "Option as Meta" enabled.
export const MACOS_OPTION_META_CHARS = {
  '†': 't', // Option+T -> thinking toggle
} as const satisfies Record<string, string>

export function isMacosOptionChar(
  char: string,
): char is keyof typeof MACOS_OPTION_META_CHARS {
  return Object.hasOwn(MACOS_OPTION_META_CHARS, char)
}

// Special characters that macOS Option+key produces, mapped to their
// keybinding equivalents. Used to detect Option+key shortcuts on macOS
// terminals that don't have "Option as Meta" enabled.
export const MACOS_OPTION_SPECIAL_CHARS = {
  π: 'alt+p', // Option+P -> model picker
  ø: 'alt+o', // Option+O -> fast mode
} as const satisfies Record<string, string>

export function isMacosOptionHintChar(
  char: string,
): char is keyof typeof MACOS_OPTION_SPECIAL_CHARS {
  return Object.hasOwn(MACOS_OPTION_SPECIAL_CHARS, char)
}
