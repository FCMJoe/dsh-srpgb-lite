/**
 * voice-runtime.js —— 纯 TUI 原生三组独立语音控制器（零浏览器 / 零显存占用）
 *
 * 三组彼此独立、随时热切的开关：
 *   A1 收音三档 (`micMode`)：'always_on'（常开实时监听 + 双层回声抑制） | 'ptt'（按住说话，默认 CapsLock） | 'off'（关麦并释放句柄）
 *   A2 识别双选 (`sttProvider`)：'sensevoice-local'（DSH 内置本地 INT8 CPU） | 'deepseek-asr'（云端零下载）
 *   A3 播报开关与 5 音色 (`ttsMuted` + `ttsVoice`)：
 *      - 一键静音 (`ttsMuted: true`，只听我说、AI 不出声，且绝不污染回声参考队列)
 *      - 5 种音色：云端女声 'stella'、云端男声 'tide' | Win10 OneCore 离线女声 'Huihui'、'Yaoyao'、男声 'Kangkang'
 */

import { createDuplexVad, isSelfEchoTranscript } from './voice-duplex.js'
import { transcribeWav, getTtsService, disposeCustomSenseVoiceProvider } from './voice.js'
import { DEFAULT_PTT_KEY } from './native-bridge.js'

export const MIC_MODES = ['always_on', 'ptt', 'off']
export const STT_PROVIDERS = ['sensevoice-local', 'deepseek-asr']
export const TTS_VOICES = [
  { id: 'Huihui', label: '慧慧(离线女)', kind: 'win10-onecore', gender: 'female' },
  { id: 'Yaoyao', label: '瑶瑶(离线女)', kind: 'win10-onecore', gender: 'female' },
  { id: 'Kangkang', label: '康康(离线男)', kind: 'win10-onecore', gender: 'male' },
  { id: 'stella', label: 'Stella(云端女)', kind: 'dsh-cloud', gender: 'female' },
  { id: 'tide', label: 'Tide(云端男)', kind: 'dsh-cloud', gender: 'male' },
]

export function normalizeMicMode(v) {
  const s = String(v || '').trim().toLowerCase()
  return MIC_MODES.includes(s) ? s : 'off'
}

export function normalizeSttProvider(v) {
  const s = String(v || '').trim().toLowerCase()
  return s === 'deepseek-asr' ? 'deepseek-asr' : 'sensevoice-local'
}

export function normalizeTtsVoice(v) {
  const raw = String(v || '').trim()
  const hit = TTS_VOICES.find((x) => x.id.toLowerCase() === raw.toLowerCase())
  return hit ? hit.id : 'Huihui'
}

export function nextInCycle(list, current) {
  const idx = list.indexOf(current)
  return list[(idx + 1) % list.length]
}

export function wrapPcm16BytesToWav(pcmBytes, sampleRate = 24000, channels = 1) {
  const raw = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes || [])
  const dataBytes = raw.length - (raw.length % 2)
  const sr = Math.max(8000, Number(sampleRate) || 24000)
  const ch = Math.max(1, Math.min(2, Number(channels) || 1))
  const blockAlign = ch * 2
  const byteRate = sr * blockAlign
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(ch, 22)
  buf.writeUInt32LE(sr, 24)
  buf.writeUInt32LE(byteRate, 28)
  buf.writeUInt16LE(blockAlign, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  if (dataBytes > 0) raw.copy(buf, 44, 0, dataBytes)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function isRiffWavBuffer(buf) {
  return Boolean(
    buf &&
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45
  )
}

async function collectTtsAudioBytes(streamOrObj, signal) {
  if (streamOrObj && typeof streamOrObj[Symbol.asyncIterator] === 'function') {
    const chunks = []
    for await (const chunk of streamOrObj) {
      if (signal?.aborted) break
      if (chunk && chunk.byteLength > 0) {
        chunks.push(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk))
      }
    }
    return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0)
  }
  const direct = streamOrObj?.wavBytes || streamOrObj?.audio || streamOrObj
  if (direct && (direct instanceof Uint8Array || Buffer.isBuffer(direct))) {
    return Buffer.from(direct)
  }
  return null
}

