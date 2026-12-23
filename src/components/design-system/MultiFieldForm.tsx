import figures from 'figures'
import React, { useState } from 'react'
import { stringWidth } from '../../ink/stringWidth.js'
import { Box, Text } from '../../ink.js'
import {
  useKeybinding,
  useKeybindings,
} from '../../keybindings/useKeybinding.js'
import TextInput from '../TextInput.js'
import { Byline } from './Byline.js'
import { Dialog } from './Dialog.js'
import { ErrorText } from './ErrorText.js'
import { KeyboardShortcutHint } from './KeyboardShortcutHint.js'

type Hint = (
  value: string,
  values: Record<string, string>,
) => string | undefined

export type FormField =
  | {
      type: 'text'
      key: string
      label: string
      placeholder?: string
      mask?: string
      required?: boolean
      hint?: Hint
      validate?: (
        value: string,
        values: Record<string, string>,
      ) => string | null
    }
  | {
      type: 'select'
      key: string
      label: string
      options: { value: string; label: string }[]
      hint?: Hint
    }

type Props = {
  title: string
  subtitle?: string
  fields: FormField[]
  values: Record<string, string>
  onChange: (key: string, value: string) => void
  onSubmit: () => void
  onCancel: () => void
  submitLabel?: string
}

export function MultiFieldForm({
  title,
  subtitle,
  fields,
  values,
  onChange,
  onSubmit,
  onCancel,
  submitLabel = 'Save',
}: Props): React.ReactNode {
  // One row per field, plus the submit row.
  const rowCount = fields.length + 1
  const [focusedIndex, setFocusedIndex] = useState(0)
  const [cursorOffset, setCursorOffset] = useState(() => {
    const first = fields[0]
    return first?.type === 'text' ? (values[first.key] ?? '').length : 0
  })
  const focusedField =
    focusedIndex < fields.length ? fields[focusedIndex] : null
  const isTextFocused = focusedField?.type === 'text'
  const labelWidth = Math.max(
    ...fields.map(field => stringWidth(field.label)),
  )

  function errorFor(field: FormField): string | null {
    if (field.type !== 'text') return null
    const value = values[field.key] ?? ''
    if (field.required && value.trim() === '') {
      return `${field.label} is required`
    }
    return field.validate ? field.validate(value, values) : null
  }

  const firstError = fields.map(errorFor).find(error => error !== null)

  function moveFocus(index: number): void {
    const next = Math.max(0, Math.min(rowCount - 1, index))
    if (next === focusedIndex) return
    setFocusedIndex(next)
    const field = fields[next]
    if (field?.type === 'text') {
      setCursorOffset((values[field.key] ?? '').length)
    }
  }

  function submit(): void {
    if (firstError) return
    onSubmit()
  }

  function cycleOption(delta: number): void {
    if (focusedField?.type !== 'select') return
    const options = focusedField.options
    const value = values[focusedField.key] ?? options[0]?.value ?? ''
    const index = options.findIndex(option => option.value === value)
    const next = options[(index + delta + options.length) % options.length]
    if (next) onChange(focusedField.key, next.value)
  }

  useKeybindings(
    {
      'select:previous': () => moveFocus(focusedIndex - 1),
      'select:next': () => moveFocus(focusedIndex + 1),
      'select:accept': () => {
        if (focusedIndex === rowCount - 1) submit()
        else moveFocus(focusedIndex + 1)
      },
      'select:cancel': onCancel,
    },
    { context: 'Select', isActive: !isTextFocused },
  )
  // Use Settings context so 'n' key doesn't cancel (allows typing 'n' in input).
  // isCancelActive={false} on Dialog keeps its own confirm:no out of the way.
  useKeybinding('confirm:no', onCancel, { context: 'Settings' })
  useKeybindings(
    {
      'tabs:previous': () => cycleOption(-1),
      'tabs:next': () => cycleOption(1),
    },
    { context: 'Tabs', isActive: focusedField?.type === 'select' },
  )

  const focusedValue = focusedField ? (values[focusedField.key] ?? '') : ''
  const error =
    focusedField?.type === 'text' && focusedField.validate
      ? focusedField.validate(focusedValue, values)
      : null
  const hint =
    !error && focusedField?.hint
      ? focusedField.hint(focusedValue, values)
      : undefined

  return (
    <Dialog
      title={title}
      subtitle={subtitle}
      onCancel={onCancel}
      hideInputGuide
      isCancelActive={false}
    >
      <Box flexDirection="column">
        {fields.map((field, index) => {
          const isFocused = index === focusedIndex
          const value = values[field.key] ?? ''
          return (
            <FormFieldRow
              key={field.key}
              field={field}
              value={value}
              isFocused={isFocused}
              labelWidth={labelWidth}
              cursor={cursorOffset}
              setCursor={setCursorOffset}
              onChange={next => onChange(field.key, next)}
              onCancel={onCancel}
              onUp={() => moveFocus(index - 1)}
              onDown={() => moveFocus(index + 1)}
              onEnter={() => {
                if (index === fields.length - 1) submit()
                else moveFocus(index + 1)
              }}
            />
          )
        })}
        <Box marginTop={1}>
          <Text color={focusedIndex === rowCount - 1 ? 'suggestion' : undefined}>
            {focusedIndex === rowCount - 1 ? figures.pointer : ' '}{' '}
          </Text>
          <Text bold={focusedIndex === rowCount - 1} dimColor={!!firstError}>
            {submitLabel}
          </Text>
          {firstError && focusedIndex === rowCount - 1 && (
            <Text color="error"> · {firstError}</Text>
          )}
        </Box>
        <Box marginTop={1} minHeight={1}>
          {error ? (
            <ErrorText error={error} />
          ) : hint ? (
            <Text dimColor>{hint}</Text>
          ) : (
            <Text> </Text>
          )}
        </Box>
        <Box marginTop={1}>
          <Text dimColor>
            <Byline>
              <KeyboardShortcutHint chord={['up', 'down']} action="move" />
              {focusedField?.type === 'select' && (
                <KeyboardShortcutHint
                  chord={['left', 'right']}
                  action="change"
                />
              )}
              <KeyboardShortcutHint chord="enter" action="continue" />
              <KeyboardShortcutHint chord="escape" action="cancel" />
            </Byline>
          </Text>
        </Box>
      </Box>
    </Dialog>
  )
}

