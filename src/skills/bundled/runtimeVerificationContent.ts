// Content for the runtime-verification bundled skill.
// Each .md file is inlined as a string at build time via Bun's text loader.

import cliMd from './runtime-verification/examples/cli.md'
import serverMd from './runtime-verification/examples/server.md'
import skillMd from './runtime-verification/SKILL.md'

export const SKILL_MD: string = skillMd

export const SKILL_FILES: Record<string, string> = {
  'examples/cli.md': cliMd,
  'examples/server.md': serverMd,
}
