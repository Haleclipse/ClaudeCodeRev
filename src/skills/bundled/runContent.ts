// Examples bundled with the run and run-skill-generator skills.
// Each .md file is inlined as a string at build time via Bun's text loader.

import cliMd from './run/examples/cli.md'
import electronMd from './run/examples/electron.md'
import libraryMd from './run/examples/library.md'
import playwrightMd from './run/examples/playwright.md'
import serverMd from './run/examples/server.md'
import tuiMd from './run/examples/tui.md'

export const SKILL_FILES: Record<string, string> = {
  'examples/cli.md': cliMd,
  'examples/electron.md': electronMd,
  'examples/library.md': libraryMd,
  'examples/playwright.md': playwrightMd,
  'examples/server.md': serverMd,
  'examples/tui.md': tuiMd,
}
