/**
 * Color command - minimal metadata only.
 * Implementation is lazy-loaded from color.ts to reduce startup time.
 */
import type { Command } from '../../commands.js'
import { AGENT_COLORS } from '../../tools/AgentTool/agentColorManager.js'

const color = {
  type: 'local-jsx',
  name: 'color',
  description: 'Set the prompt bar color for this session',
  immediate: true,
  argumentHint: `<${[...AGENT_COLORS, 'default'].join('|')}>`,
  requires: { ink: true },
  load: () => import('./color.js'),
} satisfies Command

export default color
