# 上游派生与改造账本（PATCHES.md）

## 1. 上游来源与协议基线

- **上游仓库**：[anfreshman/dsh-skydive](https://github.com/anfreshman/dsh-skydive)
- **上游许可证**：MIT License（`Copyright (c) 2026 anfreshman`）
- **派生基线 Commit**：`ad1442c2f6a7ee5f2e01dd0f2ab84a95c70d5f8c`（`2026-12-25 00:55:02 +0800`）
- **保留与致谢资产**：
  - 保留上游 MIT 许可下的 4 张鲸鱼娘桌宠表情立绘（`assets/pet/pet-happy.png`、`pet-inspect.png`、`pet-ask.png`、`pet-dizzy.png`）；
  - 继承并改造上游二阶带通全双工 VAD 与自回声抑制内核（`src/voice-duplex.js`）、GDI+ `UpdateLayeredWindow` 无焦点透明分层桌宠与红圈标注层（拆分为模块化 `native/*.cs` 多文件由 `csc.exe` 联编）。

## 2. 纯工具单脑架构与《霜港迷城》核心改造

| 编号 | 模块 / 文件 | 相对上游的核心改动 |
|---|---|---|
| **P-01** | `package.json`、`cordis.patch.yml`、`locale/{zh,en}.json`、`src/index.js`、`bin/dsh-srpgb-lite.js` | 更名独立包 `dsh-srpgb-lite`，补齐 DSH `>=0.3.0-rc.1 <1.0.0` 包装（`engines.dsh`、`icon`、`locale/{zh,en}.json`）；剥离 `webServer` 与 `llm` 注入，改为仅注入 `['attachments', 'tools', 'agents']`；彻底移除用户主目录回退，运行数据强制归入 `$DSH_SRPGB_LITE_HOME` 或 `$DSH_HOME/dsh-srpgb-lite`，`install-dsh` 精准对接 `$DSH_HOME/profiles/dsh-tui` 并强制操作前备份。 |
| **P-02** | `native/*.cs`、`src/pet-hud-state.js`、`src/native-bridge.js` | 将单文件 C# 原生助手拆分为职责正交的 `native/*.cs` 多文件联编架构；深色半透明玻璃 HUD 桌宠集成收音三档循环胶囊、静音胶囊、`画圈`、挂起/继续、急停与内嵌无焦点 PTT 改键（默认 `CapsLock` 抑制大小写灯乱跳），全程 `WS_EX_NOACTIVATE` 不抢游戏焦点且 `WDA_EXCLUDEFROMCAPTURE` 对截屏隐形。 |
| **P-03** | `src/tools.js`、`src/agent-bridge.js`、`src/engine.js` | 全面重构为**纯工具单脑架构**：彻底清理旁路独立小脑与自主大模型循环，将能力收敛为 4 个严格 JSON Schema 工具（`srpgb_observe` / `srpgb_act` / `srpgb_voice` / `srpgb_control`），截图经 `attachments.saveImage` 以 `ImageBlock` 直返主会话；通过 `AgentBridge` 直连 `ctx.agents` / `exec.agent`，实现语音与红圈自动 `steer` 唤醒/热纠偏及 `Ctrl+Alt+A` / `Esc` `<1s` `cancel` 中断。 |
| **P-04** | `src/steady-gate.js`、`src/engine.js`、`native/ScreenCapture.cs`、`native/WinRtOcr.cs` | 集成系统内置 WinRT `Windows.Media.Ocr` 零安装离线 OCR 坐标表与 `cropBox` 两段式局部放大；将早醒机制改为 **2D UI 分区稳态门控**，在敌方 20~30s 3D 动画期本地 0 Token 静默等待；点击悬停延迟默认 `70ms` 触发 Unity 高亮；无 UIA 树游戏底部固定 2D 确认/跳过栏豁免重复点击误拉黑；默认关闭碰鼠标打断。 |
| **P-05** | `src/voice.js`、`src/voice-runtime.js`、`src/voice-duplex.js`、`native/NativeMicController.cs`、`native/NativeTtsController.cs` | 用 Win32 `winmm.dll` (`waveIn`) 16kHz 原生收音与 WinRT OneCore 离线语音合成替代浏览器 WebAudio；移除全部内部/外部 LLM 语义分类调用，仅保留纯 STT 与零 LLM 本地确定性快捷口令；加固回声抑制（静音未外放文本绝不入回声队列，`<=6` 字短口令如“别烧，硬抗”免自回声误判）。 |
| **P-06** | `src/safety.js`、`src/steady-gate.js`、`native/ParentWatchdog.cs` | 新增《霜港迷城》受击焚烧（Burn/Loss）手牌抵消致死伤害危机弹窗前置硬刹停与口头/按钮拍板；`Esc` `<1s` 物理松键并联动 `agent.cancel`；新增父进程内核句柄 `SYNCHRONIZE` 存活守护 + Windows Job Object + `stdin` EOF 多重陪葬，强杀宿主进程 100% 零后台残留。 |

## 3. 精简移除的上游与旧版旁路文件

- `lib/client.js`、`lib/http.js`（浏览器 Web 面板与 SSE HTTP 路由，纯 TUI 不使用）
- `lib/dexter-motor.js`、`lib/msgpack-lite.js`（外部本地 VLA WebSocket 客户端）
- `src/llm-fast.js`、`src/planner.js`、`src/reflector.js`、`src/grounder.js`、`src/protocol.js`、`src/memory-store.js`（旧版旁路独立小脑与外部大模型推理循环，纯工具单脑架构统一交由 `dsh-tui` 主会话处理）
- `native/SkydiveNativeMac.swift`、`assets/demo/*`、`bench/*`（非 Windows 10 单机战棋核心资产）
