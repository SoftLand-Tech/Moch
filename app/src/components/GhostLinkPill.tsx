import React from 'react'
import { Image, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { Icon } from './Icon'
import { Txt } from './ui'
import { MCP_LOGOS } from '../lib/mcpLogos'
import { connectorDisplayName, type GhostLinkMatch } from '../lib/ghostLinks'
import { C, useStyles } from '../lib/theme'
import { useDir, useT } from '../lib/strings'

export interface GhostLinkPillProps {
  matches: GhostLinkMatch[]
  onOpenConnectors: (match: GhostLinkMatch) => void
  onDismiss: (connector: string) => void
}

/**
 * Floating connector suggestion pills shown right above the chat composer
 * when the draft contains a URL whose host matches the shared MCP hub.
 * Works identically in Hermes and OpenCode modes — tapping preserves the draft
 * and jumps straight to Connectors.
 */
export function GhostLinkPill({ matches, onOpenConnectors, onDismiss }: GhostLinkPillProps) {
  const s = useStyles(makeS)
  const dir = useDir()
  const t = useT()

  if (!matches.length) return null

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={s.strip}
      contentContainerStyle={[s.row, { flexDirection: dir.row }]}
      keyboardShouldPersistTaps="handled"
    >
      {matches.map((match) => {
        const name = connectorDisplayName(match.connector)
        const logo = MCP_LOGOS[match.connector]
        const label = match.enabled
          ? t('chat.ghostLink.connected', { name })
          : t('chat.ghostLink.connect', { name })

        return (
          <View
            key={match.connector}
            style={[
              s.pill,
              match.enabled && s.pillConnected,
              { flexDirection: dir.row },
            ]}
          >
            <Pressable
              onPress={() => onOpenConnectors(match)}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={t('chat.ghostLink.openA11y', { name })}
              style={({ pressed }) => [s.mainBtn, { flexDirection: dir.row }, pressed && s.pressed]}
            >
              {logo ? (
                <Image source={logo} style={s.logo} resizeMode="contain" />
              ) : (
                <View style={s.fallbackTile}>
                  <Txt size={9.5} weight="700" color={C.accentText} ltr>
                    {name.slice(0, 1).toUpperCase()}
                  </Txt>
                </View>
              )}
              <Txt
                size={11}
                weight="600"
                color={match.enabled ? C.greenSoft : C.text}
                numberOfLines={1}
              >
                {label}
              </Txt>
              <Icon
                name={dir.icon.forward}
                size={12}
                color={match.enabled ? C.greenSoft : C.textFaint}
              />
            </Pressable>
            <Pressable
              onPress={() => onDismiss(match.connector)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('chat.ghostLink.dismissA11y', { name })}
              style={({ pressed }) => [s.closeBtn, pressed && s.pressed]}
            >
              <Icon name="x" size={11} color={C.textFaint} />
            </Pressable>
          </View>
        )
      })}
    </ScrollView>
  )
}

const makeS = () => StyleSheet.create({
  strip: { marginBottom: 6, flexGrow: 0 },
  row: { gap: 6, alignItems: 'center' },
  pill: {
    alignItems: 'center',
    backgroundColor: C.bgElev,
    borderWidth: 1,
    borderColor: C.borderStrong,
    borderRadius: 999,
    paddingStart: 6,
    paddingEnd: 4,
    minHeight: 30,
  },
  pillConnected: {
    borderColor: C.green,
    backgroundColor: C.greenTint,
  },
  mainBtn: {
    alignItems: 'center',
    gap: 6,
    paddingVertical: 5,
    paddingEnd: 4,
  },
  logo: {
    width: 16,
    height: 16,
    borderRadius: 4,
  },
  fallbackTile: {
    width: 16,
    height: 16,
    borderRadius: 4,
    backgroundColor: C.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeBtn: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { opacity: 0.65 },
})
