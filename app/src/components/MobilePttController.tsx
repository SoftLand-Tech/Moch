import React, { useEffect, useRef } from 'react'
import { Platform } from 'react-native'
import { AudioModule, RecordingPresets, useAudioRecorder, type RecordingOptions } from 'expo-audio'
import { mobileVoiceAtom } from '../lib/mobileControl'
import { getGroqKey, transcribeGroqWhisper } from '../lib/mobileGroq'
import { transcribeRecording } from '../lib/voice'
import { runMobileGoal } from '../lib/mobileAgent'

const REC_OPTIONS: RecordingOptions = { ...RecordingPresets.HIGH_QUALITY, isMeteringEnabled: true }

/**
 * Root-mounted push-to-talk receiver for the floating accessibility pill.
 *
 * The native overlay emits `mochMobilePttDown` on press and `mochMobilePttUp`
 * on release. This component records with expo-audio (the same path the chat
 * composer uses), transcribes through Groq Whisper when a BYOK key exists
 * (else the gateway's configured STT), and hands the transcript to the
 * three-tier controller as the goal.
 *
 * Renders null; it is a listener only.
 */
export function MobilePttController() {
  const recorder = useAudioRecorder(REC_OPTIONS)
  const recording = useRef(false)
  const finishing = useRef(false)
  const recorderRef = useRef(recorder)

  useEffect(() => {
    recorderRef.current = recorder
  }, [recorder])

  useEffect(() => {
    let aliveSub: { remove(): void } | null = null
    let downSub: { remove(): void } | null = null
    let emitter: { addListener(name: string, cb: (e: any) => void): { remove(): void } } | null = null
    try {
      const rn = require('react-native') as {
        DeviceEventEmitter?: { addListener(name: string, cb: (e: any) => void): { remove(): void } }
      }
      emitter = rn.DeviceEventEmitter ?? null
    } catch {
      emitter = null
    }

    const onDown = () => {
      void (async () => {
        if (recording.current || finishing.current) return
        const busy = mobileVoiceAtom.get().busy
        if (busy) return
        try {
          const st = await AudioModule.requestRecordingPermissionsAsync()
          if (!st.granted) {
            mobileVoiceAtom.set({ busy: null, error: 'Microphone permission is required.' })
            return
          }
          await recorderRef.current.prepareToRecordAsync()
          recorderRef.current.record()
          recording.current = true
          mobileVoiceAtom.set({ busy: 'recording', error: null })
        } catch (e) {
          recording.current = false
          mobileVoiceAtom.set({ busy: null, error: e instanceof Error ? e.message : String(e) })
        }
      })()
    }

    const onUp = () => {
      void (async () => {
        if (!recording.current || finishing.current) return
        recording.current = false
        finishing.current = true
        mobileVoiceAtom.set({ busy: 'transcribing', error: null })
        let uri: string | null = null
        try {
          await recorderRef.current.stop()
          uri = recorderRef.current.uri ?? null
        } catch {
          uri = recorderRef.current.uri ?? null
        }
        try {
          if (!uri) throw new Error('Recording file missing')
          let transcript: string
          const groqKey = await getGroqKey()
          if (groqKey) {
            transcript = await transcribeGroqWhisper(uri)
          } else {
            transcript = (await transcribeRecording(uri)).transcript
          }
          transcript = transcript.trim()
          if (!transcript) throw new Error('No speech detected — try again, closer to the mic.')
          mobileVoiceAtom.set({ busy: null, error: null })
          finishing.current = false
          void runMobileGoal(transcript)
        } catch (e) {
          finishing.current = false
          mobileVoiceAtom.set({ busy: null, error: e instanceof Error ? e.message : String(e) })
        }
      })()
    }

    if (emitter) {
      downSub = emitter.addListener('mochMobilePttDown', onDown)
      aliveSub = emitter.addListener('mochMobilePttUp', onUp)
    }
    return () => {
      downSub?.remove()
      aliveSub?.remove()
    }
  }, [])

  // Keep the platform import in the bundle dependencies; expo-audio handles
  // Android/iOS differences and this component is Android-only in practice.
  if (Platform.OS === 'web') return null
  return null
}