export function encodePcm16ToWav(int16Samples, sampleRate = 16000) {
  const pcm = int16Samples instanceof Int16Array ? int16Samples : Int16Array.from(int16Samples || [])
  const dataBytes = pcm.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < pcm.length; i++) {
    buf.writeInt16LE(pcm[i], 44 + i * 2)
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

export class NativeVoiceRuntime {
  constructor({
    ctx,
    native,
    getConfig,
    onUiState,
    onBargeIn,
    onTranscript,
    transcribeImpl = null,
    log = () => {},
  }) {
    this.ctx = ctx
    this.native = native
    this.getConfig = getConfig
    this.onUiState = onUiState || (() => {})
    this.onBargeIn = onBargeIn || (() => {})
    this.onTranscript = onTranscript || (() => {})
    this.transcribeImpl = transcribeImpl
    this.log = log

    this.frameSeq = 0
    this.pttFrames = []
    this.pttHeld = false
    this.ttsSpeaking = false
    this._ttsAbortController = null
    this.recentSpoken = [] // [{ text, ts }] 仅记录真实外放文本，供 Layer-B 10s n-gram 自回声抑制使用
    this.disposed = false

    this.vad = createDuplexVad({
      sampleRate: 16000,
      onSpeechStart: ({ bargeIn }) => {
        this.onUiState({ speaking: true, bargeIn })
      },
      onTtsBargeIn: () => {
        this.stopSpeaking().catch(() => {})
        this.onBargeIn()
      },
      onUtterance: ({ frames, startedDuringTts }) => {
        this.onUiState({ speaking: false })
        const total = frames.reduce((s, f) => s + f.length, 0)
        const merged = new Int16Array(total)
        let off = 0
        for (const f of frames) {
          merged.set(f, off)
          off += f.length
        }
        this._processUtterancePcm(merged, { mode: 'always_on', startedDuringTts }).catch((err) => {
          this.onUiState({ transcribing: false, lastError: String(err?.message ?? err) })
        })
      },
    })

    this._bindNativeEvents()
  }

  _bindNativeEvents() {
    if (!this.native || typeof this.native.on !== 'function') return

    this._onMicPcm = (ev) => {
      if (this.disposed || !ev?.pcmBase64) return
      const cfg = this.getConfig()
      const mode = normalizeMicMode(cfg.micMode)
      if (mode === 'off') return

      const rawBuf = Buffer.from(ev.pcmBase64, 'base64')
      const sampleCount = Math.floor(rawBuf.length / 2)
      const samples = new Int16Array(sampleCount)
      for (let i = 0; i < sampleCount; i++) {
        samples[i] = rawBuf.readInt16LE(i * 2)
      }

      this.onUiState({
        listening: true,
        rms: Number(ev.rms) || 0,
        rmsPct: Number(ev.rmsPct) || 0,
      })

      if (mode === 'ptt') {
        if (this.pttHeld) {
          this.pttFrames.push(samples)
          if (this.pttFrames.length > 500) this.pttFrames.shift()
        }
        return
      }

      const step = 320
      for (let pos = 0; pos + step <= samples.length; pos += step) {
        const frame20 = samples.subarray(pos, pos + step)
        const idx = this.frameSeq++
        this.vad.pushFrame(frame20, idx, Date.now())
      }
    }

    this._onPttState = (ev) => {
      if (this.disposed) return
      const held = Boolean(ev?.held)
      this.pttHeld = held
      if (held) {
        this.pttFrames = []
        this.stopSpeaking().catch(() => {})
        this.onUiState({ speaking: true, lastError: '' })
      } else if (ev?.cancelled === true) {
        this.pttFrames = []
        this.onUiState({ speaking: false })
      } else {
        this.onUiState({ speaking: false })
        this.flushPttUtterance()
      }
    }

    this._onTtsState = (ev) => {
      if (this.disposed) return
      this.ttsSpeaking = Boolean(ev?.speaking)
      this.vad.setTtsState({ speaking: this.ttsSpeaking, nowMs: Date.now() })
    }

    this.native.on('mic_pcm', this._onMicPcm)
    this.native.on('ptt_state', this._onPttState)
    this.native.on('tts_state', this._onTtsState)
  }

  async applyConfig(cfg = this.getConfig()) {
    if (this.disposed) return { ok: false, disposed: true }
    const mode = normalizeMicMode(cfg.micMode)
    const pttKey = String(cfg.pttKey || DEFAULT_PTT_KEY).trim() || DEFAULT_PTT_KEY
    if (cfg.ttsMuted && this.ttsSpeaking) {
      await this.stopSpeaking()
    }
    if (this.native?.micConfig) {
      const res = await this.native.micConfig({ mode, pttKey }).catch((err) => ({ ok: false, error: err.message }))
      this.onUiState({
        listening: mode !== 'off' && Boolean(res?.handleOpen ?? (mode !== 'off')),
        speaking: mode === 'ptt' ? this.pttHeld : false,
        rms: mode === 'off' ? 0 : undefined,
        rmsPct: mode === 'off' ? 0 : undefined,
      })
      return res
    }
    this.onUiState({ listening: mode !== 'off', speaking: false })
    return { ok: true, mode, pttKey, handleOpen: mode !== 'off' }
  }

  flushPttUtterance() {
    if (!this.pttFrames.length) {
      this.vad.flush(this.frameSeq)
      return false
    }
    const frames = this.pttFrames.splice(0)
    const total = frames.reduce((s, f) => s + f.length, 0)
    if (total < 1600) return false
    const merged = new Int16Array(total)
    let off = 0
    for (const f of frames) {
      merged.set(f, off)
      off += f.length
    }
    this._processUtterancePcm(merged, { mode: 'ptt', startedDuringTts: false }).catch((err) => {
      this.onUiState({ transcribing: false, lastError: String(err?.message ?? err) })
    })
    return true
  }

  async _processUtterancePcm(pcm16, meta = {}) {
    if (this.disposed || !pcm16 || pcm16.length < 1200) return null
    const wavBytes = encodePcm16ToWav(pcm16, 16000)
    return this.processWavBytes(wavBytes, meta)
  }

  async processWavBytes(wavBytes, meta = {}) {
    const cfg = this.getConfig()
    this.onUiState({ transcribing: true, lastError: '' })
    try {
      const fn = this.transcribeImpl || transcribeWav
      const sttRes = await fn({
        ctx: this.ctx,
        wavBytes,
        config: cfg,
      })
      const text = String(sttRes?.text || '').trim()
      if (!text) {
        this.onUiState({ transcribing: false })
        return { ignored: true, reason: 'empty_transcript' }
      }

      if (meta.mode !== 'ptt') {
        const echo = isSelfEchoTranscript(text, this.recentSpoken, Date.now(), 10000)
        if (echo.isEcho) {
          this.log(`已过滤扬声器自回声 (score=${echo.score}): "${text}"`)
          this.onUiState({ transcribing: false })
          return { ignored: true, reason: 'self_echo', score: echo.score, text }
        }
      }

      this.onUiState({
        transcribing: false,
        lastText: text,
        lastSttMs: sttRes?.sttMs || 0,
      })

      const handled = await this.onTranscript(text, {
        provider: sttRes?.provider || cfg.sttProvider,
        sttMs: sttRes?.sttMs || 0,
        mode: meta.mode || cfg.micMode,
      })
      return { ignored: false, text, provider: sttRes?.provider, sttMs: sttRes?.sttMs, handled }
    } catch (err) {
      const msg = String(err?.message ?? err)
      this.onUiState({ transcribing: false, lastError: msg })
      throw err
    }
  }

  _recordSpoken(text, dryRun) {
    if (dryRun) return
    this.recentSpoken.push({ text, ts: Date.now() })
    if (this.recentSpoken.length > 16) this.recentSpoken.splice(0, this.recentSpoken.length - 16)
  }

  /**
   * 按 A3 独立开关与 5 种男女音色播报：
   * `ttsMuted === true` 或 `dryRun === true` 或云端合成被中止时，绝不将未外放文本塞入 `recentSpoken` 声学回声队列！
   */
  async speak(rawText, { force = false, dryRun = false } = {}) {
    if (this.disposed) return { ok: false, muted: true }
    const text = String(rawText || '').replace(/\s+/g, ' ').trim()
    if (!text) return { ok: false, reason: 'empty' }

    const cfg = this.getConfig()
    if (cfg.ttsMuted && !force) {
      return { ok: true, muted: true, voice: normalizeTtsVoice(cfg.ttsVoice) }
    }

    const voiceId = normalizeTtsVoice(cfg.ttsVoice)
    const voiceMeta = TTS_VOICES.find((v) => v.id === voiceId) || TTS_VOICES[0]

    if (voiceMeta.kind === 'dsh-cloud') {
      const dshTts = getTtsService(this.ctx)
      if (dshTts && typeof dshTts.synthesize === 'function') {
        if (this._ttsAbortController) {
          try { this._ttsAbortController.abort(new Error('tts_superseded')) } catch { /* ignore */ }
        }
        const ac = new AbortController()
        this._ttsAbortController = ac
        try {
          let rawBuf = null
          let sampleRate = 24000
          let channels = 1
          let providerName = 'dsh-cloud'

          if (typeof dshTts.resolve === 'function') {
            const spec = dshTts.resolve({ text, voice: voiceId })
            const stream = await dshTts.synthesize(spec, ac.signal)
            rawBuf = await collectTtsAudioBytes(stream, ac.signal)
            sampleRate = Number(spec?.provider?.info?.audio?.sampleRate || spec?.sampleRate || spec?.format?.sampleRate) || 24000
            channels = Number(spec?.provider?.info?.audio?.channels || spec?.channels || spec?.format?.channels) || 1
            providerName = String(spec?.provider?.info?.id || spec?.provider?.info?.name || 'dsh-cloud')
          } else {
            const out = await dshTts.synthesize({ text, voice: voiceId }, ac.signal)
            rawBuf = await collectTtsAudioBytes(out, ac.signal)
            sampleRate = Number(out?.sampleRate || out?.format?.sampleRate) || 24000
            channels = Number(out?.channels || out?.format?.channels) || 1
          }

          if (ac.signal.aborted) {
            return { ok: false, aborted: true, voice: voiceId }
          }
          if (rawBuf && rawBuf.length > 0) {
            const wavBuf = isRiffWavBuffer(rawBuf) ? rawBuf : wrapPcm16BytesToWav(rawBuf, sampleRate, channels)
            const b64 = Buffer.from(wavBuf).toString('base64')
            if (this.native?.ttsPlayWav) {
              this._recordSpoken(text, dryRun)
              this.vad.setTtsState({ speaking: !dryRun, nowMs: Date.now() })
              const played = await this.native.ttsPlayWav({ wavBase64: b64, voice: voiceId, dryRun })
              return { ...played, provider: providerName, voice: voiceId, sampleRate, wavBytes: wavBuf.byteLength }
            }
            return { ok: true, provider: providerName, voice: voiceId, sampleRate, wavBytes: wavBuf.byteLength }
          }
          throw new Error('DSH TTS returned empty audio stream')
        } catch (err) {
          if (ac.signal.aborted) {
            return { ok: false, aborted: true, voice: voiceId }
          }
          this.log(`云端音色 ${voiceId} 合成不可用，回退 Win10 OneCore 离线播报: ${String(err?.message ?? err)}`)
        } finally {
          if (this._ttsAbortController === ac) this._ttsAbortController = null
        }
      }
      const fallbackVoice = voiceMeta.gender === 'male' ? 'Kangkang' : 'Huihui'
      if (this.native?.ttsSpeak) {
        this._recordSpoken(text, dryRun)
        this.vad.setTtsState({ speaking: !dryRun, nowMs: Date.now() })
        const fb = await this.native.ttsSpeak({ text, voice: fallbackVoice, dryRun })
        return { ...fb, provider: 'win10-onecore-fallback', requestedVoice: voiceId }
      }
    }

    if (this.native?.ttsSpeak) {
      this._recordSpoken(text, dryRun)
      this.vad.setTtsState({ speaking: !dryRun, nowMs: Date.now() })
      const res = await this.native.ttsSpeak({ text, voice: voiceId, dryRun })
      return { ...res, provider: 'win10-onecore', requestedVoice: voiceId }
    }

    return { ok: false, reason: 'no_tts_backend' }
  }

  async stopSpeaking() {
    this.ttsSpeaking = false
    if (this._ttsAbortController) {
      try { this._ttsAbortController.abort(new Error('tts_stopped')) } catch { /* ignore */ }
      this._ttsAbortController = null
    }
    this.vad.setTtsState({ speaking: false, nowMs: Date.now() })
    if (this.native?.ttsStop) {
      await this.native.ttsStop().catch(() => {})
    }
  }

  async dispose() {
    this.disposed = true
    if (this.native && typeof this.native.off === 'function') {
      if (this._onMicPcm) this.native.off('mic_pcm', this._onMicPcm)
      if (this._onPttState) this.native.off('ptt_state', this._onPttState)
      if (this._onTtsState) this.native.off('tts_state', this._onTtsState)
    }
    await this.stopSpeaking().catch(() => {})
    await disposeCustomSenseVoiceProvider(this.ctx).catch(() => {})
    if (this.native?.micConfig) {
      await this.native.micConfig({ mode: 'off' }).catch(() => {})
    }
  }
}
