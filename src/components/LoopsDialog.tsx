import figures from 'figures'
import React, { useState } from 'react'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import type { KeyboardEvent } from '../ink/events/keyboard-event.js'
import { Box, Text } from '../ink.js'
import { useKeybindings } from '../keybindings/useKeybinding.js'
import { Byline } from './design-system/Byline.js'
import { Dialog } from './design-system/Dialog.js'
import { EmptyState } from './design-system/EmptyState.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { ListItem } from './design-system/ListItem.js'
import TextInput from './TextInput.js'

export type LoopEntry =
  | {
      kind: 'cron'
      id: string
      cron: string
      /** Human-readable cadence (cronToHuman). */
      human: string
      prompt: string
    }
  | { kind: 'stophook'; id: string; condition: string }

export type NewLoop =
  | { kind: 'cron'; interval: string; prompt: string }
  | { kind: 'stophook'; condition: string }

type Props = {
  loops: LoopEntry[]
  onDelete: (loop: LoopEntry) => void
  onCreate: (loop: NewLoop) => void
  onCancel: () => void
}

type View = 'list' | 'create'
type Mode = 'every' | 'until'
type Field = 'interval' | 'text'

const MAX_ITEM_TEXT_LENGTH = 50

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

export function LoopsDialog({
  loops,
  onDelete,
  onCreate,
  onCancel,
}: Props): React.ReactNode {
  const [view, setView] = useState<View>('list')
  const [selected, setSelected] = useState(0)
  const [mode, setMode] = useState<Mode>('every')
  const [interval, setIntervalValue] = useState('10m')
  const [intervalCursor, setIntervalCursor] = useState(3)
  const [text, setText] = useState('')
  const [textCursor, setTextCursor] = useState(0)
  const [field, setField] = useState<Field>(
    mode === 'every' ? 'interval' : 'text',
  )
  const { columns } = useTerminalSize()

  useKeybindings(
    {
      'select:previous': () =>
        setSelected(i => (loops.length ? Math.max(0, i - 1) : 0)),
      'select:next': () =>
        setSelected(i =>
          loops.length ? Math.min(loops.length - 1, i + 1) : 0,
        ),
    },
    { context: 'Select', isActive: view === 'list' },
  )

  const handleListKeyDown = (e: KeyboardEvent): void => {
    if (view !== 'list') return
    if (e.key === 'escape') {
      e.preventDefault()
      onCancel()
      return
    }
    if (e.key === 'd' && loops[selected]) {
      e.preventDefault()
      onDelete(loops[selected])
      setSelected(i => Math.max(0, Math.min(i, loops.length - 2)))
      return
    }
    if (e.key === 'n') {
      e.preventDefault()
      setView('create')
      setField(mode === 'every' ? 'interval' : 'text')
    }
  }

  const toggleMode = (): void => {
    const next: Mode = mode === 'every' ? 'until' : 'every'
    setMode(next)
    setField(next === 'every' ? 'interval' : 'text')
  }

  const handleCreateKeyDown = (e: KeyboardEvent): void => {
    if (view !== 'create') return
    if (e.key === 'escape') {
      e.preventDefault()
      setView('list')
      return
    }
    if (e.key === 'tab') {
      e.preventDefault()
      toggleMode()
      return
    }
    // ←/→ at either end of the focused input switch the mode.
    const cursor = field === 'interval' ? intervalCursor : textCursor
    const length = field === 'interval' ? interval.length : text.length
    if (
      (e.key === 'left' && cursor === 0) ||
      (e.key === 'right' && cursor >= length)
    ) {
      e.preventDefault()
      toggleMode()
      return
    }
    if (mode === 'every' && (e.key === 'down' || e.key === 'up')) {
      e.preventDefault()
      setField(f => (f === 'interval' ? 'text' : 'interval'))
    }
  }

  function handleSubmit(): void {
    const value = text.trim()
    if (mode === 'every') {
      if (!interval.trim() || !value) return
      onCreate({ kind: 'cron', interval: interval.trim(), prompt: value })
    } else {
      if (!value) return
      onCreate({ kind: 'stophook', condition: value })
    }
  }

  function renderListGuide(): React.ReactNode {
    return (
      <Byline>
        {loops.length > 0 && (
          <KeyboardShortcutHint chord={['up', 'down']} action="select" />
        )}
        {loops.length > 0 && (
          <KeyboardShortcutHint chord="d" action="delete" />
        )}
        <KeyboardShortcutHint chord="n" action="new" />
        <KeyboardShortcutHint chord="escape" action="close" />
      </Byline>
    )
  }

  function renderCreateGuide(): React.ReactNode {
    return (
      <Byline>
        <KeyboardShortcutHint chord="tab" action="switch mode" />
        {mode === 'every' && (
          <KeyboardShortcutHint chord={['up', 'down']} action="next field" />
        )}
        <KeyboardShortcutHint chord="enter" action="create" />
        <KeyboardShortcutHint chord="escape" action="back" />
      </Byline>
    )
  }

  const createBody = (
    <Box flexDirection="column" marginTop={1}>
      <Text>
        <Text dimColor={mode !== 'every'}>
          {mode === 'every' ? figures.radioOn : figures.radioOff} every
        </Text>
        <Text dimColor>{'  '}</Text>
        <Text dimColor={mode !== 'until'}>
          {mode === 'until' ? figures.radioOn : figures.radioOff} until
        </Text>
      </Text>
      {mode === 'every' && (
        <Box flexDirection="row" gap={1} marginTop={1}>
          <Text dimColor={field !== 'interval'}>{'Interval >'}</Text>
          <TextInput
            value={interval}
            onChange={setIntervalValue}
            onSubmit={() => setField('text')}
            focus={field === 'interval'}
            showCursor={field === 'interval'}
            multiline={false}
            columns={12}
            cursorOffset={intervalCursor}
            onChangeCursorOffset={setIntervalCursor}
            placeholder="10m"
            disableEscapeDoublePress
          />
        </Box>
      )}
      <Box flexDirection="row" gap={1} marginTop={1}>
        <Text dimColor={mode === 'every' && field !== 'text'}>
          {mode === 'every' ? 'Prompt   >' : 'Condition>'}
        </Text>
        <TextInput
          value={text}
          onChange={setText}
          onSubmit={handleSubmit}
          focus={mode === 'until' || field === 'text'}
          showCursor={mode === 'until' || field === 'text'}
          multiline={false}
          columns={columns - 16}
          cursorOffset={textCursor}
          onChangeCursorOffset={setTextCursor}
          placeholder={
            mode === 'every'
              ? 'e.g. /babysit-prs'
              : 'e.g. tests pass and PR is merged'
          }
          disableEscapeDoublePress
        />
      </Box>
    </Box>
  )

  const listBody = (
    <Box flexDirection="column" marginTop={1}>
      {loops.length === 0 ? (
        <EmptyState>No active loops</EmptyState>
      ) : (
        loops.map((loop, index) => (
          <LoopRow key={loop.id} loop={loop} focused={index === selected} />
        ))
      )}
    </Box>
  )

  return (
    <Box
      flexDirection="column"
      tabIndex={0}
      autoFocus
      onKeyDown={view === 'list' ? handleListKeyDown : handleCreateKeyDown}
    >
      <Dialog
        title={view === 'list' ? 'Loops' : 'New loop'}
        subtitle={
          view === 'list'
            ? 'Recurring crons and stop-hooks active for this session'
            : undefined
        }
        color="permission"
        onCancel={view === 'list' ? onCancel : () => setView('list')}
        isCancelActive={false}
        inputGuide={view === 'list' ? renderListGuide : renderCreateGuide}
      >
        {view === 'list' ? listBody : createBody}
      </Dialog>
    </Box>
  )
}

function LoopRow({
  loop,
  focused,
}: {
  loop: LoopEntry
  focused: boolean
}): React.ReactNode {
  if (loop.kind === 'cron') {
    return (
      <ListItem isFocused={focused}>
        <Text>
          <Text bold>{loop.human}</Text>
          <Text dimColor> · </Text>
          {truncate(loop.prompt, MAX_ITEM_TEXT_LENGTH)}
          <Text dimColor> · {loop.id}</Text>
        </Text>
      </ListItem>
    )
  }
  return (
    <ListItem isFocused={focused}>
      <Text>
        until <Text bold>{truncate(loop.condition, MAX_ITEM_TEXT_LENGTH)}</Text>
        <Text dimColor> · stop-hook</Text>
      </Text>
    </ListItem>
  )
}
