import React from 'react'
import { Image, StyleProp, ImageStyle, TextStyle } from 'react-native'
import { Ionicons } from '@expo/vector-icons'

import { useThemeExtras, getCustomIcons } from '../lib/theme'
/**
 * Theme-aware icon. Every UI glyph is a Lucide line icon (1.75 stroke,
 * rasterised to tintable white alpha PNGs in assets/lucide/) so one set
 * carries both themes. Names are the Lucide kebab names; `ALIASES` maps the
 * old Mochi/Ionicons names to them so existing call sites keep working. Any
 * name not in the map falls back to Ionicons, so the long tail can migrate
 * incrementally.
 */
export const GLYPHS = {
  activity: require('../../assets/lucide/activity.png'),
  archive: require('../../assets/lucide/archive.png'),
  'arrow-left': require('../../assets/lucide/arrow-left.png'),
  'arrow-right-to-line': require('../../assets/lucide/arrow-right-to-line.png'),
  'arrow-up': require('../../assets/lucide/arrow-up.png'),
  atom: require('../../assets/lucide/atom.png'),
  'battery-medium': require('../../assets/lucide/battery-medium.png'),
  bell: require('../../assets/lucide/bell.png'),
  blocks: require('../../assets/lucide/blocks.png'),
  'book-open': require('../../assets/lucide/book-open.png'),
  bot: require('../../assets/lucide/bot.png'),
  braces: require('../../assets/lucide/braces.png'),
  calendar: require('../../assets/lucide/calendar.png'),
  camera: require('../../assets/lucide/camera.png'),
  'chart-line': require('../../assets/lucide/chart-line.png'),
  check: require('../../assets/lucide/check.png'),
  'chevron-down': require('../../assets/lucide/chevron-down.png'),
  'chevron-left': require('../../assets/lucide/chevron-left.png'),
  'chevron-right': require('../../assets/lucide/chevron-right.png'),
  'chevron-up': require('../../assets/lucide/chevron-up.png'),
  'chevrons-left': require('../../assets/lucide/chevrons-left.png'),
  'chevrons-right': require('../../assets/lucide/chevrons-right.png'),
  'circle-check': require('../../assets/lucide/circle-check.png'),
  'circle-help': require('../../assets/lucide/circle-help.png'),
  'circle-x': require('../../assets/lucide/circle-x.png'),
  clock: require('../../assets/lucide/clock.png'),
  code: require('../../assets/lucide/code.png'),
  coffee: require('../../assets/lucide/coffee.png'),
  copy: require('../../assets/lucide/copy.png'),
  cpu: require('../../assets/lucide/cpu.png'),
  database: require('../../assets/lucide/database.png'),
  download: require('../../assets/lucide/download.png'),
  'ellipsis-vertical': require('../../assets/lucide/ellipsis-vertical.png'),
  'external-link': require('../../assets/lucide/external-link.png'),
  eye: require('../../assets/lucide/eye.png'),
  'file-text': require('../../assets/lucide/file-text.png'),
  folder: require('../../assets/lucide/folder.png'),
  'folder-open': require('../../assets/lucide/folder-open.png'),
  'gamepad-2': require('../../assets/lucide/gamepad-2.png'),
  gauge: require('../../assets/lucide/gauge.png'),
  'git-branch': require('../../assets/lucide/git-branch.png'),
  globe: require('../../assets/lucide/globe.png'),
  hammer: require('../../assets/lucide/hammer.png'),
  'hard-drive': require('../../assets/lucide/hard-drive.png'),
  headphones: require('../../assets/lucide/headphones.png'),
  hexagon: require('../../assets/lucide/hexagon.png'),
  inbox: require('../../assets/lucide/inbox.png'),
  info: require('../../assets/lucide/info.png'),
  key: require('../../assets/lucide/key.png'),
  keyboard: require('../../assets/lucide/keyboard.png'),
  languages: require('../../assets/lucide/languages.png'),
  layers: require('../../assets/lucide/layers.png'),
  'layout-grid': require('../../assets/lucide/layout-grid.png'),
  link: require('../../assets/lucide/link.png'),
  list: require('../../assets/lucide/list.png'),
  lock: require('../../assets/lucide/lock.png'),
  'message-square': require('../../assets/lucide/message-square.png'),
  mic: require('../../assets/lucide/mic.png'),
  monitor: require('../../assets/lucide/monitor.png'),
  moon: require('../../assets/lucide/moon.png'),
  package: require('../../assets/lucide/package.png'),
  palette: require('../../assets/lucide/palette.png'),
  'panel-left': require('../../assets/lucide/panel-left.png'),
  paperclip: require('../../assets/lucide/paperclip.png'),
  pause: require('../../assets/lucide/pause.png'),
  pencil: require('../../assets/lucide/pencil.png'),
  play: require('../../assets/lucide/play.png'),
  plug: require('../../assets/lucide/plug.png'),
  plus: require('../../assets/lucide/plus.png'),
  power: require('../../assets/lucide/power.png'),
  puzzle: require('../../assets/lucide/puzzle.png'),
  radio: require('../../assets/lucide/radio.png'),
  'refresh-cw': require('../../assets/lucide/refresh-cw.png'),
  search: require('../../assets/lucide/search.png'),
  server: require('../../assets/lucide/server.png'),
  settings: require('../../assets/lucide/settings.png'),
  'shield-check': require('../../assets/lucide/shield-check.png'),
  'sliders-horizontal': require('../../assets/lucide/sliders-horizontal.png'),
  smartphone: require('../../assets/lucide/smartphone.png'),
  sparkles: require('../../assets/lucide/sparkles.png'),
  square: require('../../assets/lucide/square.png'),
  'square-terminal': require('../../assets/lucide/square-terminal.png'),
  star: require('../../assets/lucide/star.png'),
  sun: require('../../assets/lucide/sun.png'),
  table: require('../../assets/lucide/table.png'),
  tag: require('../../assets/lucide/tag.png'),
  target: require('../../assets/lucide/target.png'),
  terminal: require('../../assets/lucide/terminal.png'),
  timer: require('../../assets/lucide/timer.png'),
  'trash-2': require('../../assets/lucide/trash-2.png'),
  'triangle-alert': require('../../assets/lucide/triangle-alert.png'),
  type: require('../../assets/lucide/type.png'),
  upload: require('../../assets/lucide/upload.png'),
  user: require('../../assets/lucide/user.png'),
  users: require('../../assets/lucide/users.png'),
  video: require('../../assets/lucide/video.png'),
  wrench: require('../../assets/lucide/wrench.png'),
  x: require('../../assets/lucide/x.png'),
  zap: require('../../assets/lucide/zap.png'),
} as const

