import figures from 'figures'
import * as React from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'
import {
  clearCommandMemoizationCaches,
  type Command,
  type CommandBase,
  type CommandResultDisplay,
  getCommandName,
  type PromptCommand,
} from '../../commands.js'
import { useModalOrTerminalSize } from '../../context/modalContext.js'
import { useExitOnCtrlCDWithKeybindings } from '../../hooks/useExitOnCtrlCDWithKeybindings.js'
import { useSearchInput } from '../../hooks/useSearchInput.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import type { PasteEvent } from '../../ink/events/paste-event.js'
import { clamp } from '../../ink/layout/geometry.js'
import { Box, Text, useTerminalFocus } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import { useShortcutDisplay } from '../../keybindings/useShortcutDisplay.js'
import { estimateSkillFrontmatterTokens } from '../../skills/loadSkillsDir.js'
import { formatTokenEstimate } from '../../utils/format.js'
import { getSettingSourceName } from '../../utils/settings/constants.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'
import { plural } from '../../utils/stringUtils.js'
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js'
import { Dialog } from '../design-system/Dialog.js'
import { EmptyState } from '../design-system/EmptyState.js'
import {
  ScrollableList,
  useIsListItemFocused,
} from '../design-system/ScrollableList.js'
import { SearchBox } from '../SearchBox.js'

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
  /** For the token estimate shown per skill (main loop model) */
  bytesPerToken: number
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

