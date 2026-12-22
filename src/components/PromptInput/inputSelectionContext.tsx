import React, { createContext, useContext, useRef } from 'react'
import type { SelectionState } from '../../ink/selection.js'

/**
 * Lets the fullscreen scroll keybindings ask the input box to delete the text
 * selected with the mouse. The input box registers the handler; the handler
 * returns false when the selection is not one it can delete.
 */
type DeleteSelectionHandler = (selection: SelectionState) => boolean

type InputSelectionContextValue = {
  setHandler: (handler: DeleteSelectionHandler | null) => void
  tryDelete: DeleteSelectionHandler
}

const InputSelectionContext = createContext<InputSelectionContextValue>({
  setHandler: () => {},
  tryDelete: () => false,
})

export function InputSelectionProvider({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  const handlerRef = useRef<DeleteSelectionHandler | null>(null)
  const value: InputSelectionContextValue = {
    setHandler: handler => {
      handlerRef.current = handler
    },
    tryDelete: selection => handlerRef.current?.(selection) ?? false,
  }

  return (
    <InputSelectionContext.Provider value={value}>
      {children}
    </InputSelectionContext.Provider>
  )
}

export function useInputSelection(): InputSelectionContextValue {
  return useContext(InputSelectionContext)
}
