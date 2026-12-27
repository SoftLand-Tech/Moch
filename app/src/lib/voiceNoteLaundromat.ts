/**
 * Voice Note Laundromat — recognize shared audio notes (WhatsApp/Telegram/
 * Signal voice memos etc.), stage a 1-tap cleanup prompt, and play back
 * spoken replies respecting the user's locale.
 *
 * Node-safe at module scope (same contract as shareIn.ts): voice.ts, strings.ts,
 * and expo-speech load lazily behind dynamic imports so scripts/ can test the
 * pure helpers in plain Node.
 */

import { atom } from 'nanostores'

export type VoiceNoteLocale = 'en' | 'ar' | 'zh' | 'fr'

/**
 * True while a spoken reply (gateway TTS or on-device expo-speech) is actually
 * audible. Driven by playback completion/stop events instead of optimistic
 * "we called speak" state, so the UI never sticks on Stop after audio ends.
 * Gateway playback also flips the shared `ttsPlaying` atom; this atom covers
 * BOTH paths for the voice-reply surfaces (chat strip, KitchenSheet).
 */
export const voiceReplyPlaying = atom(false)

// Monotonic token guarding overlapping speak calls. playUri stops any prior
// playback when a new clip starts, so an older call's completion continuation
// must not reset the atom while the newer clip is still speaking.
let speakGeneration = 0

export const VOICE_NOTE_EXTS = new Set([
  '.ogg',
  '.opus',
  '.m4a',
  '.3gp',
  '.amr',
  '.wav',
  '.mp3',
])

const VOICE_NOTE_MIMES = new Set([
  'audio/ogg',
  'audio/opus',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/3gpp',
  'audio/3gp',
  'audio/amr',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mpeg',
  'audio/mp3',
])

export const VOICE_NOTE_PROMPT_DEFAULT =
  "Transcribe, extract clear action items, and draft a concise reply in the sender's language."

const PROMPTS: Record<VoiceNoteLocale, string> = {
  en: VOICE_NOTE_PROMPT_DEFAULT,
  ar: 'فرّغ هذه الرسالة الصوتية، واستخرج خطوات العمل الواضحة، واقترح ردًا مختصرًا بلغة المرسل.',
  zh: '请转写这段语音留言，提取清晰的待办事项，并用发送者的语言起草简短回复。',
  fr: "Transcris cette note vocale, extrais les actions claires et rédige une réponse concise dans la langue de l'expéditeur.",
}

const BCP47_FOR_LOCALE: Record<VoiceNoteLocale, string> = {
  en: 'en-US',
  ar: 'ar-SA',
  zh: 'zh-CN',
  fr: 'fr-FR',
}

export interface VoiceNoteCandidate {
  name?: string
  uri?: string
  mime?: string
}

function extFrom(value: string | undefined): string {
  if (!value) return ''
  const clean = value.split('?')[0]?.split('#')[0] ?? ''
  const base = clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return ''
  return base.slice(dot).toLowerCase()
}

function normalizeMime(mime: string | undefined): string {
  if (!mime) return ''
  return mime.split(';')[0]?.trim().toLowerCase() ?? ''
}

/** True when an attachment looks like a shareable voice note / audio memo. */
export function isVoiceNoteFile(file: VoiceNoteCandidate): boolean {
  const nameExt = extFrom(file.name)
  if (nameExt && VOICE_NOTE_EXTS.has(nameExt)) return true
  const uriExt = extFrom(file.uri)
  if (uriExt && VOICE_NOTE_EXTS.has(uriExt)) return true
  const mime = normalizeMime(file.mime)
  return !!mime && VOICE_NOTE_MIMES.has(mime)
}

/** Filter shared files down to voice-note audio attachments. */
export function findVoiceNotes<T extends VoiceNoteCandidate>(files: readonly T[]): T[] {
  return files.filter(isVoiceNoteFile)
}

/**
 * Build a 1-tap prompt for the composer (never auto-sends — the user reviews
 * the draft and taps Send).
 */
export function buildVoiceNotePrompt(
  files: readonly VoiceNoteCandidate[],
  locale: VoiceNoteLocale = 'en',
): string {
  const base = PROMPTS[locale] ?? VOICE_NOTE_PROMPT_DEFAULT
  const names = files
    .map((f) => (f.name ?? '').trim())
    .filter((n) => n.length > 0)
  if (names.length <= 1) return base
  return `${base}\n\n(${names.join(', ')})`
}

