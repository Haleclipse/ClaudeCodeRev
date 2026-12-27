/**
 * Auto mode subcommand handlers — dump default/merged classifier rules and
 * critique user-written rules. Dynamically imported when `claude auto-mode ...` runs.
 */

import React from 'react'
import type { Root } from '../../ink.js'
import { Text } from '../../ink.js'
import {
  logFeatureBad,
  logFeatureOk,
} from '../../services/analytics/featureHealth.js'
import { errorMessage } from '../../utils/errors.js'
import {
  getMainLoopModel,
  parseUserSpecifiedModel,
} from '../../utils/model/model.js'
import {
  AUTO_MODE_DEFAULTS_TOKEN,
  type AutoModeRules,
  buildDefaultExternalSystemPrompt,
  getDefaultExternalAutoModeRules,
  getEffectiveExternalAutoModeRules,
} from '../../utils/permissions/yoloClassifier.js'
import { getAutoModeConfig } from '../../utils/settings/settings.js'
import { sideQuery } from '../../utils/sideQuery.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { RenderOnceAndExit } from '../../utils/staticRender.js'
import { cliError } from '../exit.js'

async function writeRules(root: Root, rules: AutoModeRules): Promise<void> {
  root.render(
    React.createElement(
      RenderOnceAndExit,
      null,
      React.createElement(Text, null, jsonStringify(rules, null, 2)),
    ),
  )
  await root.waitUntilExit()
}

export async function autoModeDefaultsHandler(root: Root): Promise<void> {
  logFeatureOk('cli_auto_mode_defaults')
  await writeRules(root, getDefaultExternalAutoModeRules())
}

/**
 * Dump the effective auto mode config: user settings where provided, external
 * defaults otherwise. Per section, a non-empty user list replaces that
 * section's defaults unless it includes "$defaults", which expands to them;
 * matches how buildYoloSystemPrompt resolves the external template.
 */
export async function autoModeConfigHandler(root: Root): Promise<void> {
  logFeatureOk('cli_auto_mode_config')
  await writeRules(
    root,
    getEffectiveExternalAutoModeRules(getAutoModeConfig()),
  )
}

const CRITIQUE_SYSTEM_PROMPT =
  'You are an expert reviewer of auto mode classifier rules for Claude Code.\n' +
  '\n' +
  'Claude Code has an "auto mode" that uses an AI classifier to decide whether ' +
  'tool calls should be auto-approved or require user confirmation. Users can ' +
  'write custom rules in four categories:\n' +
  '\n' +
  '- **allow**: Actions the classifier should auto-approve\n' +
  '- **soft_deny**: Destructive/irreversible actions the classifier should block unless clear user intent authorizes them\n' +
  '- **hard_deny**: Security-boundary actions the classifier should block unconditionally (user intent does not clear these)\n' +
  "- **environment**: Context about the user's setup that helps the classifier make decisions\n" +
  '\n' +
  "Your job is to critique the user's custom rules for clarity, completeness, " +
  'and potential issues. The classifier is an LLM that reads these rules as ' +
  'part of its system prompt.\n' +
  '\n' +
  'For each rule, evaluate:\n' +
  '1. **Clarity**: Is the rule unambiguous? Could the classifier misinterpret it?\n' +
  "2. **Completeness**: Are there gaps or edge cases the rule doesn't cover?\n" +
  '3. **Conflicts**: Do any of the rules conflict with each other?\n' +
  '4. **Actionability**: Is the rule specific enough for the classifier to act on?\n' +
  '\n' +
  'Be concise and constructive. Only comment on rules that could be improved. ' +
  'If all rules look good, say so.'

