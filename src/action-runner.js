/**
 * action-runner.js —— 观察采屏（含局部放大与附件落盘）、2D 稳态等待与回合动作批处理执行器
 *
 * 与 engine.js 正交解耦：
 *   - 负责 `observe` / `waitSteady` / `executeActions` 的物理执行与附件封装；
 *   - 内置《霜港迷城》烧牌危机前置硬刹停、Unity 70ms 悬停、底部固定确认/跳过栏豁免、非底栏死循环保护与步间语音/红圈热纠偏。
 */

import { assessActionRisk, buildRiskSignature } from './safety.js'
import {
  waitForSteady2dBoard,
  isExemptFixedGameButton,
  detectFrosthavenBurnCrisis,
  formatOcrForPrompt,
} from './steady-gate.js'

function clearBurnCrisisDecisions(engine) {
  for (const key of Array.from(engine._resolvedBurnDecisions.keys())) {
    if (String(key).startsWith('burn_crisis:')) {
      engine._resolvedBurnDecisions.delete(key)
    }
  }
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const onAbort = () => { clearTimeout(t); resolve() }
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function toSafetyAction(item) {
  return {
    a: item.type,
    x: item.x,
    y: item.y,
    k: item.key,
    t: item.text,
    enter: item.enter,
  }
}

function formatActionBrief(item) {
  if (item.type === 'click' || item.type === 'double_click' || item.type === 'right_click' || item.type === 'move') {
    return `${item.type}(${item.x},${item.y})`
  }
  if (item.type === 'drag') return `drag(${item.x},${item.y}->${item.toX},${item.toY})`
  if (item.type === 'key') return `key(${item.key})`
  if (item.type === 'type') return `type("${String(item.text || '').slice(0, 20)}")`
  if (item.type === 'scroll') return `scroll(${item.deltaY ?? -3})`
  if (item.type === 'wait') return `wait(${item.ms ?? 200}ms)`
  return item.type
}

export function validateActionItem(item) {
  if (!item || typeof item !== 'object' || typeof item.type !== 'string') {
    return 'invalid_action_item'
  }
  if (item.type === 'click' || item.type === 'double_click' || item.type === 'right_click' || item.type === 'move') {
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) {
      return `missing_coords: ${item.type} requires finite x and y`
    }
    return ''
  }
  if (item.type === 'drag') {
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y) || !Number.isFinite(item.toX) || !Number.isFinite(item.toY)) {
      return 'missing_coords: drag requires finite x, y, toX, toY'
    }
    return ''
  }
  if (item.type === 'key') {
    if (typeof item.key !== 'string' || !item.key.trim()) {
      return 'empty_key_combo'
    }
    return ''
  }
  if (item.type === 'type') {
    if ((typeof item.text !== 'string' || item.text.length === 0) && !item.enter) {
      return 'empty_type_text'
    }
    return ''
  }
  if (item.type === 'scroll' || item.type === 'wait') return ''
  return `unsupported_action_type: ${item.type}`
}

function buildNativeActionPayload(item, defaultHoverMs) {
  const hoverMs = Math.max(10, Math.min(500, Number(item.hoverDelayMs ?? defaultHoverMs) || 70))
  if (item.type === 'click' || item.type === 'double_click' || item.type === 'right_click') {
    return { action: item.type, x: item.x, y: item.y, hoverMs }
  }
  if (item.type === 'move') return { action: 'move', x: item.x, y: item.y }
  if (item.type === 'drag') return { action: 'drag', x1: item.x, y1: item.y, x2: item.toX, y2: item.toY, hoverMs }
  if (item.type === 'key') {
    const trimmedKey = typeof item.key === 'string' ? item.key.trim() : ''
    return { action: 'key', combo: trimmedKey, key: trimmedKey }
  }
  if (item.type === 'type') return { action: 'type', text: item.text || '', enter: Boolean(item.enter) }
  if (item.type === 'scroll') return { action: 'scroll', x: item.x ?? 500, y: item.y ?? 500, dy: item.deltaY ?? -3 }
  return null
}

export async function saveFrameAttachment(ctx, jpegBase64, fileName = 'srpgb-frame.jpg', log = () => {}) {
  if (!jpegBase64) return null
  const attachments = ctx?.get?.('attachments') ?? ctx?.attachments
  if (!attachments || typeof attachments.saveImage !== 'function') return null
  try {
    const data = Buffer.from(jpegBase64, 'base64')
    return await attachments.saveImage({ data, mediaType: 'image/jpeg', name: fileName })
  } catch (err) {
    log(`attachments.saveImage 降级为纯文本 OCR 返回: ${String(err?.message ?? err)}`)
    return null
  }
}

