/**
 * steady-gate.js —— 四合一聪明看盘底座：
 *   1. 2D UI 分区稳态门控（敌方 20~30s 3D 动画跳变期本地 0 Token 静默等待，停稳且我方 2D UI 就绪才发 1 张图）
 *   2. Win10 离线 OCR 文字坐标表结构化整理（供 TUI 参谋与代打提示词复用）
 *   3. 无 UIA 树游戏（如 Unity《霜港迷城》）底部固定 2D 确认/跳过按钮防误拉黑豁免判定
 *   4. 《霜港迷城》受击焚烧（Burn/Loss）手牌抵消致死伤害危机弹窗本地零延迟识别
 */

const FIXED_GAME_BUTTON_RE = /(?:确认|跳过|继续|确定|结束回合|回合结束|下一回合|下一步|准备|完成|短休|长休|取消|返回|\bconfirm\b|\bskip\b|\bcontinue\b|\bok\b|\bend\s*turn\b|\bnext\b|\bproceed\b|\bready\b|\bdone\b|\bshort\s*rest\b|\blong\s*rest\b|\bcancel\b)/i

const BURN_CRISIS_DIRECT_RE = /(焚烧.*(抵消|伤害|手牌)|烧牌.*(抵消|伤害)|永久失去.*(抵消|伤害|手牌)|失去\s*[1一]\s*张手牌|失去\s*[2二两]\s*张弃牌|承受致死伤害|致死伤害.*(焚烧|失去|抵消)|抵消致死伤害|burn\s+.*(negate|damage|card)|lose\s+1\s+card.*(hand|damage)|lose\s+2\s+.*discard|negate\s+(lethal\s+)?damage|suffer\s+lethal\s+damage)/i
const BURN_KEYWORD_RE = /(焚烧|烧牌|永久失去|失去卡牌|损失手牌|burn\s+card|lose\s+card|loss\s+card|lose\s+from\s+hand)/i
const DAMAGE_KEYWORD_RE = /(致死|抵消|伤害|受击|承受|lethal|negate|incoming\s+damage|suffer\s+damage)/i

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(t)
      resolve()
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export function hammingHex64(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return 64
  if (a === b) return 0
  try {
    let x = BigInt('0x' + a) ^ BigInt('0x' + b)
    let count = 0
    while (x > 0n) {
      x &= (x - 1n)
      count++
    }
    return count
  } catch {
    return 64
  }
}

/**
 * 2D UI 分区稳态门控：
 * - 在敌方行动 / 3D 动画连续跳变期，仅轮询本地轻量 `native.fastHash()`（0 LLM、0 图片编码、0 Token）；
 * - 绝不在 `0.24s` 刚检测到变化时早醒发废图，必须等 3D 棋盘区与底部 2D 手牌/确认栏连续 `requiredSteadyPolls` 拍稳定后再采 1 张正式帧。
 */
export async function waitForSteady2dBoard({
  native,
  captureFn,
  cfg = {},
  prevHash = '',
  prevBoardHash = '',
  prevUi2dHash = '',
  signal = null,
  sleepImpl = defaultSleep,
}) {
  const t0 = performance.now()
  const baseSettleMs = Math.max(25, Number(cfg.postActionSettleMs) || 90)
  const pollIntervalMs = Math.max(40, Number(cfg.steadyPollIntervalMs) || 140)
  const maxAnimationWaitMs = Math.max(300, Number(cfg.maxAnimationWaitMs) || 32000)
  const boardSteadyThreshold = Math.max(0, Number(cfg.boardSteadyThreshold ?? 2))
  const ui2dSteadyThreshold = Math.max(0, Number(cfg.ui2dSteadyThreshold ?? 1))
  const requiredSteadyPolls = Math.max(2, Number(cfg.requiredSteadyPolls) || 2)

  await sleepImpl(baseSettleMs, signal)
  if (signal?.aborted) {
    return { capture: null, polls: 0, suppressedFrames: 0, waitedMs: +(performance.now() - t0).toFixed(1), settled: false }
  }

  let lastHash = prevHash || ''
  let lastBoard = prevBoardHash || ''
  let lastUi2d = prevUi2dHash || ''
  let steadyStreak = 0
  let polls = 0
  let suppressedFrames = 0
  let sawAnimation = false
  const deadline = t0 + maxAnimationWaitMs

  while (!signal?.aborted && performance.now() < deadline) {
    let h = null
    try {
      h = await native.fastHash()
    } catch {
      break
    }
    polls++
    if (!h?.ok) break

    const curHash = String(h.hash || '')
    const curBoard = String(h.boardHash || curHash)
    const curUi2d = String(h.ui2dHash || '')

    const fullStepDiff = lastHash ? hammingHex64(lastHash, curHash) : 0
    const boardStepDiff = lastBoard ? hammingHex64(lastBoard, curBoard) : fullStepDiff
    const ui2dStepDiff = (lastUi2d && curUi2d) ? hammingHex64(lastUi2d, curUi2d) : 0

    lastHash = curHash
    lastBoard = curBoard
    if (curUi2d) lastUi2d = curUi2d

    const isAnimating = boardStepDiff > boardSteadyThreshold || ui2dStepDiff > ui2dSteadyThreshold || fullStepDiff > (boardSteadyThreshold + 1)

    if (isAnimating) {
      sawAnimation = true
      steadyStreak = 0
      suppressedFrames++
    } else {
      steadyStreak++
      // 若从未进入长动画且首拍后两拍已稳，或长动画结束后连续 requiredSteadyPolls 拍均已停稳，立即放行单帧采屏
      if (steadyStreak >= requiredSteadyPolls) {
        break
      }
    }

    await sleepImpl(pollIntervalMs, signal)
  }

  if (signal?.aborted) {
    return { capture: null, polls, suppressedFrames, waitedMs: +(performance.now() - t0).toFixed(1), settled: false }
  }

  const capture = typeof captureFn === 'function'
    ? await captureFn()
    : await native.capture({ maxWidth: cfg.maxWidth || 1280, quality: cfg.jpegQuality || 68, includeOcr: true })

  return {
    capture,
    polls,
    suppressedFrames,
    sawAnimation,
    waitedMs: +(performance.now() - t0).toFixed(1),
    settled: steadyStreak >= requiredSteadyPolls,
  }
}

