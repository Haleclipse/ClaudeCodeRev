import * as React from 'react'
import { useMemo, useSyncExternalStore } from 'react'
import {
  isScrollDemoRulerShown,
  subscribeScrollProbe,
} from '../ink/scrollProbe.js'
import { Box, Text } from '../ink.js'

type PreviewLine = { num: string; text: string; indent: string }

const PREVIEW_LINE_COUNT = 200
// The opening of Seneca's De Vita Beata
const LOREM_TEXT =
  'Vivere omnes beate volunt sed ad pervidendum quid sit quod beatam vitam efficiat caligant et adeo non est facile consequi beatam vitam ut eo quisque ab ea longius recedat quo ad illam concitatius fertur si via lapsus est quae ubi in contrarium ducit ipsa velocitas maioris intervalli causa fit proponendum est itaque primum quid sit quod adpetamus tunc circumspiciendum qua contendere illo celerrime possimus intellecturi in ipso itinere si modo rectum erit quantum cotidie profligetur quantoque propius ab eo simus ad quod nos cupiditas naturalis inpellit quam diu quidem passim vagamur non ducem secuti sed fremitum et clamorem dissonum in diversa vocantium conteretur vita inter errores brevis etiam si dies noctesque bonae menti laboremus decernatur itaque et quo tendamus et qua non sine perito aliquo cui explorata sint ea in quae procedimus quoniam quidem non eadem hic quae in ceteris peregrinationibus condicio est in illis comprensus aliquis limes et interrogati incolae non patiuntur errare at hic tritissima quaeque via et celeberrima maxime decipit nihil ergo magis praestandum est quam ne pecorum ritu sequamur antecedentium gregem pergentes non quo eundum est sed quo itur atqui nulla res nos maioribus malis implicat quam quod ad rumorem componimur optima rati ea quae magno adsensu recepta sunt quodque exempla nobis pro bonis multa sunt nec ad rationem sed ad similitudinem vivimus '
let loremWords: string[] | undefined
// Width of a filler line, except the last one of a paragraph
const PREVIEW_LINE_WIDTH = 56

/** Numbered filler text that FullscreenLayout appends to the transcript while
 *  /scroll-speed is open and asks for it */
export function WheelSpeedPreview(): React.ReactNode {
  const shown = useSyncExternalStore(
    subscribeScrollProbe,
    isScrollDemoRulerShown,
  )
  return shown ? <PreviewText /> : null
}

function PreviewText(): React.ReactNode {
  const lines = useMemo(() => buildPreviewLines(PREVIEW_LINE_COUNT), [])
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text dimColor>
        ── scroll test — disappears when you close the dialog ──
      </Text>
      {lines.map((line, index) => (
        <Text key={index} dimColor>
          {'  '}
          {line.num}
          {line.text && (
            <>
              {'  '}
              {line.indent}
              {line.text}
            </>
          )}
        </Text>
      ))}
    </Box>
  )
}

/** `count` numbered lines of filler paragraphs separated by blank lines */
function buildPreviewLines(count: number): PreviewLine[] {
  const words = (loremWords ??= LOREM_TEXT.trim().split(/\s+/))
  const numberWidth = String(count).length
  const lines: PreviewLine[] = []
  let wordIndex = 0
  let paragraphIndex = 0
  while (lines.length < count) {
    const shape = PARAGRAPH_SHAPES[paragraphIndex % PARAGRAPH_SHAPES.length]!
    paragraphIndex++
    const indent = ' '.repeat(shape.indent)
    for (let i = 0; i < shape.lines && lines.length < count; i++) {
      const isLastLine = i === shape.lines - 1
      const width = isLastLine
        ? 12 + ((paragraphIndex * 11) % 28)
        : PREVIEW_LINE_WIDTH
      const chunk: string[] = []
      let length = 0
      while (length < width) {
        const word = words[wordIndex % words.length]!
        chunk.push(word)
        length += word.length + 1
        wordIndex++
      }
      lines.push({
        num: String(lines.length + 1).padStart(numberWidth),
        text: chunk.join(' '),
        indent,
      })
    }
    if (lines.length < count) {
      lines.push({
        num: String(lines.length + 1).padStart(numberWidth),
        text: '',
        indent: '',
      })
    }
  }
  return lines
}

// Line count and indent of the filler paragraphs, used in turn
const PARAGRAPH_SHAPES = [
  { lines: 1, indent: 0 },
  { lines: 5, indent: 0 },
  { lines: 3, indent: 2 },
  { lines: 2, indent: 0 },
  { lines: 7, indent: 0 },
  { lines: 4, indent: 2 },
  { lines: 1, indent: 0 },
  { lines: 6, indent: 0 },
  { lines: 2, indent: 2 },
  { lines: 3, indent: 0 },
]
