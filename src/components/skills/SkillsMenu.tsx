import figures from 'figures'
import * as React from 'react'
import { useMemo, useState } from 'react'
import {
  type Command,
  type CommandBase,
  type CommandResultDisplay,
  getCommandName,
  type PromptCommand,
} from '../../commands.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import { clamp } from '../../ink/layout/geometry.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js'
import { estimateSkillFrontmatterTokens } from '../../skills/loadSkillsDir.js'
import { formatTokens } from '../../utils/format.js'
import { getSettingSourceName } from '../../utils/settings/constants.js'
import { getSettingsForSource } from '../../utils/settings/settings.js'
import { plural } from '../../utils/stringUtils.js'
import { Dialog } from '../design-system/Dialog.js'
import { EmptyState } from '../design-system/EmptyState.js'
import {
  ScrollableList,
  useIsListItemFocused,
} from '../design-system/ScrollableList.js'

// Skills are always PromptCommands with CommandBase properties
type SkillCommand = CommandBase & PromptCommand

/** Per-skill override states (settings `skillOverrides`). */
const SKILL_OVERRIDE_STATES = [
  'on',
  'name-only',
  'user-invocable-only',
  'off',
] as const
type SkillOverrideState = (typeof SKILL_OVERRIDE_STATES)[number]

const STATE_DISPLAY: Record<
  SkillOverrideState,
  {
    glyph: string
    label: string
    color?: 'success' | 'warning' | 'error'
  }
> = {
  on: { glyph: figures.tick, label: 'on', color: 'success' },
  'name-only': { glyph: figures.bullet, label: 'name-only' },
  'user-invocable-only': {
    glyph: figures.circle,
    label: 'user-only',
    color: 'warning',
  },
  off: { glyph: figures.cross, label: 'off', color: 'error' },
}

type LockedOverride = {
  value: SkillOverrideState
  source: 'policy' | 'flag' | 'author' | 'plugin'
}

type Props = {
  onExit: (
    result?: string,
    options?: { display?: CommandResultDisplay; nextInput?: string },
  ) => void
  commands: Command[]
}

/**
 * A state the user can't change here: policy / flag settings, the skill's
 * own disableModelInvocation, or a plugin skill.
 */
function getLockedOverride(
  skill: SkillCommand,
  name: string,
): LockedOverride | undefined {
  const policy = getSettingsForSource('policySettings')?.skillOverrides?.[name]
  if (policy) return { value: policy, source: 'policy' }
  const flag = getSettingsForSource('flagSettings')?.skillOverrides?.[name]
  if (flag) return { value: flag, source: 'flag' }
  if (skill.disableModelInvocation) {
    return { value: 'user-invocable-only', source: 'author' }
  }
  if (skill.source === 'plugin') return { value: 'on', source: 'plugin' }
  return undefined
}

function getProjectOrUserOverride(
  name: string,
): SkillOverrideState | undefined {
  return (
    getSettingsForSource('projectSettings')?.skillOverrides?.[name] ??
    getSettingsForSource('userSettings')?.skillOverrides?.[name]
  )
}

function getSourceLabel(source: SkillCommand['source']): string {
  switch (source) {
    case 'mcp':
    case 'plugin':
      return source
    case 'bundled':
    case 'builtin':
      return 'built-in'
    default:
      return getSettingSourceName(source)
  }
}

