import * as React from 'react'
import { useState } from 'react'
import type { CommandResultDisplay } from '../../commands.js'
import { Pane } from '../../components/design-system/Pane.js'
import { ThemeEditor } from '../../components/ThemeEditor.js'
import { ThemePicker } from '../../components/ThemePicker.js'
import { useCustomThemes, useTheme } from '../../ink.js'
import type { LocalJSXCommandCall } from '../../types/command.js'
import {
  type CustomTheme,
  getCustomThemeSlug,
  toCustomThemeSetting,
} from '../../utils/customThemes.js'

type Props = {
  onDone: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
}

type Screen = { kind: 'picker' } | { kind: 'editor'; initial?: CustomTheme }

function ThemePickerCommand({ onDone }: Props): React.ReactNode {
  const [currentTheme, setTheme] = useTheme()
  const { customThemes } = useCustomThemes()
  const [screen, setScreen] = useState<Screen>({ kind: 'picker' })

  if (screen.kind === 'editor') {
    return (
      <ThemeEditor
        initial={screen.initial}
        defaultBase={currentTheme}
        onDone={theme => {
          setTheme(toCustomThemeSetting(theme.slug))
          onDone(`Using custom theme "${theme.name}"`)
        }}
        onCancel={() => setScreen({ kind: 'picker' })}
      />
    )
  }

  return (
    <Pane color="permission">
      <ThemePicker
        onThemeSelect={setting => {
          setTheme(setting)
          onDone(
            getCustomThemeSlug(setting)
              ? `Using custom theme "${customThemes.find(t => toCustomThemeSetting(t.slug) === setting)?.name ?? setting}"`
              : `Theme set to ${setting}`,
          )
        }}
        onCustomTheme={initial => setScreen({ kind: 'editor', initial })}
        onCancel={() => {
          onDone('Theme picker dismissed', { display: 'system' })
        }}
        skipExitHandling={true}
      />
    </Pane>
  )
}

export const call: LocalJSXCommandCall = async (onDone, _context) => {
  return <ThemePickerCommand onDone={onDone} />
}
