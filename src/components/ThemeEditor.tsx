import omit from 'lodash-es/omit.js'
import { sep } from 'path'
import * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { FULL_BLOCK } from '../constants/figures.js'
import type { Color } from '../ink/styles.js'
import { Box, Text, useCustomThemes, useTheme } from '../ink.js'
import {
  type CustomTheme,
  getCustomThemesDir,
  saveCustomTheme,
  slugifyThemeName,
  toCustomThemeSetting,
} from '../utils/customThemes.js'
import { logForDebugging } from '../utils/debug.js'
import { plural } from '../utils/stringUtils.js'
import {
  getTheme,
  isValidColor,
  type Theme,
  type ThemeName,
} from '../utils/theme.js'
import { Annotation } from './design-system/Annotation.js'
import { Byline } from './design-system/Byline.js'
import { FuzzyPicker } from './design-system/FuzzyPicker.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { Pane } from './design-system/Pane.js'
import TextInput from './TextInput.js'

const SWATCH = FULL_BLOCK + FULL_BLOCK

function Swatch({ value }: { value: string }): React.ReactNode {
  const color = value as Color
  return <Text color={color}>{SWATCH}</Text>
}

type Props = {
  /** Theme to edit. A plugin theme is first forked into a user theme. */
  initial?: CustomTheme
  /** Base theme for a new theme. */
  defaultBase: ThemeName
  onDone: (theme: CustomTheme) => void
  onCancel: () => void
}

/**
 * Creates or edits a custom theme: name it, then pick color tokens and edit
 * their values with a live preview. Every change is written to the themes dir.
 */
