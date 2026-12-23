import type { Command, LocalCommandCall } from '../../types/command.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { generateAwaySummary } from '../../services/awaySummary.js'

const call: LocalCommandCall = async (_args, context) => {
  const summary = await generateAwaySummary(context.abortController.signal)
  switch (summary.kind) {
    case 'ok':
    case 'api-error':
      return { type: 'text', value: summary.text }
    case 'no-turn':
      return {
        type: 'text',
        value: 'Nothing to recap yet — send a message first.',
      }
    case 'aborted':
      return { type: 'text', value: 'Recap cancelled.' }
    case 'failed':
      return {
        type: 'text',
        value: "Couldn't generate a recap. Run with --debug for details.",
      }
  }
}

const recap = {
  type: 'local',
  name: 'recap',
  description: 'Generate a one-line session recap now',
  isEnabled: () =>
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_sedge_lantern', true),
  supportsNonInteractive: false,
  thinClientDispatch: 'post-text',
  load: () => Promise.resolve({ call }),
} satisfies Command

export default recap
