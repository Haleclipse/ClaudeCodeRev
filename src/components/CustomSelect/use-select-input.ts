import { useMemo } from 'react'
import { useRegisterOverlay } from '../../context/overlayContext.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { useFocus } from '../../ink/hooks/use-focus.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import {
  normalizeFullWidthDigits,
  normalizeFullWidthSpace,
} from '../../utils/stringUtils.js'
import type { OptionWithDescription } from './select.js'
import type { SelectState } from './use-select-state.js'

export type UseSelectProps<T> = {
  /**
   * When disabled, user input is ignored.
   *
   * @default false
   */
  isDisabled?: boolean

  /**
   * When true, prevents selection on Enter or number keys, but allows
   * scrolling.
   * When 'numeric', prevents selection on number keys, but allows Enter (and
   * scrolling).
   *
   * @default false
   */
  readonly disableSelection?: boolean | 'numeric'

  /**
   * Select state.
   */
  state: SelectState<T>

  /**
   * Options.
   */
  options: OptionWithDescription<T>[]

  /**
   * Whether this is a multi-select component.
   *
   * @default false
   */
  isMultiSelect?: boolean

  /**
   * Callback when user presses up from the first item.
   * If provided, navigation will not wrap to the last item.
   */
  onUpFromFirstItem?: () => void

  /**
   * Callback when user presses down from the last item.
   * If provided, navigation will not wrap to the first item.
   */
  onDownFromLastItem?: () => void

  /**
   * Callback when input mode should be toggled for an option.
   * Called when Tab is pressed (to enter or exit input mode).
   */
  onInputModeToggle?: (value: T) => void

  /**
   * Current input values for input-type options.
   * Used to determine if number key should submit an empty input option.
   */
  inputValues?: Map<T, string>

  /**
   * Whether image selection mode is active on the focused input option.
   * When true, arrow key navigation in handleKeyDown is suppressed so that
   * Attachments keybindings can handle image navigation instead.
   */
  imagesSelected?: boolean

  /**
   * Callback to attempt entering image selection mode on DOWN arrow.
   * Returns true if image selection was entered (images exist), false otherwise.
   */
  onEnterImageSelection?: () => boolean

  /**
   * Callback to leave image selection mode (UP arrow while images are
   * selected).
   */
  onExitImageSelection?: () => void

  /**
   * Whether the select container holds Ink focus.
   *
   * @default true
   */
  hasInkFocus?: boolean
}

