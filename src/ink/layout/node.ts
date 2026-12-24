// --
// Adapter interface for the layout engine (Yoga)

import type {
  Align as LayoutAlign,
  Display as LayoutDisplay,
  Edge as LayoutEdge,
  FlexDirection as LayoutFlexDirection,
  Gutter as LayoutGutter,
  Justify as LayoutJustify,
  MeasureMode as LayoutMeasureMode,
  Overflow as LayoutOverflow,
  PositionType as LayoutPositionType,
  Wrap as LayoutWrap,
} from 'src/native-ts/yoga-layout/enums.js'

// The layout vocabulary is Yoga's own: these are the Yoga enums under the
// adapter's names, so members are number literals and nodes take them as is.
export {
  Align as LayoutAlign,
  Display as LayoutDisplay,
  Edge as LayoutEdge,
  FlexDirection as LayoutFlexDirection,
  Gutter as LayoutGutter,
  Justify as LayoutJustify,
  MeasureMode as LayoutMeasureMode,
  Overflow as LayoutOverflow,
  PositionType as LayoutPositionType,
  Wrap as LayoutWrap,
} from 'src/native-ts/yoga-layout/enums.js'

export type LayoutMeasureFunc = (
  width: number,
  widthMode: LayoutMeasureMode,
) => { width: number; height: number }

export type LayoutNode = {
  // Tree
  insertChild(child: LayoutNode, index: number): void
  removeChild(child: LayoutNode): void
  getChildCount(): number
  getParent(): LayoutNode | null

  // Layout computation
  calculateLayout(width?: number, height?: number): void
  setMeasureFunc(fn: LayoutMeasureFunc): void
  unsetMeasureFunc(): void
  markDirty(): void

  // Layout reading (post-layout)
  getComputedLeft(): number
  getComputedTop(): number
  getComputedWidth(): number
  getComputedHeight(): number
  getComputedBorder(edge: LayoutEdge): number
  getComputedPadding(edge: LayoutEdge): number

  // Style setters
  setWidth(value: number): void
  setWidthPercent(value: number): void
  setWidthAuto(): void
  setHeight(value: number): void
  setHeightPercent(value: number): void
  setHeightAuto(): void
  setMinWidth(value: number): void
  setMinWidthPercent(value: number): void
  setMinHeight(value: number): void
  setMinHeightPercent(value: number): void
  setMaxWidth(value: number | undefined): void
  setMaxWidthPercent(value: number): void
  setMaxHeight(value: number | undefined): void
  setMaxHeightPercent(value: number): void
  setFlexDirection(dir: LayoutFlexDirection): void
  setFlexGrow(value: number): void
  setFlexShrink(value: number): void
  setFlexBasis(value: number): void
  setFlexBasisPercent(value: number): void
  setFlexWrap(wrap: LayoutWrap): void
  setAlignItems(align: LayoutAlign): void
  setAlignSelf(align: LayoutAlign): void
  setJustifyContent(justify: LayoutJustify): void
  setDisplay(display: LayoutDisplay): void
  getDisplay(): LayoutDisplay
  setPositionType(type: LayoutPositionType): void
  setPosition(edge: LayoutEdge, value: number): void
  setPositionPercent(edge: LayoutEdge, value: number): void
  setOverflow(overflow: LayoutOverflow): void
  setMargin(edge: LayoutEdge, value: number): void
  setMarginAuto(edge: LayoutEdge): void
  setPadding(edge: LayoutEdge, value: number): void
  setBorder(edge: LayoutEdge, value: number): void
  setGap(gutter: LayoutGutter, value: number): void

  // Lifecycle
  free(): void
  freeRecursive(): void
}