/** Every icon name the kit can render from the Lucide set. */
export type IconName = keyof typeof GLYPHS

/**
 * Old (Mochi/Ionicons) names → Lucide names. `chevron-up`, `chevron-down`,
 * `chevron-forward` and `chevron-back` keep their own names, mapped below.
 */
const ALIASES: Record<string, IconName> = {
  menu: 'panel-left',
  close: 'x',
  add: 'plus',
  checkmark: 'check',
  'alert-circle': 'triangle-alert',
  'arrow-forward': 'chevron-right',
  refresh: 'refresh-cw',
  stop: 'square',
  'mic-outline': 'mic',
  'copy-outline': 'copy',
  'terminal-outline': 'square-terminal',
  'git-branch-outline': 'git-branch',
  'flash-outline': 'zap',
  'time-outline': 'clock',
  'timer-outline': 'timer',
  'chatbubble-outline': 'message-square',
  'sparkles-outline': 'sparkles',
  'cube-outline': 'package',
  'settings-outline': 'settings',
  'help-circle-outline': 'circle-help',
  'document-text-outline': 'file-text',
  'globe-outline': 'globe',
  'pencil-outline': 'pencil',
  'trash-outline': 'trash-2',
  'people-outline': 'users',
  'key-outline': 'key',
  'play-outline': 'play',
  'pause-outline': 'pause',
  'chevron-up': 'chevron-up',
  'chevron-down': 'chevron-down',
  'chevron-forward': 'chevron-right',
  'chevron-back': 'chevron-left',
}

/** Resolve a caller's name to a Lucide glyph name, or undefined for the fallback. */
function lucideNameFor(name: string): IconName | undefined {
  if (name in GLYPHS) return name as IconName
  return ALIASES[name]
}

/** Resolve a caller's name to a Lucide glyph, or undefined for the fallback. */
function glyphFor(name: string): number | undefined {
  const resolved = lucideNameFor(name)
  return resolved ? GLYPHS[resolved] : undefined
}

export function Icon({
  name,
  size = 20,
  color,
  style,
}: {
  name: string
  size?: number
  color?: string
  style?: StyleProp<ImageStyle>
}) {
  // Theme icon pack: 'lucide' → committed Lucide PNGs; 'ionicons' → Ionicons;
  // 'custom:icons/<folder>' → workspace PNG map with Lucide/Ionicons fallback.
  const extras = useThemeExtras()
  const pack = extras.icons.pack
  if (pack.startsWith('custom:icons/')) {
    const custom = getCustomIcons()
    if (custom.pack === pack) {
      const resolvedName = lucideNameFor(name)
      const uri =
        custom.icons[name] ?? (resolvedName ? custom.icons[resolvedName] : undefined)
      if (uri) {
        return (
          <Image
            source={{ uri }}
            style={[{ width: size, height: size, tintColor: color }, style]}
          />
        )
      }
    }
  }
  const glyph = glyphFor(name)
  if (pack !== 'ionicons' && glyph) {
    return <Image source={glyph} style={[{ width: size, height: size, tintColor: color }, style]} />
  }
  const ionName = name as keyof typeof Ionicons.glyphMap
  if (Object.prototype.hasOwnProperty.call(Ionicons.glyphMap, ionName)) {
    return <Ionicons name={ionName} size={size} color={color} style={style as StyleProp<TextStyle>} />
  }
  // Ionicons is missing some Lucide names (x, plus, check, panel-left, ...):
  // fall back to the Lucide glyph rather than rendering an empty box.
  if (glyph) {
    return <Image source={glyph} style={[{ width: size, height: size, tintColor: color }, style]} />
  }
  return <Ionicons name="help-circle-outline" size={size} color={color} style={style as StyleProp<TextStyle>} />
}