export async function autoModeCritiqueHandler(
  root: Root,
  options: {
    model?: string
  },
): Promise<void> {
  const config = getAutoModeConfig()
  const hasCustomRules =
    hasNonDefaultRules(config?.allow) ||
    hasNonDefaultRules(config?.soft_deny) ||
    hasNonDefaultRules(config?.hard_deny) ||
    hasNonDefaultRules(config?.environment)

  if (!hasCustomRules) {
    root.render(
      React.createElement(
        RenderOnceAndExit,
        null,
        React.createElement(
          Text,
          null,
          'No custom auto mode rules found.\n\n' +
            'Add rules to your settings file under autoMode.{allow, soft_deny, hard_deny, environment}.\n' +
            'Run `claude auto-mode defaults` to see the default rules for reference.',
        ),
      ),
    )
    await root.waitUntilExit()
    return
  }

  const model = options.model
    ? parseUserSpecifiedModel(options.model)
    : getMainLoopModel()

  const defaults = getDefaultExternalAutoModeRules()
  const classifierPrompt = buildDefaultExternalSystemPrompt()

  const userRulesSummary =
    formatRulesForCritique('allow', config?.allow ?? [], defaults.allow) +
    formatRulesForCritique(
      'soft_deny',
      config?.soft_deny ?? [],
      defaults.soft_deny,
    ) +
    formatRulesForCritique(
      'hard_deny',
      config?.hard_deny ?? [],
      defaults.hard_deny,
    ) +
    formatRulesForCritique(
      'environment',
      config?.environment ?? [],
      defaults.environment,
    )

  root.render(
    React.createElement(Text, null, 'Analyzing your auto mode rules…', '\n\n'),
  )

  let critique: string
  try {
    const response = await sideQuery({
      querySource: 'auto_mode_critique',
      model,
      system: CRITIQUE_SYSTEM_PROMPT,
      skipSystemPromptPrefix: true,
      max_tokens: 4096,
      messages: [
        {
          role: 'user',
          content:
            'Here is the full classifier system prompt that the auto mode classifier receives:\n\n' +
            '<classifier_system_prompt>\n' +
            classifierPrompt +
            '\n</classifier_system_prompt>\n\n' +
            "Here are the user's custom rules (each section header notes whether they replace or extend the defaults):\n\n" +
            userRulesSummary +
            '\nPlease critique these custom rules.',
        },
      ],
    })
    const textBlock = response.content.find(block => block.type === 'text')
    critique =
      textBlock?.type === 'text'
        ? textBlock.text
        : 'No critique was generated. Please try again.'
  } catch (error) {
    logFeatureBad(
      'cli_auto_mode_critique',
      'cli_auto_mode_critique_query_failed',
    )
    root.unmount()
    return cliError('Failed to analyze rules: ' + errorMessage(error))
  }

  logFeatureOk('cli_auto_mode_critique')
  root.render(
    React.createElement(
      RenderOnceAndExit,
      null,
      React.createElement(Text, null, critique),
    ),
  )
  await root.waitUntilExit()
}

/** Whether a list has entries other than "$defaults". */
function hasNonDefaultRules(rules: string[] | undefined): boolean {
  return (rules ?? []).some(rule => rule !== AUTO_MODE_DEFAULTS_TOKEN)
}

function formatRulesForCritique(
  section: string,
  userRules: string[],
  defaultRules: string[],
): string {
  const customRules = userRules.filter(
    rule => rule !== AUTO_MODE_DEFAULTS_TOKEN,
  )
  if (customRules.length === 0) return ''
  const keepsDefaults = userRules.length !== customRules.length
  const customLines = customRules.map(r => '- ' + r).join('\n')
  const defaultLines = defaultRules.map(r => '- ' + r).join('\n')
  return (
    '## ' +
    section +
    (keepsDefaults
      ? ' (custom rules added alongside the defaults)\n'
      : ' (custom rules replacing defaults)\n') +
    'Custom:\n' +
    customLines +
    '\n\n' +
    (keepsDefaults
      ? 'Defaults also in effect:\n'
      : 'Defaults being replaced:\n') +
    defaultLines +
    '\n\n'
  )
}
