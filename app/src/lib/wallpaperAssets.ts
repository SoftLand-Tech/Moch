/**
 * Bundled wallpaper presets for the UI backdrop (Slice 4B).
 *
 * Kept out of theme.ts so the token module stays free of image `require()`s
 * and can be loaded by the Node test runner. Preset ids are validated by
 * `WALLPAPER_PRESET_IDS` in theme.ts.
 */
import type { ThemeWallpaper, WallpaperPresetId } from './theme'

export const WALLPAPER_ASSETS: Record<WallpaperPresetId, number> = {
  aurora: require('../../assets/wallpapers/aurora.jpg'),
  sunrise: require('../../assets/wallpapers/sunrise.jpg'),
  forest: require('../../assets/wallpapers/forest.jpg'),
  dusk: require('../../assets/wallpapers/dusk.jpg'),
  ocean: require('../../assets/wallpapers/ocean.jpg'),
  paper: require('../../assets/wallpapers/paper.jpg'),
}

/**
 * Resolve a theme wallpaper to an RN image source: preset asset or custom
 * workspace file URI (`custom:images/<file>` → `<imagesDir>/<file>`).
 * Returns null for `{ kind: 'none' }`.
 */
export function wallpaperImageSource(
  wallpaper: ThemeWallpaper,
  imagesDir: string,
): number | { uri: string } | null {
  if (wallpaper.kind === 'preset') return WALLPAPER_ASSETS[wallpaper.preset] ?? null
  if (wallpaper.kind === 'image') {
    const file = wallpaper.source.slice('custom:images/'.length)
    const base = imagesDir.endsWith('/') ? imagesDir.slice(0, -1) : imagesDir
    return { uri: `${base}/${file}` }
  }
  return null
}