export function SkillsMenu({ onExit, commands }: Props): React.ReactNode {
  'use no memo'

  const [sortByTokens, setSortByTokens] = useState(false)
  // Prompt skills from skill dirs, legacy commands, plugins and MCP, sorted
  // by source then name, or by estimated frontmatter tokens (largest first)
  // when sortByTokens is on
  const skills = useMemo(() => {
    const matching = commands.filter(
      (cmd): cmd is SkillCommand =>
        cmd.type === 'prompt' &&
        (cmd.loadedFrom === 'skills' ||
          cmd.loadedFrom === 'commands_DEPRECATED' ||
          cmd.loadedFrom === 'plugin' ||
          cmd.loadedFrom === 'mcp'),
    )
    if (sortByTokens) {
      const tokenCounts = new Map(
        matching.map((cmd): [SkillCommand, number] => [
          cmd,
          estimateSkillFrontmatterTokens(cmd),
        ]),
      )
      return matching.sort(
        (a, b) =>
          (tokenCounts.get(b) ?? 0) - (tokenCounts.get(a) ?? 0) ||
          getCommandName(a).localeCompare(getCommandName(b)),
      )
    }
    return matching.sort(
      (a, b) =>
        String(a.source).localeCompare(String(b.source)) ||
        getCommandName(a).localeCompare(getCommandName(b)),
    )
  }, [commands, sortByTokens])

  const localOverrides = useMemo(
    () => getSettingsForSource('localSettings')?.skillOverrides ?? {},
    [],
  )
  const mergedOverrides = useMemo(() => {
    const overrides = new Map<string, SkillOverrideState>()
    for (const skill of skills) {
      const value = getProjectOrUserOverride(skill.name)
      if (value) overrides.set(skill.name, value)
    }
    return overrides
  }, [skills])
  const lockedOverrides = useMemo(() => {
    const overrides = new Map<SkillCommand, LockedOverride>()
    for (const skill of skills) {
      const locked = getLockedOverride(skill, skill.name)
      if (locked) overrides.set(skill, locked)
    }
    return overrides
  }, [skills])

  // Effective state per skill: locked value, then localSettings, then
  // project / user settings, then "on"
  // The setter has no visible caller in this build
  const [draftStates, setDraftStates] = useState(() => {
    const states: Record<string, SkillOverrideState> = {}
    for (const skill of skills) {
      if (skill.name in states) continue
      states[skill.name] =
        lockedOverrides.get(skill)?.value ??
        localOverrides[skill.name] ??
        mergedOverrides.get(skill.name) ??
        'on'
    }
    return states
  })
  const [focusedSkill, setFocusedSkill] = useState(skills[0])

  const { rows } = useModalOrTerminalSize(useTerminalSize())
  const visibleCount = clamp(rows - 10, 4, skills.length)

  // Toggling and saving overrides are not visible in this build: space does
  // nothing. Enter puts the focused skill in the prompt.
  const handleToggle = () => {
    return
  }
  const handleDone = () => {
    if (focusedSkill) {
      const nextInput =
        focusedSkill.userInvocable !== false
          ? `/${focusedSkill.name} `
          : `use the ${focusedSkill.name} skill `
      onExit(undefined, { display: 'skip', nextInput })
    } else {
      onExit('Skills dialog dismissed', { display: 'system' })
    }
    return
  }

  const cycleKey = useShortcutDisplay('select:accept', 'Settings', 'space')
  const doneKey = useShortcutDisplay('settings:close', 'Settings', 'enter')
  const cancelKey = useShortcutDisplay('confirm:no', 'Settings', 'esc')
  const sortKey = useShortcutDisplay('settings:sortByTokens', 'Settings', 't')

  useKeybindings(
    {
      'select:accept': handleToggle,
      'settings:close': handleDone,
      'settings:sortByTokens': () => setSortByTokens(sort => !sort),
      'confirm:no': () =>
        onExit('Skills dialog dismissed', { display: 'system' }),
    },
    { context: 'Settings', isActive: skills.length > 0 },
  )

  if (skills.length === 0) {
    return (
      <Dialog
        title="Skills"
        onCancel={() => onExit('Skills dialog dismissed', { display: 'system' })}
        hideInputGuide
      >
        <EmptyState hint="Create skills in .claude/skills/ or ~/.claude/skills/">
          No skills found
        </EmptyState>
      </Dialog>
    )
  }

  return (
    <Dialog
      title="Skills"
      subtitle={`${skills.length} ${plural(skills.length, 'skill')}${sortByTokens ? ' · sorted by tokens' : ''} · ${doneKey} to use, ${sortKey} to sort, ${cancelKey} to close`}
      onCancel={() => onExit('Skills dialog dismissed', { display: 'system' })}
      hideInputGuide
    >
      <ScrollableList
        key={sortByTokens ? 'tok' : 'name'}
        visibleCount={visibleCount}
        wrap
        overflowHint="count"
        onFocus={i => setFocusedSkill(skills[i])}
      >
        {skills.map(skill => (
          <ScrollableList.Item key={`${skill.name}-${skill.source}`}>
            <SkillRow
              skill={skill}
              lock={lockedOverrides.get(skill)}
              state={
                lockedOverrides.get(skill)?.value ??
                draftStates[skill.name] ??
                'on'
              }
            />
          </ScrollableList.Item>
        ))}
      </ScrollableList>
      {skills.some(skill => skill.source === 'plugin') && (
        <Box marginTop={1}>
          <Text dimColor>Plugin skills are managed via /plugin</Text>
        </Box>
      )}
    </Dialog>
  )
}

function SkillRow({
  skill,
  lock,
  state,
}: {
  skill: SkillCommand
  lock: LockedOverride | undefined
  state: SkillOverrideState
}): React.ReactNode {
  const isFocused = useIsListItemFocused()
  const display = STATE_DISPLAY[state]
  const tokens = `~${formatTokens(estimateSkillFrontmatterTokens(skill))} tok`

  return (
    <Box>
      {lock ? (
        <Text dimColor>{'\u{1F512} ' + display.label.padEnd(9)}</Text>
      ) : (
        <Text color={display.color}>
          {display.glyph} {display.label.padEnd(9)}
        </Text>
      )}
      <Text>{'  '}</Text>
      <Text color={isFocused ? 'suggestion' : undefined}>{skill.name}</Text>
      <Text dimColor>
        {' '}
        · {getSourceLabel(skill.source)} · {tokens}
        {lock ? ` · locked by ${lock.source}` : ''}
      </Text>
    </Box>
  )
}
