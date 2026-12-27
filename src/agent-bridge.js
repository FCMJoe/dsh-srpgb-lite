/**
 * agent-bridge.js —— DSH 主会话 Agent 唤醒、热纠偏（steer）与中断（cancel）直连桥
 *
 * 契约（100% 对齐 DSH 0.3.x / 0.4.x `@deepseek-ai/dsh-agent` + `dsh-llm` + `dsh-session`）：
 *   - 优先复用最近一次工具调用 `execute(args, exec)` 捕获的 `exec.agent`；
 *   - 若尚未调过工具，则从 `ctx.agents.list()`（兼容 Array / Map / Set / Iterable）检索当前活跃会话 Agent；
 *   - `agent.steer(message)` 严格构造 `UserMessage` 结构化对象（含 `id / role:'user' / content:[{type:'text',text}] / timestamp / source:{kind:'user'}`），绝不传裸字符串；
 *   - 若暂无活跃 Agent（或 steer 失败），将事件写入待读队列并在下次工具返回时一并带出，绝不丢话；
 *   - `agent.cancel(cause, { keepInbox: false })` 严格构造 `AgentCancelCause` 结构化对象（`{ kind: 'user' }` 或 `{ kind: 'hook', reason }`），绝不传裸字符串。
 */

import { randomUUID } from 'node:crypto'

export function createDshUserMessage(promptText) {
  const text = String(promptText || '').trim()
  return Object.freeze({
    id: `msg_${randomUUID().replace(/-/g, '')}`,
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    timestamp: Date.now(),
    source: Object.freeze({ kind: 'user' }),
  })
}

export function createDshCancelCause(reason = 'user') {
  if (reason && typeof reason === 'object') {
    const kind = String(reason.kind || '')
    if (kind === 'user' || kind === 'parent' || kind === 'disposed') {
      return Object.freeze({ kind })
    }
    if (kind === 'hook') {
      return Object.freeze({ kind: 'hook', reason: String(reason.reason || 'srpgb_hook') })
    }
  }
  const text = String(reason || '').trim()
  if (!text || text === 'user' || text === 'user_cancel') {
    return Object.freeze({ kind: 'user' })
  }
  return Object.freeze({ kind: 'hook', reason: text })
}

function isUsableAgent(candidate) {
  if (!candidate || typeof candidate !== 'object') return false
  if (candidate.disposed || candidate.closed) return false
  return typeof candidate.steer === 'function' || typeof candidate.cancel === 'function'
}

function isSubagent(candidate) {
  const header = candidate?.session?.header
  if (!header || typeof header !== 'object') return false
  return header.origin === 'subagent' || Boolean(header.parentSession)
}

function pickPreferredAgent(candidates) {
  if (!candidates.length) return null
  return (
    candidates.find((a) => a.active || a.isActive || a.status === 'running')
    || candidates.find((a) => a.status === 'idle')
    || candidates[0]
  )
}

function collectCandidates(raw) {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  if (raw instanceof Map) return [...raw.values()]
  if (raw instanceof Set) return [...raw.values()]
  if (typeof raw[Symbol.iterator] === 'function' && typeof raw !== 'string') {
    return [...raw]
  }
  if (typeof raw === 'object') {
    if (isUsableAgent(raw)) return [raw]
    return Object.values(raw)
  }
  return []
}

export class AgentBridge {
  constructor(ctx, { log = () => {}, maxPending = 24 } = {}) {
    this.ctx = ctx
    this.log = log
    this.maxPending = maxPending
    this._activeAgent = null
    this._fallbackAgent = null
    this._pendingEvents = []
  }

  captureAgent(agent) {
    if (!isUsableAgent(agent)) return false
    if (isSubagent(agent)) {
      if (!isUsableAgent(this._activeAgent)) this._fallbackAgent = agent
      return false
    }
    this._activeAgent = agent
    return true
  }

  getAgentsService() {
    try {
      return this.ctx?.get?.('agents') ?? this.ctx?.agents ?? null
    } catch {
      return null
    }
  }

