import { hueToRgb } from '../components/Spinner/utils.js'
import { useVoiceState } from '../context/voice.js'
import { useAnimationFrame } from '../ink/hooks/use-animation-frame.js'
import { useAppState } from '../state/appStoreContext.js'

// Block characters for waveform bars: space (silent) + 8 rising block elements.
const BARS = ' ▁▂▃▄▅▆▇█'

// Smoothing factor (0 = instant, 1 = frozen). Applied as EMA to
// smooth both rises and falls for a steady, non-jittery bar.
const SMOOTH = 0.7

// Boost factor for audio levels — computeLevel normalizes with a
// conservative divisor (rms/2000), so normal speech sits around
// 0.3-0.5. This multiplier lets the bar use the full range.
const LEVEL_BOOST = 1.8

// Raw audio level threshold (pre-boost) below which the cursor is
// grey. computeLevel returns sqrt(rms/2000), so ambient mic noise
// typically sits at 0.05-0.15. Speech starts around 0.2+.
const SILENCE_THRESHOLD = 0.15

// Smoothed audio level, reset when a new recording starts
let smoothedLevel = 0
let wasRecording = false

/** Forget the level and the last recording state once recording is over. */
export function resetVoiceCursor(): void {
  smoothedLevel = 0
  wasRecording = false
}

/**
 * The voice-mode cursor: a single-bar waveform of the latest audio level,
 * animated while recording. Returns the ref of the animated box and, while the
 * waveform should be drawn, its character and hex color.
 */
export function useVoiceCursor() {
  const reducedMotion = useAppState(
    s => s.settings.prefersReducedMotion ?? false,
  )
  const voiceState = useVoiceState(s => s.voiceState)
  const isRecording = voiceState === 'recording'
  if (isRecording && !wasRecording) smoothedLevel = 0
  wasRecording = isRecording
  const audioLevels = useVoiceState(s => s.voiceAudioLevels)
  const needsAnimation = isRecording && !reducedMotion
  const [animRef, animTime] = useAnimationFrame(needsAnimation ? 50 : null)
  if (!needsAnimation) return [animRef, null] as const

  // Single-bar waveform from the latest audio level
  const raw = audioLevels.at(-1) ?? 0
  const target = Math.min(raw * LEVEL_BOOST, 1)
  smoothedLevel = smoothedLevel * SMOOTH + target * (1 - SMOOTH)
  const barIndex = Math.max(
    1,
    Math.min(Math.round(smoothedLevel * (BARS.length - 1)), BARS.length - 1),
  )
  const isSilent = raw < SILENCE_THRESHOLD
  const hue = ((animTime / 1000) * 90) % 360
  const { r, g, b } = isSilent ? { r: 128, g: 128, b: 128 } : hueToRgb(hue)
  const hex = `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`
  return [animRef, { char: BARS[barIndex]!, hex }] as const
}
