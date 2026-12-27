/**
 * index.js —— dsh-srpgb-lite 方案 A 纯工具单脑插件主入口（Cordis 架构 · 零浏览器 · 零旁路小脑）
 *
 * 工程边界（<= 180 行）：
 *   - 仅注入 `['attachments', 'tools', 'agents']`（彻底移除 `llm` 与 `webServer`）
 *   - 运行数据严格落 `$DSH_SRPGB_LITE_HOME` 或 `$DSH_HOME/dsh-srpgb-lite`，缺失时直接报错拒绝，绝不回退用户主目录
 *   - `persistConfig` 仅白名单落盘纯非敏感运行偏好，零外部大模型密钥
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SrpgbEngine, DEFAULT_CONFIG, PERSIST_CONFIG_KEYS, sanitizePersistConfig } from './engine.js'
import { registerTools } from './tools.js'

export const name = 'dsh-srpgb-lite'
export const VERSION = '0.1.0'

// 方案 A 纯工具单脑：仅注入附件、工具与主会话 Agent 桥接
export const inject = ['attachments', 'tools', 'agents']

export function resolveDataRoot(env = process.env) {
  const custom = env?.DSH_SRPGB_LITE_HOME && String(env.DSH_SRPGB_LITE_HOME).trim()
  if (custom) return custom
  const dshHome = env?.DSH_HOME && String(env.DSH_HOME).trim()
  if (dshHome) return join(dshHome, 'dsh-srpgb-lite')
  throw new Error('缺少 DSH_HOME 或 DSH_SRPGB_LITE_HOME 环境变量，拒绝回退写入用户主目录，请显式配置后重试。')
}

async function loadSavedConfig(root) {
  try {
    const raw = await readFile(join(root, 'config.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return sanitizePersistConfig(parsed)
  } catch {
    return {}
  }
}

async function persistConfig(root, cfg) {
  await mkdir(root, { recursive: true })
  const safeCfg = sanitizePersistConfig(cfg)
  await writeFile(join(root, 'config.json'), JSON.stringify(safeCfg, null, 2) + '\n', 'utf8')
}

export const apply = (ctx, baseConfig = {}) => {
  const root = baseConfig.root || resolveDataRoot(baseConfig.env || process.env)
  const log = (...args) => {
    const line = `[dsh-srpgb-lite] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`
    try { ctx?.logger?.info?.(line) } catch { /* ignore */ }
  }

  let stopped = false
  let saveTimer = null
  const scheduleSave = (cfg) => {
    if (stopped) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      persistConfig(root, cfg).catch(() => {})
    }, 60)
    saveTimer.unref?.()
  }

  const engine = new SrpgbEngine(ctx, {
    config: { ...DEFAULT_CONFIG, ...baseConfig },
    native: baseConfig.native,
    agentBridge: baseConfig.agentBridge,
    transcribeImpl: baseConfig.transcribeImpl,
    onConfigChange: (cfg) => scheduleSave(cfg),
    onSessionSync: baseConfig.onSessionSync || null,
    log,
  })

  const disposers = []

  async function boot() {
    const saved = await loadSavedConfig(root)
    if (saved && Object.keys(saved).length) {
      engine.updateConfig({ ...saved, ...baseConfig })
    }
    if (stopped) return

    const offTools = registerTools(ctx, {
      engine,
      saveConfig: (cfg) => persistConfig(root, cfg),
      log,
    })
    disposers.push(offTools)

    if (baseConfig.autoBootNative !== false && engine.config.autoBootNative !== false) {
      await engine.bootDesktopAndVoice().catch((err) => {
        log(`原生桌宠/语音初始化提示: ${String(err?.message ?? err)}`)
      })
    }

    log(`v${VERSION} 已就绪（纯工具单脑 | 数据目录=${root} | 悬停=${engine.config.hoverDelayMs}ms | 收音=${engine.config.micMode} | PTT=${engine.config.pttKey}）`)
  }

  const ready = boot().catch((err) => {
    log(`启动失败: ${String(err?.message ?? err)}`)
  })

  let cleanupPromise = null
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise
    stopped = true
    clearTimeout(saveTimer)
    for (const d of disposers.splice(0)) {
      try { d?.() } catch { /* ignore */ }
    }
    cleanupPromise = engine.dispose().catch(() => {})
    return cleanupPromise
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => { cleanup().catch(() => {}) })
  } else if (typeof ctx?.on === 'function') {
    ctx.on('dispose', () => { cleanup().catch(() => {}) })
  }

  Object.defineProperty(cleanup, 'name', { value: name, configurable: true })
  return Object.assign(cleanup, {
    pluginName: name,
    version: VERSION,
    dataRoot: root,
    engine,
    ready,
    dispose: cleanup,
  })
}

export { SrpgbEngine, DEFAULT_CONFIG, PERSIST_CONFIG_KEYS, sanitizePersistConfig }