export async function observeFrame(engine, { forceOcr = true, cropBox = null, includeImage = true } = {}) {
  const cap = await engine.native.capture({
    maxWidth: engine.config.maxWidth,
    quality: engine.config.jpegQuality,
    includeUia: engine.config.includeUia,
    includeOcr: engine.config.includeOcr,
    forceOcr,
  })
  if (!cap?.ok) throw new Error(cap?.error || '原生采屏失败')
  engine._lastCap = cap

  let imageB64 = cap.jpegBase64 || ''
  let cropApplied = null
  if (cropBox && Number.isFinite(cropBox.x) && Number.isFinite(cropBox.y) && typeof engine.native.crop === 'function') {
    const size = Math.max(64, Math.min(1000, Number(cropBox.size) || 320))
    const cropped = await engine.native.crop({ x: cropBox.x, y: cropBox.y, size, quality: 84 })
    if (cropped?.ok && cropped.jpegBase64) {
      imageB64 = cropped.jpegBase64
      cropApplied = { x: cropBox.x, y: cropBox.y, size }
    }
  }

  const burnCrisis = engine.config.burnGuardEnabled ? detectFrosthavenBurnCrisis(cap) : { crisis: false }
  if (engine.config.burnGuardEnabled && !burnCrisis.crisis) {
    clearBurnCrisisDecisions(engine)
  }
  const attachment = includeImage
    ? await saveFrameAttachment(engine.ctx, imageB64, cropApplied ? 'srpgb-crop.jpg' : 'srpgb-frame.jpg', engine.log)
    : null
  const ocrLines = Array.isArray(cap.ocrLines) ? cap.ocrLines : []

  return {
    ok: true,
    capture: cap,
    foreground: cap.foreground || {},
    width: cap.width || 0,
    height: cap.height || 0,
    frameGen: cap.frameGen || 0,
    ocrLines,
    ocrText: formatOcrForPrompt(ocrLines, 42),
    annotations: engine._userAnnotations.slice(),
    burnCrisis,
    pendingEvents: engine.agentBridge.drainPending(),
    cropApplied,
    _imageAttachment: attachment,
    timingMs: cap.timingMs || {},
  }
}

export async function waitSteadyFrame(engine, { signal = null, prevCap = null } = {}) {
  const base = prevCap || engine._lastCap || {}
  const res = await waitForSteady2dBoard({
    native: engine.native,
    captureFn: () => engine.native.capture({
      maxWidth: engine.config.maxWidth,
      quality: engine.config.jpegQuality,
      includeUia: engine.config.includeUia,
      includeOcr: engine.config.includeOcr,
      forceOcr: true,
    }),
    cfg: engine.config,
    prevHash: base.hash || '',
    prevBoardHash: base.boardHash || '',
    prevUi2dHash: base.ui2dHash || '',
    signal,
  })

  if (!res.capture?.ok) {
    return {
      ok: false,
      aborted: Boolean(signal?.aborted),
      polls: res.polls,
      suppressedFrames: res.suppressedFrames,
      waitedMs: res.waitedMs,
      settled: false,
    }
  }

  engine._lastCap = res.capture
  const burnCrisis = engine.config.burnGuardEnabled ? detectFrosthavenBurnCrisis(res.capture) : { crisis: false }
  if (engine.config.burnGuardEnabled && !burnCrisis.crisis) {
    clearBurnCrisisDecisions(engine)
  }
  const attachment = await saveFrameAttachment(engine.ctx, res.capture.jpegBase64, 'srpgb-steady.jpg', engine.log)
  const ocrLines = Array.isArray(res.capture.ocrLines) ? res.capture.ocrLines : []

  return {
    ok: true,
    settled: res.settled,
    polls: res.polls,
    suppressedFrames: res.suppressedFrames,
    waitedMs: res.waitedMs,
    foreground: res.capture.foreground || {},
    width: res.capture.width || 0,
    height: res.capture.height || 0,
    ocrLines,
    ocrText: formatOcrForPrompt(ocrLines, 42),
    annotations: engine._userAnnotations.slice(),
    burnCrisis,
    pendingEvents: engine.agentBridge.drainPending(),
    _imageAttachment: attachment,
  }
}

