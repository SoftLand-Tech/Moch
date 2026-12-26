/**
 * Import device assets into the shared workspace theme folders (Slice 4B).
 *
 * The guest agent sees these directories as `/workspace/moch-theme/{fonts,
 * images,icons}/`; on the host they live at
 * `<documentDirectory>.hermes/workspace/moch-theme/{fonts,images,icons}/`
 * (see `themeWorkspaceDirs` in theme.ts). Fonts are copied as `.ttf`/`.otf`
 * and returned as `custom:fonts/<file>` refs; picked wallpaper images are
 * normalized to compressed JPEG (max width 1280) and returned as
 * `custom:images/<file>` refs.
 */
import * as DocumentPicker from 'expo-document-picker'
import * as ImagePicker from 'expo-image-picker'
import * as FileSystem from 'expo-file-system/legacy'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'
import { themeWorkspaceDirs } from './theme'

const FONT_EXT_RE = /\.(ttf|otf)$/i
const SAFE_FONT_NAME_RE = /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}\.(ttf|otf)$/i
const SAFE_ICON_FOLDER_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_WALLPAPER_WIDTH = 1280
const MAX_FONT_BYTES = 20 * 1024 * 1024
const MAX_WALLPAPER_BYTES = 10 * 1024 * 1024
const WALLPAPER_COMPRESS = 0.85

export interface ImportedThemeAsset {
  ref: string
  label: string
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requireDocumentDirectory(): void {
  const doc = FileSystem.documentDirectory
  if (typeof doc !== 'string' || !doc) {
    throw new Error('Device storage is unavailable; cannot import theme assets.')
  }
}

function withSlash(dir: string): string {
  return dir.endsWith('/') ? dir : `${dir}/`
}

async function assertFileSignature(uri: string, kind: 'font' | 'image'): Promise<void> {
  const info = await FileSystem.getInfoAsync(uri)
  const size = info.exists ? info.size : 0
  const limit = kind === 'font' ? MAX_FONT_BYTES : MAX_WALLPAPER_BYTES
  if (size > limit) {
    throw new Error(
      kind === 'font'
        ? 'That font is larger than 20 MB. Choose a smaller .ttf/.otf file.'
        : 'That image is larger than 10 MB. Choose a smaller PNG/JPEG/WebP image.',
    )
  }
  const head = await FileSystem.readAsStringAsync(uri, { encoding: 'base64', position: 0, length: 16 })
  const prefix = head.slice(0, 24)
  const ok =
    kind === 'font'
      ? prefix.startsWith('AAEAAA') || prefix.startsWith('T1RUTw') || prefix.startsWith('OTTO')
      : prefix.startsWith('iVBORw0KGgo') || prefix.startsWith('/9j/') || prefix.startsWith('UklGR')
  if (!ok) {
    throw new Error(
      kind === 'font'
        ? 'That file does not look like a TTF/OTF font.'
        : 'That file does not look like a PNG/JPEG/WebP image.',
    )
  }
}

async function ensureDir(dir: string): Promise<void> {
  const target = withSlash(dir)
  try {
    await FileSystem.makeDirectoryAsync(target, { intermediates: true })
  } catch {
    try {
      const info = await FileSystem.getInfoAsync(target)
      if (info.exists && info.isDirectory) return
    } catch {
      // fall through to the descriptive error below
    }
    throw new Error(`Could not create the theme asset folder ${target}.`)
  }
}

function sanitizeFontFilename(originalName: string, kind: 'body' | 'mono'): string {
  const base = (originalName.split(/[\\/]/).pop() ?? originalName).trim()
  if (!FONT_EXT_RE.test(base)) {
    throw new Error(
      `Unsupported file "${base || originalName}". Choose a .ttf or .otf font file.`,
    )
  }
  const extMatch = /\.(ttf|otf)$/i.exec(base)
  const ext = extMatch ? extMatch[1].toLowerCase() : 'ttf'
  const rawStem = extMatch ? base.slice(0, base.length - extMatch[0].length) : base
  let stem = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/^[-._]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 96)
  stem = stem.replace(/\.:+$/, '')
  if (!stem) stem = kind === 'mono' ? 'mono-font' : 'font'
  if (!SAFE_FONT_NAME_RE.test(`${stem}.${ext}`)) {
    stem = stem.replace(/[^A-Za-z0-9_-]/g, '') || 'font'
  }
  return `${stem}.${ext}`
}

async function uniqueDestination(
  dir: string,
  filename: string,
): Promise<{ path: string; name: string }> {
  const baseDir = withSlash(dir)
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const ext = dot > 0 ? filename.slice(dot) : ''
  let candidate = filename
  for (let suffix = 1; suffix < 1000; suffix++) {
    const path = `${baseDir}${candidate}`
    try {
      const info = await FileSystem.getInfoAsync(path)
      if (!info.exists) return { path, name: candidate }
    } catch {
      return { path, name: candidate }
    }
    candidate = `${stem}-${suffix + 1}${ext}`
  }
  const name = `${stem}-${Date.now()}${ext}`
  return { path: `${baseDir}${name}`, name }
}

