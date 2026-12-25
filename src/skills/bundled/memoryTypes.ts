import { feature } from 'bun:bundle'
// Side-effect import; no visible usage.
import '../../bootstrap/state.js'
import {
  isLeanMemoryTypesEnabled,
  MEMORY_TYPES_SKILL_NAME,
  TYPES_SECTION_COMBINED,
  TYPES_SECTION_INDIVIDUAL,
} from '../../memdir/memoryTypes.js'
import { isAutoMemoryEnabled, isTinyMemoryEnabled } from '../../memdir/paths.js'
import {
  TINY_TYPES_SECTION_COMBINED,
  TINY_TYPES_SECTION_INDIVIDUAL,
} from '../../memdir/tinyMemoryPrompts.js'
import { registerBundledSkill } from '../bundledSkills.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemPaths = feature('TEAMMEM')
  ? (require('../../memdir/teamMemPaths.js') as typeof import('../../memdir/teamMemPaths.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

// The full types section for the current memory layout (tiny, team or both)
function getFullTypesSection(): readonly string[] {
  const tiny = isTinyMemoryEnabled()
  const team = teamMemPaths?.isTeamMemoryEnabled() ?? false
  if (tiny) {
    return team ? TINY_TYPES_SECTION_COMBINED : TINY_TYPES_SECTION_INDIVIDUAL
  }
  return team ? TYPES_SECTION_COMBINED : TYPES_SECTION_INDIVIDUAL
}

export function registerMemoryTypesSkill(): void {
  registerBundledSkill({
    name: MEMORY_TYPES_SKILL_NAME,
    description:
      'Full reference for the memory type taxonomy — what each type captures, when to save it, how to structure the body, with examples.',
    whenToUse:
      'Use before writing a memory file to choose the right `type:` frontmatter value and body structure.',
    userInvocable: false,
    isEnabled: () => {
      return isAutoMemoryEnabled() && isLeanMemoryTypesEnabled()
    },
    async getPromptForCommand() {
      return [{ type: 'text', text: getFullTypesSection().join('\n') }]
    },
  })
}
