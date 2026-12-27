/**
 * pet-hud-state.js —— 深色半透明发光圆角胶囊 HUD 鲸鱼娘桌宠渲染载荷生成器
 *
 * 保持 4 套 MIT 鲸鱼娘立绘差分（pet-happy / pet-inspect / pet-ask / pet-dizzy）、
 * 实时呼吸音量条、收音三档循环胶囊、静音胶囊、画圈胶囊、挂起/继续/急停与无焦点 PTT 改键状态同步。
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeMicMode, normalizeTtsVoice, TTS_VOICES } from './voice-runtime.js'
import { DEFAULT_PTT_KEY } from './native-bridge.js'

export const PET_ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'pet')

function buildMicPillSpec(config, petUi) {
  const mode = normalizeMicMode(config.micMode)
  if (mode === 'always_on') {
    return {
      id: 'cycle_mic_mode',
      label: petUi.speaking ? '● 聆听' : '● 常开',
      style: petUi.speaking ? 'red' : 'primary',
    }
  }
  if (mode === 'ptt') {
    return {
      id: 'cycle_mic_mode',
      label: petUi.speaking ? '● 收音' : `按键: ${config.pttKey || DEFAULT_PTT_KEY}`,
      style: petUi.speaking ? 'red' : 'amber',
    }
  }
  return { id: 'cycle_mic_mode', label: '○ 关麦', style: 'default' }
}

function buildTtsPillSpec(config) {
  return config.ttsMuted
    ? { id: 'toggle_tts_mute', label: '○ 静音', style: 'default' }
    : { id: 'toggle_tts_mute', label: '● 播报', style: 'primary' }
}

function buildAnnotatePillSpec({ canAnnotate, userAnnotations, annotateInteractive }) {
  if (!canAnnotate) return null
  if (userAnnotations.length > 0) {
    return { id: 'clear_annotations', label: `清圈(${userAnnotations.length})`, style: 'amber' }
  }
  return { id: 'toggle_annotate', label: '画圈', style: annotateInteractive ? 'amber' : 'default' }
}

function buildSecondaryVoiceDrawer(config) {
  const sttLabel = config.sttProvider === 'deepseek-asr' ? '识别: 云端ASR' : '识别: 本地SV'
  const vMeta = TTS_VOICES.find((x) => x.id === normalizeTtsVoice(config.ttsVoice)) || TTS_VOICES[0]
  return [
    { id: 'cycle_stt_provider', label: sttLabel, style: 'default' },
    { id: 'cycle_tts_voice', label: `音色: ${vMeta.label}`, style: 'default' },
  ]
}

export function buildDesktopPetPayload({
  state,
  config,
  petUi,
  userAnnotations = [],
  annotateInteractive = false,
  canAnnotate = true,
  petHoldUntil = 0,
  capturingPttKey = false,
}) {
  if (config?.petEnabled === false) return { visible: false }

  const st = state.status || 'idle'
  const activeSnap = st === 'running' || st === 'awaiting_approval' || st === 'paused_takeover'
  const inHold = Date.now() < petHoldUntil
  const visible = Boolean(petUi.awake || activeSnap || petUi.listening || inHold || capturingPttKey)
  if (!visible) return { visible: false }

  const apr = state.pendingApproval
  const micMode = normalizeMicMode(config.micMode)
  const pttKey = String(config.pttKey || DEFAULT_PTT_KEY).trim() || DEFAULT_PTT_KEY
  const rmsPct = typeof petUi.rmsPct === 'number' && petUi.rmsPct > 0
    ? Math.min(100, Math.round(petUi.rmsPct))
    : Math.min(100, Math.round((Number(petUi.rms || 0) / Math.max(0.01, Number(petUi.threshold || 0.028) * 3)) * 100))

  let spriteFile = 'pet-happy.png'
  let tone = 'listen'
  let badge = micMode === 'always_on' ? '常开' : (micMode === 'ptt' ? '按键' : '关麦')
  let title = '霜港战棋小鲸'
  let body = ''
  let detail = ''
  let sub = ''
  const showRms = micMode !== 'off' && (micMode === 'always_on' || Boolean(petUi.speaking))
  const forceExpand = Boolean(capturingPttKey)
  let buttons = []

  const micPill = buildMicPillSpec(config, petUi)
  const ttsPill = buildTtsPillSpec(config)
  const annPill = buildAnnotatePillSpec({ canAnnotate, userAnnotations, annotateInteractive })
  const secondaryButtons = buildSecondaryVoiceDrawer(config)

  if (apr) {
    const isBurn = apr.category === 'frosthaven_burn_crisis'
    spriteFile = 'pet-ask.png'
    tone = 'warn'
    badge = isBurn ? '烧牌?' : '待拍板'
    title = isBurn ? '烧牌抵消致死伤害 · 请拍板' : `请拍板 · ${apr.label || '高危操作'}`
    body = apr.reason || '请确认是否执行该操作'
    detail = apr.matchedText || apr.actionText || ''
    sub = micMode !== 'off'
      ? (isBurn ? '可直接开口说“别烧，硬抗”或“确认烧牌”' : '可直接开口回复或点下方按钮拍板')
      : '右键展开点按钮拍板，或开麦直接口头回复“别烧，硬抗”'
    buttons = [
      micPill,
      { id: 'approve', label: isBurn ? '确认烧牌' : '√ 批准', style: 'green' },
      { id: 'skip', label: isBurn ? '硬抗' : '跳过', style: 'amber' },
      { id: 'abort', label: '■ 急停', style: 'red' },
    ]
  } else if (st === 'paused_takeover') {
    spriteFile = 'pet-ask.png'
    tone = petUi.speaking ? 'speak' : 'listen'
    badge = petUi.speaking ? '听你说' : '已挂起'
    title = '已挂起（手动改牌/走位中）'
    body = petUi.speaking
      ? '● 正在听你完整说完...'
      : (petUi.transcribing
          ? '正在转写语音送往主会话...'
          : (state.lastPetReply || petUi.lastReply || '改完牌后，再按 Ctrl+Alt+A 或点「继续」即重截新画面唤醒续打～'))
    sub = petUi.lastText
      ? `刚才听到：「${petUi.lastText}」(${petUi.lastSttMs || 0}ms)`
      : '绝不因鼠标空闲自动抢鼠标 · 按 Ctrl+Alt+A 恢复'
    buttons = [
      micPill,
      ttsPill,
      ...(annPill ? [annPill] : []),
      { id: 'resume', label: '继续', style: 'green' },
      { id: 'stop', label: '■ 急停', style: 'red' },
    ]
  } else if (st === 'running') {
    spriteFile = 'pet-inspect.png'
    tone = petUi.speaking ? 'speak' : 'run'
    badge = petUi.speaking ? '听你说' : '执行中'
    title = `战棋共驾执行中 (${state.totalActions} 动作)`
    body = state.summary || '正在按主会话指令稳定执行回合操作...'
    sub = `悬停 ${config.hoverDelayMs}ms · Ctrl+Alt+A 挂起 · Esc 急停`
    buttons = [
      micPill,
      ttsPill,
      ...(annPill ? [annPill] : []),
      { id: 'suspend', label: '挂起', style: 'amber' },
      { id: 'stop', label: '■ 急停', style: 'red' },
    ]
  } else {
    if (petUi.speaking) {
      spriteFile = 'pet-inspect.png'
      tone = 'speak'
      badge = '听你说'
    } else if (petUi.transcribing) {
      spriteFile = 'pet-inspect.png'
      tone = 'run'
      badge = '转写中'
    } else if (st === 'failed' || st === 'preempted' || st === 'stopped') {
      spriteFile = 'pet-dizzy.png'
      tone = 'listen'
      badge = '已停'
    } else {
      spriteFile = 'pet-happy.png'
      tone = 'listen'
    }
    const petLine = petUi.lastReply || state.lastPetReply || ''
    body = petUi.speaking
      ? '● 正在听你完整说完...'
      : petUi.transcribing
        ? '正在转写语音送往 dsh-tui 主会话...'
        : st === 'stopped' && state.summary
          ? state.summary
          : petLine
            ? petLine
            : '开口或画红圈即直连 dsh-tui 主会话看盘共驾！'
    sub = petUi.lastError
      ? `提示: ${petUi.lastError}`
      : petUi.lastText
        ? `刚才听到：「${petUi.lastText}」(${petUi.lastSttMs || 0}ms)`
        : `点右上角设置改按键(${pttKey})/识别/音色 · Ctrl+Alt+P 显隐桌宠`
    buttons = [
      micPill,
      ttsPill,
      ...(annPill ? [annPill] : []),
    ]
  }

  return {
    visible: true,
    spritePath: join(PET_ASSET_DIR, spriteFile),
    tone,
    badge,
    title,
    body,
    detail,
    sub,
    showRms,
    rmsPct,
    forceExpand,
    pttKey,
    capturingPttKey: Boolean(capturingPttKey),
    buttons,
    secondaryButtons,
  }
}
