import { parseFrontmatter } from '../../utils/frontmatterParser.js'
import { registerBundledSkill } from '../bundledSkills.js'
import skillMd from './run-skill-generator/SKILL.md'
import templateMd from './run-skill-generator/template.md'
import { SKILL_FILES } from './runContent.js'

const { frontmatter, content: SKILL_BODY } = parseFrontmatter(skillMd)

const DESCRIPTION =
  typeof frontmatter.description === 'string'
    ? frontmatter.description
    : 'Author or improve the run-<unit> skill for this project.'

export function registerRunSkillGeneratorSkill(): void {
  registerBundledSkill({
    name: 'run-skill-generator',
    description: DESCRIPTION,
    userInvocable: true,
    disableModelInvocation: true,
    files: { 'template.md': templateMd, ...SKILL_FILES },
    async getPromptForCommand(args) {
      const parts: string[] = [SKILL_BODY.trimStart()]
      if (args) {
        parts.push(`## User Request\n\n${args}`)
      }
      return [{ type: 'text', text: parts.join('\n\n') }]
    },
  })
}