/** Map app locale (with lightweight Arabic/CJK script hint) to BCP-47. */
export function speechLocaleTag(locale: VoiceNoteLocale = 'en', text = ''): string {
  const sample = text.slice(0, 400)
  if (/[\u0600-\u06FF]/.test(sample)) return 'ar-SA'
  if (/[\u4E00-\u9FFF]/.test(sample)) return 'zh-CN'
  return BCP47_FOR_LOCALE[locale] ?? 'en-US'
}

/**
 * Trigger a spoken reply respecting localeAtom: tries the gateway TTS first
 * (when available) and falls back cleanly to on-device expo-speech with a
 * BCP-47 language tag.
 *
 * Resolves when playback has actually FINISHED (or was stopped / failed), not
 * when it starts. Also owns the shared {@link voiceReplyPlaying} atom: set true
 * as soon as audio starts and reset on every terminal path, so callers can
 * render Stop/Play from state without getting stuck. `'none'` means nothing
 * could be spoken (empty text or both engines unavailable).
 */
export async function speakVoiceReply(
  rawText: string,
  opts?: { locale?: VoiceNoteLocale; preferDevice?: boolean },
): Promise<'gateway' | 'device' | 'none'> {
  const text = rawText.trim()
  if (!text) return 'none'

  // Claim the current generation; any older in-flight speak becomes stale and
  // must not touch the shared playing atom when its (interrupted) playback
  // settles.
  const gen = ++speakGeneration
  const isCurrent = () => gen === speakGeneration

  let locale: VoiceNoteLocale = opts?.locale ?? 'en'
  if (!opts?.locale) {
    try {
      const strings = await import('./strings')
      locale = strings.localeAtom.get()
    } catch {
      locale = 'en'
    }
  }

  if (!opts?.preferDevice) {
    try {
      const voice = await import('./voice')
      if (isCurrent()) voiceReplyPlaying.set(true)
      await voice.speakText(text.slice(0, 3000))
      // playUri resolves once playback has STARTED (expo-audio), not when the
      // clip ends. Wait for the shared ttsPlaying atom to flip back to false
      // (playbackStatusUpdate didJustFinish, or a stopTts from a newer play).
      await waitForGatewayPlaybackEnd(voice.ttsPlaying)
      if (isCurrent()) voiceReplyPlaying.set(false)
      return 'gateway'
    } catch {
      // Gateway TTS/playback unavailable — reset and fall through to on-device
      // speech so spoken playback still works offline or in OpenCode mode
      // without the Hermes TTS route.
      if (isCurrent()) voiceReplyPlaying.set(false)
    }
  }

  try {
    const Speech = await import('expo-speech')
    Speech.stop()
    if (isCurrent()) voiceReplyPlaying.set(true)
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        Speech.speak(text.slice(0, 2000), {
          language: speechLocaleTag(locale, text),
          onDone: finish,
          onStopped: finish,
          onError: finish,
        })
      } catch {
        finish()
      }
    })
    if (isCurrent()) voiceReplyPlaying.set(false)
    return 'device'
  } catch {
    if (isCurrent()) voiceReplyPlaying.set(false)
    return 'none'
  }
}

/**
 * Wait until the gateway `ttsPlaying` atom is false. speakText's playUri sets
 * it true synchronously before resolving, but the player can in theory end in
 * the same tick, so re-check immediately after subscribing to avoid hanging.
 */
async function waitForGatewayPlaybackEnd(ttsPlaying: { get(): boolean; listen(cb: (v: boolean) => void): () => void }): Promise<void> {
  if (!ttsPlaying.get()) return
  await new Promise<void>((resolve) => {
    let unsub: (() => void) | null = null
    const check = (playing: boolean) => {
      if (!playing) {
        unsub?.()
        resolve()
      }
    }
    unsub = ttsPlaying.listen(check)
    check(ttsPlaying.get())
  })
}

/** Stop any active gateway or on-device speech playback. */
export async function stopVoiceReply(): Promise<void> {
  // Invalidate any in-flight speak continuation so its settled callback can't
  // flip the atom back to true after the user explicitly stopped playback.
  speakGeneration++
  try {
    const voice = await import('./voice')
    voice.stopTts()
  } catch {
    // non-fatal
  }
  try {
    const Speech = await import('expo-speech')
    Speech.stop()
  } catch {
    // non-fatal
  }
  voiceReplyPlaying.set(false)
}