type FormFieldRowProps = {
  field: FormField
  value: string
  isFocused: boolean
  labelWidth: number
  cursor: number
  setCursor: (offset: number) => void
  onChange: (value: string) => void
  onCancel: () => void
  onUp: () => void
  onDown: () => void
  onEnter: () => void
}

function FormFieldRow({
  field,
  value,
  isFocused,
  labelWidth,
  cursor,
  setCursor,
  onChange,
  onCancel,
  onUp,
  onDown,
  onEnter,
}: FormFieldRowProps): React.ReactNode {
  const padding = ' '.repeat(
    Math.max(0, labelWidth - stringWidth(field.label)),
  )
  const isMissing =
    field.type === 'text' && field.required && value.trim() === ''
  const pointer = (
    <Text color={isFocused ? 'suggestion' : undefined}>
      {isFocused ? figures.pointer : ' '}{' '}
    </Text>
  )
  const label = (
    <Text dimColor={!isFocused}>
      {field.label}
      {isMissing ? <Text color="error">*</Text> : ' '}
      {padding}{' '}
    </Text>
  )

  if (field.type === 'select') {
    const selected =
      field.options.find(option => option.value === value) ?? field.options[0]
    return (
      <Box>
        {pointer}
        {label}
        {isFocused ? (
          <Text>
            <Text dimColor>{figures.triangleLeft} </Text>
            {selected?.label ?? value}
            <Text dimColor> {figures.triangleRight}</Text>
          </Text>
        ) : (
          <Text>{selected?.label ?? value}</Text>
        )}
      </Box>
    )
  }

  return (
    <Box>
      {pointer}
      {label}
      {isFocused ? (
        <TextInput
          value={value}
          onChange={onChange}
          onSubmit={() => onEnter()}
          onExit={onCancel}
          onHistoryUp={onUp}
          onHistoryDown={onDown}
          placeholder={field.placeholder}
          mask={field.mask}
          columns={60}
          cursorOffset={cursor}
          onChangeCursorOffset={setCursor}
          disableCursorMovementForUpDownKeys
          disableEscapeDoublePress
          focus
          showCursor
        />
      ) : value ? (
        <Text>
          {field.mask
            ? field.mask.repeat(Math.min(stringWidth(value), 60))
            : value}
        </Text>
      ) : (
        <Text dimColor>{field.placeholder ?? ''}</Text>
      )}
    </Box>
  )
}