export async function executeActionBatch(engine, {
  actions = [],
  hoverDelayMs = engine.config.hoverDelayMs,
  waitSteadyAfter = true,
  observeAfter = true,
  signal = null,
  execAgent = null,
} = {}) {
  if (execAgent) engine.agentBridge.captureAgent(execAgent)
  if (!Array.isArray(actions) || actions.length === 0) {
    return { ok: false, status: engine.state.status, executed: [], reason: 'empty_actions' }
  }
  if (engine.state.status === 'paused_takeover') {
    return {
      ok: false,
      status: 'paused_takeover',
      executed: [],
      reason: '当前处于 Ctrl+Alt+A 人工挂起态，请等待玩家按 Ctrl+Alt+A 或调用 srpgb_control(resume) 恢复。',
    }
  }

  const t0 = performance.now()
  const batch = actions.slice(0, engine.config.maxActionsPerBatch)
  const effectiveHoverMs = Math.max(10, Math.min(500, Number(hoverDelayMs) || engine.config.hoverDelayMs || 70))
  const batchAbort = new AbortController()
  engine._batchAbort = batchAbort
  engine._midBatchInterrupt = null
  const onExtAbort = () => batchAbort.abort(new Error('exec_signal_aborted'))
  signal?.addEventListener?.('abort', onExtAbort, { once: true })

  engine.state.status = 'running'
  engine.state.pendingApproval = null
  engine.state.summary = `执行 ${batch.length} 步操作序列`
  engine._syncDesktopPet()

  const executed = []
  const nonBarClickCounts = new Map()
  let haltedReason = ''
  let approvalNeeded = null
  let currentCap = null

  try {
    await engine.native.armGuard?.({
      mouseThresholdPx: engine.config.mousePreemptPx,
      mousePreempt: engine.config.mousePreempt,
      hoverMs: effectiveHoverMs,
      steadyWaitGate: engine.config.steadyGate,
    }).catch(() => {})

    currentCap = await engine.native.capture({
      maxWidth: engine.config.maxWidth,
      quality: engine.config.jpegQuality,
      includeUia: engine.config.includeUia,
      includeOcr: engine.config.includeOcr,
      forceOcr: true,
    })
    if (currentCap?.ok) engine._lastCap = currentCap

    let preflightCrisis = { crisis: false }
    if (engine.config.burnGuardEnabled && currentCap?.ok) {
      preflightCrisis = detectFrosthavenBurnCrisis(currentCap)
      if (!preflightCrisis.crisis) {
        clearBurnCrisisDecisions(engine)
      } else if (!engine._resolvedBurnDecisions.has(preflightCrisis.signature)) {
        approvalNeeded = preflightCrisis
        engine.state.status = 'awaiting_approval'
        engine.state.pendingApproval = preflightCrisis
        engine.state.summary = preflightCrisis.reason
        engine._pushSessionSync('burn_crisis', preflightCrisis.reason)
        engine._syncDesktopPet()
        const att = await saveFrameAttachment(engine.ctx, currentCap.jpegBase64, 'srpgb-burn-crisis.jpg', engine.log)
        return {
          ok: false,
          status: 'awaiting_approval',
          executed,
          approvalNeeded: preflightCrisis,
          ocrLines: currentCap.ocrLines || [],
          ocrText: formatOcrForPrompt(currentCap.ocrLines || [], 42),
          annotations: engine._userAnnotations.slice(),
          pendingEvents: engine.agentBridge.drainPending(),
          _imageAttachment: att,
          elapsedMs: +(performance.now() - t0).toFixed(1),
        }
      }
    }

    for (const item of batch) {
      if (batchAbort.signal.aborted || signal?.aborted || engine.state.status === 'paused_takeover' || engine.state.status === 'stopped') {
        haltedReason = engine.state.status === 'paused_takeover' ? 'suspended_by_takeover' : 'aborted'
        break
      }
      if (engine._midBatchInterrupt) {
        haltedReason = `interrupted_by_${engine._midBatchInterrupt.kind}`
        break
      }

      const validationErr = validateActionItem(item)
      if (validationErr) {
        executed.push({ ...item, ok: false, error: validationErr })
        haltedReason = `action_validation_failed:${validationErr}`
        break
      }

      const safeAction = toSafetyAction(item)
      if ((item.type === 'click' || item.type === 'double_click') && !isExemptFixedGameButton(safeAction, currentCap, { fixedBottomBarY: engine.config.steadyBottomY })) {
        const bucket = `${Math.round(Number(item.x) / 14)},${Math.round(Number(item.y) / 14)}`
        const nextCount = (nonBarClickCounts.get(bucket) || 0) + 1
        nonBarClickCounts.set(bucket, nextCount)
        if (nextCount >= 4) {
          haltedReason = `repeated_non_bottom_click_guard(${item.x},${item.y})`
          break
        }
      }

      const burnApproved = Boolean(
        preflightCrisis.signature &&
        engine._resolvedBurnDecisions.get(preflightCrisis.signature) === 'approve_burn'
      )
      let risk = assessActionRisk(safeAction, currentCap, {
        enabled: engine.config.safetyBrake,
        burnApprovedGen: burnApproved ? currentCap?.frameGen : -1,
      })
      let consumedRiskSignature = ''
      if (!risk.safe) {
        const riskSig = risk.signature || buildRiskSignature(risk.category, risk.matchedTarget)
        if (risk.category === 'frosthaven_burn_crisis') {
          if (engine._resolvedBurnDecisions.get(riskSig) === 'approve_burn') {
            consumedRiskSignature = riskSig
            risk = { safe: true }
          }
        } else if (engine._resolvedBurnDecisions.get(riskSig) === 'approve_burn') {
          consumedRiskSignature = riskSig
          risk = { safe: true }
        }
      }
      if (!risk.safe) {
        const approvalSignature = (risk.category === 'frosthaven_burn_crisis' && preflightCrisis.signature)
          ? preflightCrisis.signature
          : (risk.signature || buildRiskSignature(risk.category, risk.matchedTarget))
        approvalNeeded = { ...risk, signature: approvalSignature, actionText: formatActionBrief(item) }
        engine.state.status = 'awaiting_approval'
        engine.state.pendingApproval = approvalNeeded
        engine.state.summary = risk.reason
        engine._pushSessionSync('safety_brake', risk.reason)
        engine._syncDesktopPet()
        break
      }

      if (item.type === 'wait') {
        const ms = Math.max(10, Math.min(10000, Number(item.ms) || 200))
        await sleep(ms, batchAbort.signal)
        executed.push({ type: 'wait', ms, ok: true })
        continue
      }

      const payload = buildNativeActionPayload(item, effectiveHoverMs)
      if (!payload) {
        executed.push({ ...item, ok: false, error: 'unsupported_action_payload' })
        haltedReason = `action_validation_failed:unsupported_action_payload`
        break
      }
      const res = await engine.native.act(payload)
      if (consumedRiskSignature) {
        engine._resolvedBurnDecisions.delete(consumedRiskSignature)
      }
      if (!res || res.ok === false) {
        const errMsg = String(res?.error || 'native_act_failed')
        executed.push({ ...item, hoverMs: payload.hoverMs, ok: false, error: errMsg })
        haltedReason = `native_act_failed:${errMsg}`
        break
      }
      executed.push({ ...item, hoverMs: payload.hoverMs, ok: true })
      engine.state.totalActions++
    }
  } finally {
    signal?.removeEventListener?.('abort', onExtAbort)
    if (engine._batchAbort === batchAbort) engine._batchAbort = null
    await engine.native.disarmGuard?.({ endSession: engine.state.status !== 'paused_takeover' }).catch(() => {})
    if (engine.state.status === 'running') engine.state.status = 'idle'
    engine.state.lastBatchMs = +(performance.now() - t0).toFixed(1)
    engine._syncDesktopPet()
  }

  const interruptInfo = engine._midBatchInterrupt
  engine._midBatchInterrupt = null

  if (approvalNeeded) {
    const cap = currentCap || engine._lastCap
    const att = cap ? await saveFrameAttachment(engine.ctx, cap.jpegBase64, 'srpgb-approval.jpg', engine.log) : null
    return {
      ok: false,
      status: 'awaiting_approval',
      executed,
      approvalNeeded,
      ocrLines: cap?.ocrLines || [],
      ocrText: formatOcrForPrompt(cap?.ocrLines || [], 42),
      annotations: engine._userAnnotations.slice(),
      pendingEvents: engine.agentBridge.drainPending(),
      _imageAttachment: att,
      elapsedMs: +(performance.now() - t0).toFixed(1),
    }
  }

  let finalObs = null
  const stoppedOrPaused = engine.state.status === 'paused_takeover' || engine.state.status === 'stopped' || Boolean(signal?.aborted)
  if (!stoppedOrPaused && !haltedReason && waitSteadyAfter && engine.config.steadyGate) {
    finalObs = await waitSteadyFrame(engine, { signal, prevCap: currentCap })
  } else if (observeAfter && !signal?.aborted) {
    finalObs = await observeFrame(engine, { forceOcr: true }).catch(() => null)
  }

  if (finalObs?.burnCrisis?.crisis && !engine._resolvedBurnDecisions.has(finalObs.burnCrisis.signature)) {
    engine.state.status = 'awaiting_approval'
    engine.state.pendingApproval = finalObs.burnCrisis
    engine._syncDesktopPet()
  }

  return {
    ok: !haltedReason && engine.state.status !== 'stopped',
    status: engine.state.status,
    executed,
    haltedReason,
    interruptInfo,
    steady: finalObs && 'suppressedFrames' in finalObs
      ? { settled: finalObs.settled, polls: finalObs.polls, suppressedFrames: finalObs.suppressedFrames, waitedMs: finalObs.waitedMs }
      : null,
    burnCrisis: finalObs?.burnCrisis || { crisis: false },
    foreground: finalObs?.foreground || currentCap?.foreground || {},
    ocrLines: finalObs?.ocrLines || [],
    ocrText: finalObs?.ocrText || '',
    annotations: engine._userAnnotations.slice(),
    pendingEvents: finalObs?.pendingEvents || engine.agentBridge.drainPending(),
    _imageAttachment: finalObs?._imageAttachment || null,
    elapsedMs: +(performance.now() - t0).toFixed(1),
  }
}