export function ThemeEditor({
  initial,
  defaultBase,
  onDone,
  onCancel,
}: Props): React.ReactNode {
  const [, setTheme] = useTheme()
  const { customThemes, reloadCustomThemes, setPreviewOverrides } =
    useCustomThemes()
  const needsFork = initial !== undefined && initial.source !== 'user'
  const [step, setStep] = useState<'name' | 'colors'>(
    initial && !needsFork ? 'colors' : 'name',
  )
  const [name, setName] = useState(initial?.name ?? '')
  const [nameCursor, setNameCursor] = useState(name.length)
  const [slug, setSlug] = useState(needsFork ? '' : (initial?.slug ?? ''))
  const [base] = useState(() => initial?.base ?? defaultBase)
  const preset = getTheme(base)
  const [overrides, setOverrides] = useState(initial?.overrides ?? {})
  const allTokens = useMemo(
    () => Object.keys(preset).sort() as (keyof Theme)[],
    [preset],
  )
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<keyof Theme | null>(null)
  const [draft, setDraft] = useState('')
  const [cursor, setCursor] = useState(0)

  const filtered = useMemo(() => {
    const needle = query.toLowerCase()
    return needle
      ? allTokens.filter(token => token.toLowerCase().includes(needle))
      : allTokens
  }, [allTokens, query])
  const newSlug = slug || uniqueSlug(name, customThemes)
  const overrideCount = Object.keys(overrides).length

  useEffect(() => () => setPreviewOverrides(null), [setPreviewOverrides])

  function resolve(token: keyof Theme): string {
    return overrides[token] ?? preset[token]
  }

  function commit(themeSlug: string, nextOverrides: Partial<Theme>): void {
    setOverrides(nextOverrides)
    setPreviewOverrides(nextOverrides)
    saveCustomTheme({
      slug: themeSlug,
      name: name.trim(),
      base,
      overrides: nextOverrides,
      source: 'user',
    }).catch(error => {
      logForDebugging(`[theme] save ${themeSlug} failed: ${error}`, {
        level: 'warn',
      })
    })
  }

  function startEditing(token: keyof Theme): void {
    const value = resolve(token)
    setDraft(value)
    setCursor(value.length)
    setEditing(token)
  }

  function confirmEdit(): void {
    if (editing === null || !isValidColor(draft)) return
    commit(
      slug,
      draft === preset[editing]
        ? omit(overrides, editing)
        : { ...overrides, [editing]: draft },
    )
    setEditing(null)
  }

  function cancelEdit(): void {
    setPreviewOverrides(overrides)
    setEditing(null)
  }

  function resetToken(token: keyof Theme): void {
    if (!(token in overrides)) return
    commit(slug, omit(overrides, token))
  }

  function updateDraft(value: string): void {
    setDraft(value)
    if (editing && isValidColor(value)) {
      setPreviewOverrides({ ...overrides, [editing]: value })
    }
  }

  if (step === 'name') {
    const trimmedName = name.trim()
    const valid = trimmedName.length > 0
    const title =
      needsFork && initial
        ? `Fork ${initial.name} to your themes`
        : 'New custom theme'
    return (
      <Pane color="permission">
        <Box flexDirection="column" gap={1}>
          <Text bold color="permission">
            {title}
          </Text>
          <Box flexDirection="column">
            <Box>
              <Text>Name: </Text>
              <TextInput
                value={name}
                onChange={setName}
                onSubmit={() => {
                  if (!valid) return
                  setSlug(newSlug)
                  setName(trimmedName)
                  setStep('colors')
                  saveCustomTheme({
                    slug: newSlug,
                    name: trimmedName,
                    base,
                    overrides,
                    source: 'user',
                  })
                    .then(() => {
                      reloadCustomThemes()
                      setTheme(toCustomThemeSetting(newSlug))
                    })
                    .catch(error => {
                      logForDebugging(
                        `[theme] save ${newSlug} failed: ${error}`,
                        { level: 'warn' },
                      )
                    })
                }}
                onExit={onCancel}
                placeholder="my-theme"
                columns={40}
                cursorOffset={nameCursor}
                onChangeCursorOffset={setNameCursor}
                disableCursorMovementForUpDownKeys
                disableEscapeDoublePress
                focus
                showCursor
              />
            </Box>
            <Text dimColor>
              based on {base} · saved to {getCustomThemesDir()}
              {sep}
              {newSlug}.json
            </Text>
          </Box>
          <Text dimColor>
            <Byline>
              {valid && (
                <KeyboardShortcutHint chord="enter" action="continue" />
              )}
              <KeyboardShortcutHint chord="escape" action="cancel" />
            </Byline>
          </Text>
        </Box>
      </Pane>
    )
  }

  if (editing !== null) {
    const valid = isValidColor(draft)
    return (
      <Pane color="permission">
        <Box flexDirection="column" gap={1}>
          <Text bold color="permission">
            {name}
          </Text>
          <Box flexDirection="column">
            <Box>
              <Swatch value={valid ? draft : preset[editing]} />
              <Text> </Text>
              <Text bold>{editing}</Text>
            </Box>
            <Text dimColor>preset: {preset[editing]}</Text>
          </Box>
          <Box>
            <Text>Value: </Text>
            <TextInput
              value={draft}
              onChange={updateDraft}
              onSubmit={confirmEdit}
              onExit={cancelEdit}
              placeholder="rgb(r,g,b) · #rrggbb · ansi:red"
              columns={40}
              cursorOffset={cursor}
              onChangeCursorOffset={setCursor}
              disableCursorMovementForUpDownKeys
              disableEscapeDoublePress
              focus
              showCursor
            />
          </Box>
          <Text dimColor>
            {valid ? (
              <Byline>
                <KeyboardShortcutHint chord="enter" action="save" />
                <KeyboardShortcutHint chord="escape" action="cancel" />
              </Byline>
            ) : (
              'Accepts rgb(r,g,b), #rrggbb, ansi256(n), or ansi:name'
            )}
          </Text>
        </Box>
      </Pane>
    )
  }

  return (
    <FuzzyPicker
      title={`${name} · based on ${base}`}
      placeholder="Filter color tokens…"
      items={filtered}
      getKey={token => token}
      initialQuery={query}
      onQueryChange={setQuery}
      onSelect={startEditing}
      onTab={{
        action: 'reset',
        handler: token => {
          if (token) resetToken(token)
        },
      }}
      onCancel={() => {
        setPreviewOverrides(null)
        onDone({ slug, name, base, overrides, source: 'user' })
      }}
      selectAction="edit"
      cancelAction="done"
      matchLabel={
        overrideCount > 0
          ? `${overrideCount} ${plural(overrideCount, 'color')} customized · ${slug}.json`
          : `editing ${slug}.json`
      }
      renderItem={(token, isFocused) => {
        const customized = overrides[token] !== undefined
        return (
          <Box>
            <Swatch value={resolve(token)} />
            <Text> </Text>
            <Text color={isFocused ? 'suggestion' : undefined}>{token}</Text>
            <Annotation when={customized}>custom</Annotation>
          </Box>
        )
      }}
      renderPreview={token => (
        <Box flexDirection="column">
          <Text>
            current: <Swatch value={resolve(token)} /> {resolve(token)}
          </Text>
          {overrides[token] !== undefined && (
            <Text dimColor>
              preset: <Swatch value={preset[token]} /> {preset[token]}
            </Text>
          )}
        </Box>
      )}
      emptyMessage={query => `No color named "${query}"`}
    />
  )
}

/** A slug for `name` that no existing theme uses yet. */
function uniqueSlug(name: string, themes: readonly CustomTheme[]): string {
  const slug = slugifyThemeName(name)
  if (!themes.some(theme => theme.slug === slug)) return slug
  for (let i = 2; ; i++) {
    const candidate = `${slug}-${i}`
    if (!themes.some(theme => theme.slug === candidate)) return candidate
  }
}
