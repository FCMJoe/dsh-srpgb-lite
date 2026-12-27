/**
 * safety.js —— <1ms 纯本地高危动作与《霜港迷城》烧牌（Burn/Loss）危机自动刹车引擎
 */

const RISK_RULES = [
  {
    category: 'frosthaven_burn_crisis',
    label: '🔥 烧牌（Burn/Loss）永久失牌确认',
    targetRe: /(焚烧手牌|确认焚烧|烧牌抵消|永久失去|失去手牌抵消|burn\s+card|confirm\s+burn|lose\s+card\s+to\s+negate|lose\s+from\s+hand)/i,
    buttonRe: /^(焚烧|烧牌|失去手牌|burn|burn\s+card|lose\s+card)$/i,
    textRe: null,
    keyRe: null,
  },
  {
    category: 'destructive',
    label: '高危删除/格式化操作',
    targetRe: /(永久删除|彻底删除|清空回收站|清空|格式化|注销账号|删除仓库|放弃战役|删除存档|delete permanently|empty trash|format disk|destroy|delete repository|delete save)/i,
    buttonRe: /^(删除|确认删除|永久删除|清空|格式化|delete|remove|erase|format|uninstall)$/i,
    textRe: new RegExp('(r' + 'm\\s+-r' + 'f|del\\s+\\/[fq]|format\\s+[a-z]:|remove-item\\s+.*-rec' + 'urse|drop\\s+database|drop\\s+table)', 'i'),
    keyRe: /^(shift\+delete|shift\+del|cmd\+shift\+backspace|cmd\+shift\+delete|cmd\+backspace|cmd\+delete)$/i,
  },
  {
    category: 'payment',
    label: '高危支付/资金交易操作',
    targetRe: /(确认支付|立即支付|立即付款|去结算|提交订单|确认转账|立即购买|确认提现|pay now|confirm payment|place order|checkout|wire transfer|confirm transfer)/i,
    buttonRe: /^(支付|付款|下单|转账|提现|pay|purchase|buy now|checkout)$/i,
    textRe: null,
    keyRe: null,
  },
  {
    category: 'outbound_send',
    label: '对外发送/发布操作',
    targetRe: /(发送邮件|立即发布|确认发布|发布文章|群发|推送到远程|send email|publish now|post publicly|push to remote)/i,
    buttonRe: /^(发送|发布|发帖|群发|send|publish|post|submit|tweet)$/i,
    textRe: /(git\s+push(\s|$))/i,
    keyRe: null,
  },
]

const MESSAGING_APP_RE = /(wechat|weixin|feishu|lark|slack|teams|discord|outlook|thunderbird|mail|telegram|qq|dingtalk|messages|imessage|飞书|微信|邮箱|信息)/i
const MODAL_TITLE_RE = /(登录|提醒|提示|警告|更新|安装|验证|安全|过期|确认|login|sign\s*in|alert|dialog|warning|update)/i
const MODAL_BUTTON_RE = /^(确定|确认|登录|重新登录|立即登录|取消|关闭|知道了|好的|同意|允许|继续|重试|ok|confirm|cancel|close|login|sign\s*in)$/i
const EDITOR_ROLE_RE = /^(edit|document|combobox)$/i

function isLikelyModalOrLoginDialog(capture, prevTypedInWindow = false) {
  if (prevTypedInWindow) return false
  const fg = capture?.foreground || {}
  const focusRole = String(fg.focusRole || '').trim()
  const focusText = String(fg.focusText || '').trim()
  if (focusText || EDITOR_ROLE_RE.test(focusRole)) return false
  if (Array.isArray(capture?.dialogTexts) && capture.dialogTexts.some((t) => String(t || '').trim())) return true
  if (MODAL_TITLE_RE.test(String(fg.title || ''))) return true
  const els = Array.isArray(capture?.elements) ? capture.elements : []
  return els.some((el) => el?.modal || (String(el?.r || '').toLowerCase() === 'button' && MODAL_BUTTON_RE.test(String(el?.n || '').trim())))
}

export function findNearestElement(elements, x, y, maxDist = 44) {
  if (!Array.isArray(elements) || !elements.length) return null
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  let best = null
  let bestDist2 = maxDist * maxDist
  for (const el of elements) {
    const dx = Number(el.x) - x
    const dy = Number(el.y) - y
    const d2 = dx * dx + dy * dy
    if (d2 <= bestDist2) {
      bestDist2 = d2
      best = el
    }
  }
  return best
}

