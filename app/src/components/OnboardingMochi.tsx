/**
 * OnboardingMochi — compact guided companion for the 4 onboarding screens (#37).
 *
 * Wraps the live `MochiSurface` WebView with:
 * - instant `MochiMark` rendering while the WebView warms up (faded cleanly
 *   once warm so there is no blank flash and no permanent double-image)
 * - static `MochiMark` fallback when `useReduceMotion()` is enabled
 * - optional 500ms press-and-hold head-pat discovery cue (`mochi-head-pat` ->
 *   `mochi-head-pat-release`, animation ONLY — ZERO haptics, honoring
 *   `Mascot.tsx:20-22`)
 *
 * Outer wrapper uses `pointerEvents="box-none"` so only the fixed `size × size`
 * mascot box can ever receive touches when `patEnabled` is true.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Animated, AppState, Pressable, StyleSheet, View } from 'react-native'
import { MochiSurface } from './mochi/MochiSurface'
import { MOCHI_STATES, type MochiStateName } from './mochi/mochiStates.gen'
import { MochiMark } from './MochiMark'
import { useReduceMotion } from './useReduceMotion'

const PAT_DELAY_MS = 500
const PAT_RELEASE_MS = Math.round(MOCHI_STATES['mochi-head-pat-release'].loopSec * 1000)
const WARMUP_DELAY_MS = 450
const WARMUP_FADE_MS = 200

export interface OnboardingMochiProps {
  /** Mood for the current onboarding step. */
  state: MochiStateName
  /** Square box size in dp (default 60). Fixed to avoid layout shift. */
  size?: number
  /** Enables the 500ms press-and-hold head-pat cue (animation only, zero haptics). */
  patEnabled?: boolean
  /** Accessible label used when `patEnabled` is true. */
  accessibilityLabel?: string
  /** Fires once the user finishes a real 500ms+ head-pat hold and releases. */
  onPatDiscovered?: () => void
}

export function OnboardingMochi({
  state,
  size = 60,
  patEnabled = false,
  accessibilityLabel,
  onPatDiscovered,
}: OnboardingMochiProps) {
  const reduce = useReduceMotion()
  const [patPhase, setPatPhase] = useState<'none' | 'hold' | 'release'>('none')
  const [markHidden, setMarkHidden] = useState(false)
  const markOpacity = useRef(new Animated.Value(1)).current
  const pressedRef = useRef(false)
  const pattingRef = useRef(false)
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const warmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fadeAnimRef = useRef<Animated.CompositeAnimation | null>(null)
  const onPatRef = useRef(onPatDiscovered)
  onPatRef.current = onPatDiscovered

  const clearTimers = useCallback(() => {
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    if (releaseTimerRef.current) {
      clearTimeout(releaseTimerRef.current)
      releaseTimerRef.current = null
    }
    if (warmTimerRef.current) {
      clearTimeout(warmTimerRef.current)
      warmTimerRef.current = null
    }
    // Stop an in-flight warm-up fade so its completion callback cannot
    // setState after unmount or after `reduce` flips mid-animation.
    fadeAnimRef.current?.stop()
    fadeAnimRef.current = null
  }, [])

  // Fade out the warm-up static mark once the WebView has had time to paint.
  // Reduced-motion users keep only MochiMark and never mount the WebView.
  // Both the delay timer and the fade animation are tracked and torn down on
  // cleanup / reduce change, so nothing fires after unmount or a state flip.
  useEffect(() => {
    if (reduce) {
      if (warmTimerRef.current) {
        clearTimeout(warmTimerRef.current)
        warmTimerRef.current = null
      }
      fadeAnimRef.current?.stop()
      fadeAnimRef.current = null
      setMarkHidden(false)
      markOpacity.setValue(1)
      return
    }
    const timer = setTimeout(() => {
      warmTimerRef.current = null
      const anim = Animated.timing(markOpacity, {
        toValue: 0,
        duration: WARMUP_FADE_MS,
        useNativeDriver: true,
      })
      fadeAnimRef.current = anim
      anim.start(({ finished }) => {
        if (fadeAnimRef.current === anim) fadeAnimRef.current = null
        // `finished` is false when stop() interrupted the fade (cleanup or
        // reduce flip); do not hide the mark in that case — it stays visible.
        if (finished) setMarkHidden(true)
      })
    }, WARMUP_DELAY_MS)
    warmTimerRef.current = timer
    return () => {
      clearTimeout(timer)
      if (warmTimerRef.current === timer) warmTimerRef.current = null
      fadeAnimRef.current?.stop()
      fadeAnimRef.current = null
    }
  }, [reduce, markOpacity])

  const endPress = useCallback(() => {
    const wasPatting = pattingRef.current
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    pressedRef.current = false
    pattingRef.current = false
    if (!wasPatting) return
    setPatPhase('release')
    onPatRef.current?.()
    if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current)
    releaseTimerRef.current = setTimeout(() => {
      releaseTimerRef.current = null
      setPatPhase('none')
    }, PAT_RELEASE_MS)
  }, [])

  useEffect(() => {
    if (!patEnabled) return
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active' && pressedRef.current) {
        endPress()
      }
    })
    return () => sub.remove()
  }, [patEnabled, endPress])

  useEffect(() => clearTimers, [clearTimers])

  const effectiveState: MochiStateName =
    patPhase === 'hold'
      ? 'mochi-head-pat'
      : patPhase === 'release'
        ? 'mochi-head-pat-release'
        : state

  const markMood =
    effectiveState === 'mochi-confused' || effectiveState === 'mochi-offline'
      ? 'sleepy'
      : 'happy'

  const boxStyle = [s.box, { width: size, height: size, borderRadius: Math.round(size * 0.22) }]

  const content = (
    <View style={boxStyle}>
      {!reduce ? <MochiSurface state={effectiveState} /> : null}
      {reduce || !markHidden ? (
        <Animated.View
          pointerEvents="none"
          style={[s.markOverlay, { opacity: reduce ? 1 : markOpacity }]}
        >
          <MochiMark size={size} mood={markMood} />
        </Animated.View>
      ) : null}
    </View>
  )

  // Patting is disabled by the caller (`patEnabled=false`) or by reduced
  // motion, which also never mounts the animated WebView. In both cases the
  // mascot is a static, non-interactive image: expose it to assistive tech as
  // an image with its label rather than hiding it behind aria-hidden with no
  // activation path. When patting IS enabled, the Pressable below owns the
  // button role and activation.
  if (!patEnabled || reduce) {
    return (
      <View
        style={[s.wrap, { width: size, height: size }]}
        pointerEvents="none"
        accessibilityRole="image"
        accessibilityLabel={accessibilityLabel}
      >
        {content}
      </View>
    )
  }

  return (
    <View style={[s.wrap, { width: size, height: size }]} pointerEvents="box-none">
      <Pressable
        style={boxStyle}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPressIn={() => {
          if (pressedRef.current) return
          pressedRef.current = true
          if (releaseTimerRef.current) {
            clearTimeout(releaseTimerRef.current)
            releaseTimerRef.current = null
          }
          holdTimerRef.current = setTimeout(() => {
            holdTimerRef.current = null
            if (!pressedRef.current) return
            pattingRef.current = true
            setPatPhase('hold')
          }, PAT_DELAY_MS)
        }}
        onPressOut={endPress}
      >
        {content}
      </Pressable>
    </View>
  )
}

const s = StyleSheet.create({
  wrap: {
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  box: {
    overflow: 'hidden',
    backgroundColor: 'transparent',
  },
  markOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
