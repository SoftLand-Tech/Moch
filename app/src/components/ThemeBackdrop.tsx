/**
 * App-wide wallpaper backdrop (Slice 4B). Rendered as the first child of
 * `ScreenShell`'s root view so every tab screen — Hermes and OpenCode modes —
 * paints the active theme's wallpaper behind its header, body and cards.
 *
 * Subscribes to `useThemeExtras()` (themeVersion-backed) so switching themes
 * or patching wallpaper (including live agent drafts) updates immediately.
 * Custom `custom:images/<file>` refs resolve under the shared workspace image
 * directory; if the file is missing the backdrop renders nothing.
 */
import React, { useEffect, useState } from 'react'
import { Image, StyleSheet, View } from 'react-native'
import { useStore } from '@nanostores/react'
import {
  C,
  themeVersion,
  WALLPAPER_DEFAULT_OPACITY,
  WALLPAPER_DEFAULT_SHADE,
  themeAppearance,
  themeWorkspaceDirs,
  useThemeExtras,
} from '../lib/theme'
import { wallpaperImageSource } from '../lib/wallpaperAssets'

export function ThemeBackdrop() {
  const { wallpaper } = useThemeExtras()
  const appearance = useStore(themeAppearance)
  const themeVer = useStore(themeVersion)
  const [customExists, setCustomExists] = useState(false)

  const customFile =
    wallpaper.kind === 'image' ? wallpaper.source.slice('custom:images/'.length) : null

  useEffect(() => {
    let cancelled = false
    if (!customFile) {
      setCustomExists(false)
      return
    }
    setCustomExists(false)
    void (async () => {
      try {
        const fs = require('expo-file-system/legacy') as {
          documentDirectory?: string | null
          getInfoAsync?: (uri: string) => Promise<{ exists?: boolean }>
        }
        if (
          typeof fs.documentDirectory !== 'string' ||
          !fs.documentDirectory ||
          typeof fs.getInfoAsync !== 'function'
        ) {
          if (!cancelled) setCustomExists(false)
          return
        }
        const dirs = themeWorkspaceDirs()
        const base = dirs.images.endsWith('/') ? dirs.images.slice(0, -1) : dirs.images
        const info = await fs.getInfoAsync(`${base}/${customFile}`)
        if (!cancelled) setCustomExists(Boolean(info && info.exists))
      } catch {
        if (!cancelled) setCustomExists(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [customFile, themeVer])

  if (wallpaper.kind === 'none') return null

  const dirs = themeWorkspaceDirs()
  let source: number | { uri: string } | null = null
  if (wallpaper.kind === 'preset') {
    source = wallpaperImageSource(wallpaper, dirs.images)
  } else if (wallpaper.kind === 'image' && customExists) {
    source = wallpaperImageSource(wallpaper, dirs.images)
  }
  if (!source) return null

  const opacity = wallpaper.opacity ?? WALLPAPER_DEFAULT_OPACITY
  const highKey =
    wallpaper.kind === 'preset' && (wallpaper.preset === 'paper' || wallpaper.preset === 'sunrise')
  const shade = Math.max(
    wallpaper.shade ?? WALLPAPER_DEFAULT_SHADE,
    highKey && appearance === 'dark' ? 0.6 : 0,
  )
  // Opaque base color, not a translucent scrim: the shade value is the actual
  // attenuation, so light wallpapers stay readable in dark themes.
  const shadeColor = C.bg

  return (
    <View pointerEvents="none" style={[styles.fill, styles.wrap]}>
      <Image source={source} resizeMode="cover" style={[styles.fill, { opacity }]} />
      <View
        pointerEvents="none"
        style={[styles.fill, { backgroundColor: shadeColor, opacity: shade }]}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  fill: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  wrap: {
    overflow: 'hidden',
    zIndex: 0,
  },
})