function findNearestOcrTarget(ocrLines, x, y, maxDist = 46) {
  if (!Array.isArray(ocrLines) || !ocrLines.length) return null
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  let best = null
  let bestDist2 = maxDist * maxDist
  for (const o of ocrLines) {
    const dx = Number(o.x) - x
    const dy = Number(o.y) - y
    const d2 = dx * dx + dy * dy
    if (d2 <= bestDist2) {
      bestDist2 = d2
      best = o
    }
  }
  return best
}

export function buildRiskSignature(category, matchedTarget = '') {
  return `risk:${String(category || 'unknown').trim().toLowerCase()}:${String(matchedTarget || '').trim().toLowerCase()}`
}

function unsafeRisk(category, label, reason, matchedTarget) {
  return {
    safe: false,
    level: 'high',
    category,
    label,
    reason,
    matchedTarget,
    signature: buildRiskSignature(category, matchedTarget),
  }
}

export function assessActionRisk(action, capture, { enabled = true, prevTypedInWindow = false, burnApprovedGen = -1 } = {}) {
  if (!enabled || !action) return { safe: true }
  if (action.a === 'move' || action.a === 'wait' || action.a === 'scroll' || action.a === 'switch_window' || action.a === 'done' || action.a === 'fail') {
    return { safe: true }
  }

  const fg = capture?.foreground || {}
  const els = Array.isArray(capture?.elements) ? capture.elements : []
  const ocrLines = Array.isArray(capture?.ocrLines) ? capture.ocrLines : []

  if (action.a === 'type' && fg.focusIsPassword) {
    return unsafeRisk(
      'password_field',
      '密码框自动保护',
      '当前焦点位于密码输入框，禁止自动键入敏感凭据，请确认或手动输入。',
      fg.focusName || 'PasswordBox'
    )
  }

  if (action.a === 'click' || action.a === 'double_click') {
    const nearest = findNearestElement(els, action.x, action.y, 44)
    if (nearest?.pw) {
      return unsafeRisk(
        'password_field',
        '密码框自动保护',
        `目标控件「${nearest.n || '密码框'}」为密码输入域，已触发自动刹车。`,
        nearest.n || 'PasswordBox'
      )
    }

    const candidates = []
    if (nearest?.n) candidates.push({ name: nearest.n.trim(), role: nearest.r || 'UIA', x: nearest.x, y: nearest.y })
    const nearOcr = findNearestOcrTarget(ocrLines, action.x, action.y, 48)
    if (nearOcr?.text) candidates.push({ name: String(nearOcr.text).trim(), role: 'OCR', x: nearOcr.x, y: nearOcr.y })

    for (const c of candidates) {
      for (const rule of RISK_RULES) {
        if (rule.category === 'frosthaven_burn_crisis' && burnApprovedGen === capture?.frameGen) {
          continue
        }
        if (rule.targetRe?.test(c.name) || rule.buttonRe?.test(c.name)) {
          return unsafeRisk(
            rule.category,
            rule.label,
            `即将点击高危目标「${c.name}」(${c.role} @${c.x},${c.y})`,
            c.name
          )
        }
      }
    }
  }

  if (action.a === 'type' && action.t) {
    for (const rule of RISK_RULES) {
      if (rule.textRe?.test(action.t)) {
        return unsafeRisk(
          rule.category,
          rule.label,
          `即将键入高危文本/命令：「${action.t.slice(0, 60)}」`,
          action.t.slice(0, 40)
        )
      }
    }
    if (action.enter && MESSAGING_APP_RE.test(`${fg.process || ''} ${fg.title || ''}`)) {
      return unsafeRisk(
        'outbound_send',
        '通讯软件发送确认',
        `即将在通讯/邮件窗口「${fg.title || fg.process}」中键入并回车发送内容`,
        fg.title || fg.process
      )
    }
  }

  if (action.a === 'key' && action.k) {
    const k = action.k.trim().toLowerCase()
    for (const rule of RISK_RULES) {
      if (rule.keyRe?.test(k)) {
        return unsafeRisk(
          rule.category,
          rule.label,
          `即将发送高危快捷键：${action.k}`,
          action.k
        )
      }
    }
    if ((k === 'enter' || k === 'return' || k === 'ctrl+enter' || k === 'alt+s') && MESSAGING_APP_RE.test(`${fg.process || ''} ${fg.title || ''}`)) {
      if ((k === 'enter' || k === 'return') && isLikelyModalOrLoginDialog(capture, prevTypedInWindow)) {
        return { safe: true }
      }
      return unsafeRisk(
        'outbound_send',
        '通讯软件发送确认',
        `即将在「${fg.title || fg.process}」中按 ${action.k}（可能直接发送消息）`,
        action.k
      )
    }
  }

  return { safe: true }
}