/**
 * Pick a .ttf/.otf file from the device and copy it into
 * `workspace/moch-theme/fonts/`. Returns null when the user cancels.
 */
export async function pickAndImportFont(
  kind: 'body' | 'mono',
): Promise<ImportedThemeAsset | null> {
  requireDocumentDirectory()
  const dirs = themeWorkspaceDirs()
  await ensureDir(dirs.fonts)

  const result = await DocumentPicker.getDocumentAsync({
    type: [
      'font/ttf',
      'font/otf',
      'application/x-font-ttf',
      'application/font-sfnt',
      'application/octet-stream',
      '*/*',
    ],
    copyToCacheDirectory: true,
    multiple: false,
  })
  if (result.canceled || !result.assets?.length) return null
  const asset = result.assets[0]
  const originalName = asset.name || (kind === 'mono' ? 'mono-font.ttf' : 'font.ttf')
  const safeName = sanitizeFontFilename(originalName, kind)
  await assertFileSignature(asset.uri, 'font')
  const dest = await uniqueDestination(dirs.fonts, safeName)
  try {
    await FileSystem.copyAsync({ from: asset.uri, to: dest.path })
  } catch (error) {
    throw new Error(`Could not copy the font into the workspace: ${errMessage(error)}`)
  }
  return {
    ref: `custom:fonts/${dest.name}`,
    label: originalName,
  }
}

/**
 * Pick an image from the device photo library, normalize it to a compressed
 * JPEG (max width 1280), and save it under `workspace/moch-theme/images/`.
 * Returns null when the user cancels.
 */
export async function pickAndImportWallpaper(): Promise<ImportedThemeAsset | null> {
  requireDocumentDirectory()
  const dirs = themeWorkspaceDirs()
  await ensureDir(dirs.images)

  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync()
  if (!perm.granted) {
    throw new Error('Photo library permission is required to choose a wallpaper image.')
  }

  const picked = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    quality: WALLPAPER_COMPRESS,
  })
  if (picked.canceled || !picked.assets?.length) return null
  const asset = picked.assets[0]

  let preparedUri: string
  try {
    const ctx = ImageManipulator.manipulate(asset.uri)
    if (typeof asset.width === 'number' && asset.width > MAX_WALLPAPER_WIDTH) {
      ctx.resize({ width: MAX_WALLPAPER_WIDTH })
    }
    const rendered = await ctx.renderAsync()
    const saved = await rendered.saveAsync({
      compress: WALLPAPER_COMPRESS,
      format: SaveFormat.JPEG,
    })
    preparedUri = saved.uri
  } catch (error) {
    throw new Error(`Could not prepare the wallpaper image: ${errMessage(error)}`)
  }

  await assertFileSignature(preparedUri, 'image')
  const dest = await uniqueDestination(dirs.images, `wallpaper-${Date.now()}.jpg`)
  try {
    await FileSystem.copyAsync({ from: preparedUri, to: dest.path })
  } catch (error) {
    throw new Error(`Could not save the wallpaper image: ${errMessage(error)}`)
  }
  return {
    ref: `custom:images/${dest.name}`,
    label: asset.fileName || dest.name,
  }
}

/** List custom font refs already present in `workspace/moch-theme/fonts/`. */
export async function listWorkspaceFonts(): Promise<string[]> {
  try {
    const dir = withSlash(themeWorkspaceDirs().fonts)
    const entries = await FileSystem.readDirectoryAsync(dir)
    if (!Array.isArray(entries)) return []
    return entries
      .filter(
        (name): name is string =>
          typeof name === 'string' && SAFE_FONT_NAME_RE.test(name) && !name.includes('..'),
      )
      .sort((a, b) => a.localeCompare(b))
      .map((name) => `custom:fonts/${name}`)
  } catch {
    return []
  }
}

/** List custom icon pack refs (folders) in `workspace/moch-theme/icons/`. */
export async function listCustomIconPacks(): Promise<string[]> {
  try {
    const dir = withSlash(themeWorkspaceDirs().icons)
    const entries = await FileSystem.readDirectoryAsync(dir)
    if (!Array.isArray(entries)) return []
    const folders = entries
      .filter((name): name is string => typeof name === 'string' && SAFE_ICON_FOLDER_RE.test(name))
      .sort((a, b) => a.localeCompare(b))
    const out: string[] = []
    for (const folder of folders) {
      try {
        const info = await FileSystem.getInfoAsync(`${dir}${folder}`)
        if (!info.exists || info.isDirectory === false) continue
      } catch {
        // Best-effort directory probe; keep the folder if it cannot be checked.
      }
      out.push(`custom:icons/${folder}`)
    }
    return out
  } catch {
    return []
  }
}
