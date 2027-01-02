import { parseFrontmatter } from '../../utils/frontmatterParser.js'
import { registerBundledSkill } from '../bundledSkills.js'
import skillMd from './run/SKILL.md'
import { SKILL_FILES } from './runContent.js'

const { frontmatter, content: SKILL_BODY } = parseFrontmatter(skillMd)

const DESCRIPTION =
  typeof frontmatter.description === 'string'
    ? frontmatter.description
    : "Launch and drive this project's app to see a change working."

export function registerRunSkill(): void {
  registerBundledSkill({
    name: 'run',
    description: DESCRIPTION,
    userInvocable: true,
    files: SKILL_FILES,
    async getPromptForCommand(args) {
      const parts: string[] = [SKILL_BODY.trimStart()]
      if (args) {
        parts.push(`## User Request\n\n${args}`)
      }
      return [{ type: 'text', text: parts.join('\n\n') }]
    },
  })
}
