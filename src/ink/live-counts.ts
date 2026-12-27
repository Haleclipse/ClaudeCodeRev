import type { DOMNode } from './dom.js'

type FiberLike = {
  child: FiberLike | null
  sibling: FiberLike | null
  alternate: FiberLike | null
}

// Work stacks reused across samples.
const fiberStack: FiberLike[] = []
const domStack: DOMNode[] = []

/**
 * React fibers reachable from root through child and sibling links, a fiber
 * with an alternate counting twice. For frame-timing logs.
 */
export function countFiberNodes(root: FiberLike | null | undefined): number {
  if (!root) return 0
  let count = 0
  const stack = fiberStack
  stack.length = 0
  stack.push(root)
  while (stack.length > 0) {
    const fiber = stack.pop()!
    count++
    if (fiber.alternate) count++
    if (fiber.sibling) stack.push(fiber.sibling)
    if (fiber.child) stack.push(fiber.child)
  }
  stack.length = 0
  return count
}

/** ink DOM nodes under root, root and text nodes included. */
export function countDomNodes(root: DOMNode | null | undefined): number {
  if (!root) return 0
  let count = 0
  const stack = domStack
  stack.length = 0
  stack.push(root)
  while (stack.length > 0) {
    const node = stack.pop()!
    count++
    if ('childNodes' in node) {
      const children = node.childNodes
      for (let i = 0; i < children.length; i++) stack.push(children[i]!)
    }
  }
  stack.length = 0
  return count
}