/**
 * 判断点击是否命中无 UIA 树战棋游戏的底部固定 2D 操作栏或 OCR 确认/跳过常驻按钮（豁免重复点击拉黑）
 */
export function isExemptFixedGameButton(action, capture, cfg = {}) {
  if (!action || (action.a !== 'click' && action.a !== 'double_click')) return false
  if (!Number.isFinite(action.x) || !Number.isFinite(action.y)) return false

  const uiaCount = Array.isArray(capture?.elements) ? capture.elements.length : 0
  const isNonUiaGame = uiaCount < 8
  const fixedBarY = Number(cfg.fixedBottomBarY ?? 780)

  // 1. 无 UIA 树窗口底部常驻 2D 操作栏（如《霜港迷城》确认 / 跳过 / 先攻选择底栏 y >= 780）
  if (isNonUiaGame && action.y >= fixedBarY) {
    return true
  }

  // 2. 精确命中 Win10 离线 OCR 识别出的战棋固定确认/回合流转按钮词（不含卡牌属性词，且排除长说明横幅）
  const ocrLines = Array.isArray(capture?.ocrLines) ? capture.ocrLines : []
  for (const line of ocrLines) {
    const text = String(line?.text || '').trim()
    if (!text || text.length > 20 || !FIXED_GAME_BUTTON_RE.test(text)) continue
    const box = Array.isArray(line.box) && line.box.length === 4 ? line.box : null
    if (box) {
      if (action.x >= box[0] - 28 && action.x <= box[2] + 28 && action.y >= box[1] - 24 && action.y <= box[3] + 24) {
        return true
      }
    }
    const dx = Number(line.x) - action.x
    const dy = Number(line.y) - action.y
    if (dx * dx + dy * dy <= 58 * 58) {
      return true
    }
  }

  return false
}

/**
 * 《霜港迷城》受击焚烧（Burn/Loss）手牌抵消致死伤害危机弹窗本地检测器
 */
export function detectFrosthavenBurnCrisis(capture) {
  if (!capture || typeof capture !== 'object') return { crisis: false }

  const snippets = []
  if (Array.isArray(capture.ocrLines)) {
    for (const o of capture.ocrLines) {
      const t = String(o?.text || '').trim()
      if (t) snippets.push(t)
    }
  }
  if (Array.isArray(capture.dialogTexts)) {
    for (const d of capture.dialogTexts) {
      const t = String(d || '').trim()
      if (t) snippets.push(t)
    }
  }
  if (Array.isArray(capture.elements)) {
    for (const e of capture.elements) {
      const t = String(e?.n || '').trim()
      if (t) snippets.push(t)
    }
  }

  if (!snippets.length) return { crisis: false }

  const joined = snippets.join(' | ')
  const directHit = snippets.find((s) => BURN_CRISIS_DIRECT_RE.test(s)) || (BURN_CRISIS_DIRECT_RE.test(joined) ? joined.slice(0, 96) : '')
  const comboHit = !directHit && BURN_KEYWORD_RE.test(joined) && DAMAGE_KEYWORD_RE.test(joined)

  if (!directHit && !comboHit) {
    return { crisis: false }
  }

  const matched = directHit || snippets.filter((s) => BURN_KEYWORD_RE.test(s) || DAMAGE_KEYWORD_RE.test(s)).slice(0, 3).join(' / ')
  const sig = `burn_crisis:${matched.slice(0, 64)}`

  return {
    crisis: true,
    signature: sig,
    category: 'frosthaven_burn_crisis',
    label: '🔥 烧牌抵消致死伤害危机',
    reason: `检测到受击烧牌（Burn/Loss）抉择弹窗：「${matched.slice(0, 72)}」——烧牌将永久减少本场耐力回合，请拍板“烧牌抵伤”还是“别烧，硬抗”！`,
    matchedText: matched.slice(0, 80),
  }
}

export function formatOcrForPrompt(ocrLines = [], maxItems = 40) {
  if (!Array.isArray(ocrLines) || ocrLines.length === 0) return '（当前画面未检出 OCR 文本）'
  return ocrLines.slice(0, maxItems).map((o) => {
    const z = String(o.zone || 'board_3d').toUpperCase()
    return `[${z}] "${String(o.text || '').slice(0, 48)}" @${o.x},${o.y}`
  }).join('\n')
}
