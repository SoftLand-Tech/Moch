import React, { useCallback, useEffect } from 'react'
import { Modal, Pressable, StyleSheet, View } from 'react-native'
import { useStore } from '@nanostores/react'
import { C, useStyles } from '../lib/theme'
import { useDir, useT } from '../lib/strings'
import { Txt } from './ui'
import { ackMobileHandoff, armMobileEvents, mobileHandoffAtom } from '../lib/mobileControl'

/**
 * Global Mobile Control safety prompt — the mobile twin of
 * BrowserHandoffPrompt. The native gate emits `mochMobileHandoff` for both a
 * model-requested takeover and the automatic gate on a risky tap/type/launch.
 * This host renders ONE themed Modal from the atom and answers the gate
 * exactly once through `MobileControl.handoffAck`.
 *
 * Mounted once at the root layout; the native side shows its own
 * TYPE_ACCESSIBILITY_OVERLAY card when Moch is in the background.
 */
export function MobileHandoffPrompt() {
  const s = useStyles(makeS)
  const t = useT()
  const dir = useDir()
  const req = useStore(mobileHandoffAtom)

  useEffect(() => {
    armMobileEvents()
  }, [])

  // The native gate waits a bounded time. If no answer reaches it (or the
  // overlay Stop was pressed), clear the stale modal rather than leaving a
  // dead button; a 250ms cushion lets a boundary tap win.
  useEffect(() => {
    if (!req) return
    const timer = setTimeout(() => {
      if (mobileHandoffAtom.get()?.requestId === req.requestId) {
        ackMobileHandoff(req.requestId, false)
      }
    }, (req.timeoutMs || 60_000) + 250)
    return () => clearTimeout(timer)
  }, [req])

  const finish = useCallback(
    (accepted: boolean) => {
      if (!req) return
      ackMobileHandoff(req.requestId, accepted)
    },
    [req],
  )

  if (!req) return null
  const takeover = req.mode === 'takeover'
  const title = takeover
    ? t('mobile.handoff.title.takeover')
    : t('mobile.handoff.title.approve')
  const reason = req.reason?.trim() || t('mobile.handoff.reasonFallback')
  const acceptLabel = takeover ? t('mobile.handoff.takeover') : t('mobile.handoff.approve')
  const rejectLabel = takeover ? t('mobile.handoff.notNow') : t('mobile.handoff.cancel')
  const riskKey =
    req.riskLevel === 'secure_screen'
      ? 'mobile.risk.secure_screen'
      : req.riskLevel === 'sensitive'
        ? 'mobile.risk.sensitive'
        : 'mobile.risk.confirm'

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={() => finish(false)}>
      <View style={s.backdrop}>
        <View style={s.card} accessibilityViewIsModal accessibilityRole="alert">
          <Txt size={15} weight="800" color={C.text}>
            {title}
          </Txt>
          <Txt size={10.5} weight="700" color={C.amber} style={s.risk}>
            {t(riskKey)}
          </Txt>
          <Txt size={12.5} color={C.textDim} style={s.reason}>
            {reason}
          </Txt>
          <View style={[s.actions, { flexDirection: dir.row }]}>
            <Pressable
              style={({ pressed }) => [s.ghost, pressed && s.pressed]}
              onPress={() => finish(false)}
              accessibilityRole="button"
              accessibilityLabel={rejectLabel}
            >
              <Txt size={12} weight="700" color={C.textDim}>
                {rejectLabel}
              </Txt>
            </Pressable>
            <Pressable
              style={({ pressed }) => [s.primary, pressed && s.pressed]}
              onPress={() => finish(true)}
              accessibilityRole="button"
              accessibilityLabel={acceptLabel}
            >
              <Txt size={12} weight="800" color={C.onAccent}>
                {acceptLabel}
              </Txt>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  )
}

const makeS = () =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.62)',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 24,
    },
    card: {
      width: '100%',
      maxWidth: 460,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: C.border,
      backgroundColor: C.bgElev,
      padding: 16,
    },
    risk: { marginTop: 6, textTransform: 'uppercase' },
    reason: { marginTop: 8, lineHeight: 18 },
    actions: { marginTop: 16, justifyContent: 'flex-end', alignItems: 'center', gap: 8 },
    ghost: {
      borderRadius: 11,
      borderWidth: 1,
      borderColor: C.border,
      paddingVertical: 9,
      paddingHorizontal: 14,
    },
    primary: {
      borderRadius: 11,
      backgroundColor: C.accent,
      paddingVertical: 9,
      paddingHorizontal: 16,
    },
    pressed: { opacity: 0.75 },
  })