export function SkillsMenu({
  onExit,
  commands,
  bytesPerToken,
}: Props): React.ReactNode {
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

  // Type-to-filter: while searching, keys go to the search box and the list is
  // disabled. The ref lets the event handlers see the mode as soon as it
  // changes.
  const isTerminalFocused = useTerminalFocus()
  const [isSearching, setIsSearching] = useState(false)
  const isSearchingRef = useRef(isSearching)
  const { query, setQuery, cursorOffset, handleKeyDown, handlePaste } =
    useSearchInput({
      isActive: isSearching,
      onExit: () => {
        isSearchingRef.current = false
        setIsSearching(false)
      },
      passthroughCtrlKeys: ['c', 'd'],
    })
  useExitOnCtrlCDWithKeybindings()
  // Lowercase substring match on name, description or source label
  const filteredSkills = useMemo(() => {
    if (!query) return skills
    const needle = query.toLowerCase()
    return skills.filter(
      skill =>
        skill.name.toLowerCase().includes(needle) ||
        (skill.description ?? '').toLowerCase().includes(needle) ||
        getSourceLabel(skill.source).toLowerCase().includes(needle),
    )
  }, [skills, query])

  const { rows } = useModalOrTerminalSize(useTerminalSize())
  const visibleCount = clamp(rows - 13, 4, filteredSkills.length)

  // Space cycles the focused skill's drafted state, unless it is locked
  const handleToggle = () => {
    const skill = focusedSkill
    if (!skill || !filteredSkills.includes(skill)) return
    if (lockedOverrides.has(skill)) return
    setDraftStates(prev => {
      const current = prev[skill.name] ?? 'on'
      const next =
        SKILL_OVERRIDE_STATES[
          (SKILL_OVERRIDE_STATES.indexOf(current) + 1) %
            SKILL_OVERRIDE_STATES.length
        ]
      return { ...prev, [skill.name]: next }
    })
  }
  // Enter saves the drafts to localSettings: a draft equal to the inherited
  // value removes the local entry, and only entries that differ from the
  // current local value are written
  const handleDone = () => {
    const lockedNames = new Set(
      Array.from(lockedOverrides.keys(), skill => skill.name),
    )
    const seen = new Set(lockedNames)
    const updates: Record<string, SkillOverrideState | undefined> = {}
    let writeCount = 0
    let changedCount = 0
    for (const skill of skills) {
      if (seen.has(skill.name)) continue
      seen.add(skill.name)
      const draft = draftStates[skill.name] ?? 'on'
      const inherited = mergedOverrides.get(skill.name) ?? 'on'
      const effective = localOverrides[skill.name] ?? inherited
      const value = draft === inherited ? undefined : draft
      if (value !== localOverrides[skill.name]) {
        updates[skill.name] = value
        writeCount++
      }
      if (draft !== effective) changedCount++
    }
    if (writeCount > 0) {
      const { error } = updateSettingsForSource('localSettings', {
        skillOverrides: updates,
      })
      if (error) {
        onExit(`Failed to save skill overrides: ${error.message}`, {
          display: 'system',
        })
        return
      }
      clearCommandMemoizationCaches()
    }
    onExit(
      changedCount > 0
        ? `Updated ${changedCount} skill ${plural(changedCount, 'override')}`
        : 'No changes',
      { display: 'system' },
    )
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
    },
    { context: 'Settings', isActive: !isSearching && filteredSkills.length > 0 },
  )
  useKeybindings(
    {
      'confirm:no': () =>
        onExit('Skills dialog dismissed', { display: 'system' }),
    },
    { context: 'Settings', isActive: !isSearching },
  )

  // Outside search mode, typing a printable character (a leading "/" is
  // dropped) or backspace over a query starts searching
  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (isSearchingRef.current) {
        handleKeyDown(e)
        return
      }
      if (e.ctrl || e.meta) return
      if (e.name === 'backspace') {
        if (query) {
          e.preventDefault()
          isSearchingRef.current = true
          setIsSearching(true)
          setQuery(query.slice(0, -1))
        }
        return
      }
      if (e.name.length > 1 && e.name !== 'number') return
      if (e.key.length >= 1 && e.key !== ' ') {
        e.preventDefault()
        isSearchingRef.current = true
        setIsSearching(true)
        const text = e.key.startsWith('/') ? e.key.slice(1) : e.key
        setQuery(query + text)
      }
    },
    [handleKeyDown, setQuery, query],
  )
  // Outside search mode, a paste starts searching with its first line
  const onPaste = useCallback(
    (e: PasteEvent) => {
      if (isSearchingRef.current) {
        handlePaste(e)
        return
      }
      const firstLine = e.text.split(/\r\n|\r|\n/, 2)[0] ?? ''
      if (firstLine.length === 0) return
      e.preventDefault()
      isSearchingRef.current = true
      setIsSearching(true)
      const text = firstLine.startsWith('/') ? firstLine.slice(1) : firstLine
      setQuery(query + text)
    },
    [handlePaste, setQuery, query],
  )

  if (skills.length === 0) {
    return (
      <Dialog
        title="Skills"
        onCancel={() => onExit('Skills dialog dismissed', { display: 'system' })}
        inputGuide={
          <ConfigurableShortcutHint
            action="confirm:no"
            context="Confirmation"
            fallback="Esc"
            description="close"
          />
        }
      >
        <EmptyState hint="Create skills in .claude/skills/ or ~/.claude/skills/">
          No skills found
        </EmptyState>
      </Dialog>
    )
  }

  const countText = query
    ? `${filteredSkills.length}/${skills.length} ${plural(skills.length, 'skill')}`
    : `${skills.length} ${plural(skills.length, 'skill')}`
  const hintText = isSearching
    ? 'type to filter · ↓/enter to select · esc to clear'
    : filteredSkills.length === 0
      ? `/ to search, ${cancelKey} to cancel`
      : `${cycleKey} to cycle, ${doneKey} to save, / to search, ${sortKey} to sort, ${cancelKey} to cancel`

  return (
    <Dialog
      title="Skills"
      subtitle={`${countText}${sortByTokens ? ' · sorted by tokens' : ''} · ${hintText}`}
      onCancel={() => onExit('Skills dialog dismissed', { display: 'system' })}
      isCancelActive={false}
      hideInputGuide
    >
      <Box
        flexDirection="column"
        tabIndex={0}
        autoFocus
        onKeyDown={onKeyDown}
        onPaste={onPaste}
      >
        <SearchBox
          query={query}
          isFocused={isSearching}
          isTerminalFocused={isTerminalFocused}
          cursorOffset={cursorOffset}
          placeholder="Search skills…"
        />
        {filteredSkills.length === 0 ? (
          <Box marginTop={1}>
            <EmptyState>{`No skills match "${query}"`}</EmptyState>
          </Box>
        ) : (
          <ScrollableList
            key={sortByTokens ? 'tok' : 'name'}
            visibleCount={visibleCount}
            isDisabled={isSearching}
            wrap
            overflowHint="count"
            onFocus={i => setFocusedSkill(filteredSkills[i])}
          >
            {filteredSkills.map(skill => (
              <ScrollableList.Item key={`${skill.name}-${skill.source}`}>
                <SkillRow
                  skill={skill}
                  lock={lockedOverrides.get(skill)}
                  state={
                    lockedOverrides.get(skill)?.value ??
                    draftStates[skill.name] ??
                    'on'
                  }
                  bytesPerToken={bytesPerToken}
                />
              </ScrollableList.Item>
            ))}
          </ScrollableList>
        )}
        {skills.some(skill => skill.source === 'plugin') && (
          <Box marginTop={1}>
            <Text dimColor>Plugin skills are managed via /plugin</Text>
          </Box>
        )}
      </Box>
    </Dialog>
  )
}

function SkillRow({
  skill,
  lock,
  state,
  bytesPerToken,
}: {
  skill: SkillCommand
  lock: LockedOverride | undefined
  state: SkillOverrideState
  bytesPerToken: number
}): React.ReactNode {
  const isFocused = useIsListItemFocused()
  const display = STATE_DISPLAY[state]
  const tokens = `${formatTokenEstimate(estimateSkillFrontmatterTokens(skill, bytesPerToken))} tok`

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