export const useSelectInput = <T>({
  isDisabled = false,
  disableSelection = false,
  state,
  options,
  isMultiSelect = false,
  onUpFromFirstItem,
  onDownFromLastItem,
  onInputModeToggle,
  inputValues,
  imagesSelected = false,
  onEnterImageSelection,
  onExitImageSelection,
  hasInkFocus = true,
}: UseSelectProps<T>) => {
  const { focusDirection } = useFocus()

  // Automatically register as an overlay when onCancel is provided.
  // This ensures CancelRequestHandler won't intercept Escape when the select is active.
  useRegisterOverlay('select', !!state.onCancel)

  // Determine if the focused option is an input type
  const isInInput = useMemo(() => {
    const focusedOption = options.find(opt => opt.value === state.focusedValue)
    return focusedOption?.type === 'input'
  }, [options, state.focusedValue])

  // Core navigation via keybindings (up/down/enter/escape)
  // When in input mode, exclude navigation/accept keybindings so that
  // j/k/enter pass through to the TextInput instead of being intercepted.
  const keybindingHandlers = useMemo(() => {
    const handlers: Record<string, () => void> = {}

    if (!isInInput) {
      handlers['select:next'] = () => {
        const lastOption = options.at(-1)
        if (lastOption && state.focusedValue === lastOption.value) {
          if (onDownFromLastItem) {
            onDownFromLastItem()
            return
          }
        }
        state.focusNextOption()
      }
      handlers['select:previous'] = () => {
        const firstOption = options[0]
        if (
          firstOption &&
          state.focusedValue === firstOption.value &&
          state.visibleFromIndex === 0
        ) {
          if (onUpFromFirstItem) {
            onUpFromFirstItem()
            return
          }
        }
        state.focusPreviousOption()
      }
      handlers['select:accept'] = () => {
        if (disableSelection === true) return
        if (state.focusedValue === undefined) return

        const focusedOption = options.find(
          opt => opt.value === state.focusedValue,
        )
        if (focusedOption?.disabled === true) return

        state.selectFocusedOption?.()
        state.onChange?.(state.focusedValue)
      }
    }

    if (state.onCancel) {
      handlers['select:cancel'] = () => {
        state.onCancel!()
      }
    }

    return handlers
  }, [
    options,
    state,
    onDownFromLastItem,
    onUpFromFirstItem,
    isInInput,
    disableSelection,
    focusDirection,
  ])

  // Always true
  let gatedActive = true
  useKeybindings(keybindingHandlers, {
    context: 'Select',
    isActive: !isDisabled && gatedActive,
  })

  // Remaining keys go through handleKeyDown (the caller wires it to the
  // container's onKeyDown): number keys, pageUp/pageDown, tab, space, and
  // arrow key navigation when in input mode
  return {
    handleKeyDown: (e: KeyboardEvent) => {
      if (isDisabled) return
      const normalizedInput = normalizeFullWidthDigits(e.key)
      const focusedOption = options.find(
        opt => opt.value === state.focusedValue,
      )
      const currentIsInInput = focusedOption?.type === 'input'

      // Tab is always consumed; it toggles input mode when available
      if (e.key === 'tab') {
        e.preventDefault()
        if (onInputModeToggle && state.focusedValue !== undefined) {
          onInputModeToggle(state.focusedValue)
        }
        return
      }

      if (currentIsInInput) {
        // When in image selection mode, UP leaves it (UP isn't bound to
        // attachments:exit); all other input is left to the Attachments
        // keybindings (navigation/deletion)
        if (imagesSelected) {
          if (e.key === 'up') {
            e.preventDefault()
            onExitImageSelection?.()
          }
          return
        }

        // DOWN arrow enters image selection mode if images exist
        if (e.key === 'down' && onEnterImageSelection?.()) {
          e.stopImmediatePropagation()
          return
        }

        // Arrow keys still navigate the select even while in input mode
        if (e.key === 'down' || (e.ctrl && e.key === 'n')) {
          if (onDownFromLastItem) {
            const lastOption = options.at(-1)
            if (lastOption && state.focusedValue === lastOption.value) {
              onDownFromLastItem()
              e.stopImmediatePropagation()
              return
            }
          }
          state.focusNextOption()
          e.stopImmediatePropagation()
          return
        }
        if (e.key === 'up' || (e.ctrl && e.key === 'p')) {
          if (onUpFromFirstItem && state.visibleFromIndex === 0) {
            const firstOption = options[0]
            if (firstOption && state.focusedValue === firstOption.value) {
              onUpFromFirstItem()
              e.stopImmediatePropagation()
              return
            }
          }
          state.focusPreviousOption()
          e.stopImmediatePropagation()
          return
        }

        // All other keys (including digits) pass through to TextInput.
        // Digits should type literally into the input rather than select
        // options — the user has focused a text field and expects typing
        // to insert characters, not jump to a different option.
        return
      }

      if (e.key === 'pagedown') {
        e.preventDefault()
        state.focusNextPage()
        return
      }

      if (e.key === 'pageup') {
        e.preventDefault()
        state.focusPreviousPage()
        return
      }

      if (disableSelection !== true) {
        // Space for multi-select toggle
        if (
          isMultiSelect &&
          normalizeFullWidthSpace(e.key) === ' ' &&
          state.focusedValue !== undefined
        ) {
          const isFocusedOptionDisabled = focusedOption?.disabled === true
          if (!isFocusedOptionDisabled) {
            e.preventDefault()
            state.selectFocusedOption?.()
            state.onChange?.(state.focusedValue)
          }
          return
        }

        // Number keys jump to an option (one digit per keypress)
        if (
          disableSelection !== 'numeric' &&
          /^[0-9]$/.test(normalizedInput)
        ) {
          e.preventDefault()
          const index = parseInt(normalizedInput) - 1
          if (index >= 0 && index < state.options.length) {
            const selectedOption = state.options[index]!
            if (selectedOption.disabled === true) {
              return
            }
            if (selectedOption.type === 'input') {
              const currentValue = inputValues?.get(selectedOption.value) ?? ''
              if (currentValue.trim()) {
                // Pre-filled input: auto-submit (user can Tab to edit instead)
                state.onChange?.(selectedOption.value)
                return
              }
              if (selectedOption.allowEmptySubmitToCancel) {
                state.onChange?.(selectedOption.value)
                return
              }
              state.focusOption(selectedOption.value)
              return
            }
            state.onChange?.(selectedOption.value)
            return
          }
        }
      }
    },
  }
}
