import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'

/**
 * BYOK Groq fallback (Tier 2) + Whisper voice-to-action for the floating mic.
 *
 * The key lives in SecureStore (never AsyncStorage, never logs). The fallback
 * toggle is a plain preference. All callers must check the snapshot safety
 * flags before sending a screen image; this module itself only transports the
 * request the controller built.
 */

const KEY_STORAGE = 'moch.mobile.groq.key.v1'
const FALLBACK_PREF = 'moch.mobile.groq.fallback.v1'
const SECURE_KEY_SUB = 'hermes.mobile.groq.key.v1'
const BASE = 'https://api.groq.com/openai/v1'

export const GROQ_VISION_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct'
export const GROQ_WHISPER_MODEL = 'whisper-large-v3-turbo'

async function secureAvailable(): Promise<boolean> {
  try {
    return await SecureStore.isAvailableAsync()
  } catch {
    return false
  }
}

export async function getGroqKey(): Promise<string | null> {
  try {
    if (await secureAvailable()) {
      const v = await SecureStore.getItemAsync(SECURE_KEY_SUB)
      if (v) return v
    }
    return (await AsyncStorage.getItem(KEY_STORAGE)) || null
  } catch {
    return null
  }
}

export async function setGroqKey(value: string): Promise<void> {
  const key = value.trim()
  if (!key) {
    await clearGroqKey()
    return
  }
  try {
    if (await secureAvailable()) await SecureStore.setItemAsync(SECURE_KEY_SUB, key)
    else await AsyncStorage.setItem(KEY_STORAGE, key)
    // A previous plaintext fallback must not linger after SecureStore works.
    if (await secureAvailable()) await AsyncStorage.removeItem(KEY_STORAGE).catch(() => {})
  } catch (e) {
    await AsyncStorage.setItem(KEY_STORAGE, key)
    throw e instanceof Error ? e : new Error(String(e))
  }
}

export async function clearGroqKey(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(SECURE_KEY_SUB)
  } catch {}
  try {
    await AsyncStorage.removeItem(KEY_STORAGE)
  } catch {}
}

export async function getCloudFallbackEnabled(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(FALLBACK_PREF)) === '1'
  } catch {
    return false
  }
}

export async function setCloudFallbackEnabled(enabled: boolean): Promise<void> {
  try {
    await AsyncStorage.setItem(FALLBACK_PREF, enabled ? '1' : '0')
  } catch {}
}

export interface GroqCall {
  name: string
  args: unknown
}

export interface GroqStep {
  content: string
  calls: GroqCall[]
}

export interface GroqChatMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  content: string | Array<Record<string, unknown>>
}

export function messageCalls(raw: any): GroqCall[] {
  const calls = Array.isArray(raw?.tool_calls) ? raw.tool_calls : []
  const out: GroqCall[] = []
  for (const call of calls) {
    const fn = call?.function
    if (!fn?.name) continue
    let args: unknown = null
    const rawArgs = fn.arguments
    if (typeof rawArgs === 'string') {
      try {
        args = rawArgs.trim() ? JSON.parse(rawArgs) : {}
      } catch {
        args = null
      }
    } else if (rawArgs && typeof rawArgs === 'object') {
      args = rawArgs
    } else {
      args = {}
    }
    out.push({ name: String(fn.name), args })
  }
  return out
}

/** One OpenAI-compatible cloud step with the same 11 phone tools. */
export async function groqChatStep(
  messages: GroqChatMessage[],
  tools: readonly unknown[],
  timeoutMs = 120_000,
): Promise<GroqStep> {
  const key = await getGroqKey()
  if (!key) throw new Error('Groq API key is not configured (Settings → Mobile Control → Cloud fallback).')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: GROQ_VISION_MODEL,
        messages,
        tools,
        tool_choice: 'auto',
        temperature: 0,
        max_tokens: 512,
      }),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      let detail = text.slice(0, 240)
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } }
        detail = parsed.error?.message || detail
      } catch {}
      throw new Error(`Groq ${res.status}: ${detail}`)
    }
    const json = JSON.parse(text) as any
    const message = json?.choices?.[0]?.message ?? {}
    return {
      content: typeof message.content === 'string' ? message.content : '',
      calls: messageCalls(message),
    }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw new Error('Groq request timed out')
    throw e instanceof Error ? e : new Error(String(e))
  } finally {
    clearTimeout(timer)
  }
}

/** Fast voice-to-action STT with the BYOK Groq key. */
export async function transcribeGroqWhisper(uri: string): Promise<string> {
  const key = await getGroqKey()
  if (!key) throw new Error('Groq API key is not configured')
  const file = uri.split('?')[0].split('/').pop() || `ptt-${Date.now()}.m4a`
  const lower = file.toLowerCase()
  const type = lower.endsWith('.wav')
    ? 'audio/wav'
    : lower.endsWith('.mp3')
      ? 'audio/mpeg'
      : lower.endsWith('.ogg')
        ? 'audio/ogg'
        : lower.endsWith('.webm')
          ? 'audio/webm'
          : 'audio/mp4'
  const form = new FormData()
  form.append('file', { uri, name: file, type } as any)
  form.append('model', GROQ_WHISPER_MODEL)
  form.append('response_format', 'json')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  try {
    const res = await fetch(`${BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form as any,
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`Groq Whisper ${res.status}: ${text.slice(0, 240)}`)
    let transcript = ''
    try {
      transcript = String((JSON.parse(text) as { text?: string }).text ?? '')
    } catch {
      transcript = text
    }
    return transcript.trim()
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw new Error('Groq Whisper timed out')
    throw e instanceof Error ? e : new Error(String(e))
  } finally {
    clearTimeout(timer)
  }
}

/** True when cloud fallback is both switched on and has a key. */
export async function groqFallbackReady(): Promise<{ ok: boolean; hasKey: boolean; enabled: boolean }> {
  const [key, enabled] = await Promise.all([getGroqKey(), getCloudFallbackEnabled()])
  const hasKey = !!key && key.trim().length > 0
  return { ok: hasKey && enabled, hasKey, enabled }
}