  resolveMainAgent() {
    if (isUsableAgent(this._activeAgent) && !isSubagent(this._activeAgent)) {
      return this._activeAgent
    }

    const svc = this.getAgentsService()
    if (!svc) {
      return isUsableAgent(this._fallbackAgent) ? this._fallbackAgent : null
    }

    try {
      if (typeof svc.currentInitiator === 'function') {
        const initiator = svc.currentInitiator()
        if (isUsableAgent(initiator) && !isSubagent(initiator)) {
          this._activeAgent = initiator
          return this._activeAgent
        }
      }
    } catch { /* ignore initiator lookup failure */ }

    const directCandidates = [svc.current, svc.active, svc.main].filter(isUsableAgent)
    const directMain = directCandidates.filter((a) => !isSubagent(a))
    if (directMain.length > 0) {
      this._activeAgent = directMain[0]
      return this._activeAgent
    }

    let rawList = null
    try {
      if (typeof svc.list === 'function') rawList = svc.list()
      else if (typeof svc.all === 'function') rawList = svc.all()
      else if (typeof svc.values === 'function') rawList = svc.values()
    } catch (err) {
      this.log(`查询 ctx.agents 列表失败: ${String(err?.message ?? err)}`)
      return directCandidates[0] || (isUsableAgent(this._fallbackAgent) ? this._fallbackAgent : null)
    }

    const candidates = collectCandidates(rawList).filter(isUsableAgent)
    const mainCandidates = candidates.filter((a) => !isSubagent(a))
    if (mainCandidates.length > 0) {
      this._activeAgent = pickPreferredAgent(mainCandidates)
      return this._activeAgent
    }
    if (candidates.length > 0) {
      return pickPreferredAgent(candidates)
    }
    return directCandidates[0] || (isUsableAgent(this._fallbackAgent) ? this._fallbackAgent : null)
  }

  resolveActiveAgent() {
    return this.resolveMainAgent()
  }

  enqueuePending(event) {
    const item = {
      ts: Date.now(),
      kind: String(event?.kind || 'event'),
      text: String(event?.text || '').trim(),
      meta: event?.meta || {},
    }
    if (!item.text) return item
    this._pendingEvents.push(item)
    if (this._pendingEvents.length > this.maxPending) {
      this._pendingEvents.splice(0, this._pendingEvents.length - this.maxPending)
    }
    return item
  }

  peekPending() {
    return this._pendingEvents.slice()
  }

  drainPending() {
    return this._pendingEvents.splice(0)
  }

  async steer(promptText, meta = {}) {
    const text = String(promptText || '').trim()
    if (!text) return { ok: false, delivered: 'empty' }

    const agent = this.resolveMainAgent()
    if (!agent || typeof agent.steer !== 'function') {
      this.enqueuePending({ kind: meta.kind || 'steer', text, meta })
      return { ok: false, delivered: 'queued', pendingCount: this._pendingEvents.length }
    }

    const userMessage = createDshUserMessage(text)
    try {
      await Promise.resolve(agent.steer(userMessage))
      return {
        ok: true,
        delivered: 'agent_steer',
        messageId: userMessage.id,
        agentId: agent.id || agent.name || 'active',
      }
    } catch (err) {
      this.log(`agent.steer 失败，已转入待读队列防丢话: ${String(err?.message ?? err)}`)
      this.enqueuePending({ kind: meta.kind || 'steer', text, meta })
      return {
        ok: false,
        delivered: 'queued',
        error: String(err?.message ?? err),
        pendingCount: this._pendingEvents.length,
      }
    }
  }

  async cancel(reason = 'user_cancel', opts = {}) {
    const agent = this.resolveMainAgent()
    const cause = createDshCancelCause(reason)
    if (!agent || typeof agent.cancel !== 'function') {
      return { ok: false, cancelled: false, cause, reason: String(reason), detail: 'no_active_agent' }
    }
    const cancelOpts = { keepInbox: false, ...opts }
    try {
      await Promise.race([
        Promise.resolve(agent.cancel(cause, cancelOpts)),
        new Promise((resolve) => setTimeout(resolve, 450)),
      ])
      return {
        ok: true,
        cancelled: true,
        cause,
        reason: String(reason),
        agentId: agent.id || agent.name || 'active',
      }
    } catch (err) {
      this.log(`agent.cancel 调用异常: ${String(err?.message ?? err)}`)
      return { ok: false, cancelled: false, cause, reason: String(reason), error: String(err?.message ?? err) }
    }
  }
}
