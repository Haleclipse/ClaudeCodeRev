import * as React from 'react'
import { Children, createContext, isValidElement, useContext } from 'react'
import { TREE_CHARS } from '../../constants/figures.js'
import { Box, NoSelect, Text } from '../../ink.js'

type Connector = 'branch' | 'last' | 'pipe' | 'space'

type TreeVariant = 'outline' | 'tree'

const CONNECTORS: Record<Connector, string> = {
  branch: TREE_CHARS.branch,
  last: TREE_CHARS.last,
  pipe: TREE_CHARS.pipe,
  space: '',
}

// Connectors sit in a NoSelect column (2 cells each), so copying a selection
// doesn't pick them up.
export function TreeRow({
  connectors,
  children,
}: {
  connectors: Connector[]
  children: React.ReactNode
}): React.ReactNode {
  return (
    <Box flexDirection="row">
      {connectors.length > 0 && (
        <NoSelect fromLeftEdge flexShrink={0} flexDirection="row">
          {connectors.map((connector, i) => (
            <Box key={i} width={2}>
              <Text dimColor>{CONNECTORS[connector]}</Text>
            </Box>
          ))}
        </NoSelect>
      )}
      <Box flexGrow={1} flexShrink={1}>
        {children}
      </Box>
    </Box>
  )
}

const TreeContext = createContext<{
  variant: TreeVariant
  ancestors: Connector[]
}>({ variant: 'outline', ancestors: [] })

const IsLastContext = createContext(true)

function wrapChildren(
  children: React.ReactNode,
  inLast = true,
): React.ReactNode[] {
  const items = Children.toArray(children)
  return items.map((child, i) => (
    <IsLastContext.Provider key={i} value={inLast && i === items.length - 1}>
      {child}
    </IsLastContext.Provider>
  ))
}

function TreeRoot({
  children,
  variant = 'outline',
}: {
  children: React.ReactNode
  variant?: TreeVariant
}): React.ReactNode {
  return (
    <TreeContext.Provider value={{ variant, ancestors: [] }}>
      <Box flexDirection="column">{wrapChildren(children)}</Box>
    </TreeContext.Provider>
  )
}

// outline: every row uses └ and nested rows are indented with blanks.
// Other variants: └ for the last sibling, ├ otherwise, with │ drawn under
// non-last siblings. With a label, the label is its own row and children
// form the next level; without one, children are the row's content.
function TreeNode({
  label,
  children,
  dimColor,
  color,
}: {
  label?: React.ReactNode
  children?: React.ReactNode
  dimColor?: boolean
  color?: React.ComponentProps<typeof Text>['color']
}): React.ReactNode {
  const { variant, ancestors } = useContext(TreeContext)
  const isLast = useContext(IsLastContext)
  const connector: Connector =
    variant === 'outline' ? 'last' : isLast ? 'last' : 'branch'
  const continuation: Connector =
    variant === 'outline' ? 'space' : isLast ? 'space' : 'pipe'
  const hasLabel = label != null && label !== false
  const rowContent = hasLabel ? label : children
  return (
    <Box flexDirection="column">
      <TreeRow connectors={[...ancestors, connector]}>
        {isValidElement(rowContent) ? (
          rowContent
        ) : (
          <Text dimColor={dimColor} color={color}>
            {rowContent}
          </Text>
        )}
      </TreeRow>
      {hasLabel && (
        <TreeContext.Provider
          value={{ variant, ancestors: [...ancestors, continuation] }}
        >
          {wrapChildren(children)}
        </TreeContext.Provider>
      )}
    </Box>
  )
}

// For a component that renders several rows in one sibling slot: only its last
// row counts as last, and only when the slot itself is last.
function TreeGroup({
  children,
}: {
  children: React.ReactNode
}): React.ReactNode {
  const isLast = useContext(IsLastContext)
  return wrapChildren(children, isLast)
}

export const Tree = Object.assign(TreeRoot, {
  Node: TreeNode,
  Group: TreeGroup,
})
