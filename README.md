# `dsh-srpgb-lite` · 《霜港迷城》DSH-TUI 战棋战术参谋与鲸鱼娘桌宠插件
## This is a product of a Wish spell.
> **早期预览版与分发方式声明（Preview）**
> - 本插件当前处于 **早期预览阶段（Preview，非正式稳定版）**，仍在持续实机打磨中，接口与交互细节可能随版本演进调整。
> - 本项目 **仅通过 [GitHub 源码仓库](https://github.com/FCMJoe/dsh-srpgb-lite) 分发（`git clone` 或下载源码压缩包并在本地挂载安装），不发布 npm 包** —— 请勿执行 `npm install dsh-srpgb-lite`。

面向 **Windows 10 单机玩家 + `dsh-tui`** 的轻量战棋共驾插件，专为 **《霜港迷城》（Frosthaven 数字版）** 打磨，提供盘面识别参谋、回合辅助操作、原生透明鲸鱼娘桌宠与随包附赠的 AI 军师操作速查指南。

插件采用纯工具架构，直接接入你当前 `dsh-tui` 主会话正在使用的模型与上下文，**无需启动浏览器网页，也无需单独配置外部大模型密钥**；首次启动调用 Windows 10 自带的 `.NET Framework csc.exe` 自动编译本地原生组件，交互全程不抢游戏焦点，关闭终端时原生子进程同步退出、零后台残留。

---

## 一、开箱默认行为透明清单（装上之后默认不接什么、不下载什么）

刚挂载并启动本插件时，所有敏感外设、重型依赖与网络通道均保持最小静默边界：

1. **默认关麦，不接管录音设备**：麦克风默认档位为 `micMode: "off"`，启动时**不监听麦克风、不占用录音设备句柄**，需玩家主动通过桌宠右键面板或工具切换为 `ptt`（按住说话，默认 `CapsLock`，支持单键、修饰组合键及 `Ctrl+Alt` 等纯多修饰键）或 `always_on`（常开麦）；桌宠默认以**右下角迷你折叠挂件态**驻留（`petEnabled: true`、`showPetOnBoot: true`），收音、回话、挂起乃至烧牌提示全程**零自动弹框**；语音播报默认指向 Windows 10 系统自带离线音色 `Huihui`（`ttsMuted: false`）。
2. **默认不擅自挂载额外语音扩展包**：直接运行 `dsh plugin add` 或不带 `--with-voice` 参数运行 `install-dsh` 时，仅挂载本插件自身，**不会擅自修改宿主语音扩展配置**；仅当你显式追加 `--with-voice` 或在 DSH 中手动勾选时，才会启用 DSH 官方内置语音扩展包。
3. **默认零后台下载与零重型运行时**：装上与启动插件时，**绝不后台自动下载**约 230 MB 的本地 `SenseVoiceSmall` 语音识别模型权重，也不下载或安装 Python、Ollama、Electron、Whisper 等任何外部运行时；离线 OCR 与离线语音播报均直接复用 Windows 10 系统自带组件，仅在首次启动或 C# 源码变动时调用系统自带 `.NET Framework csc.exe` 本地编译约 150 KB 的原生小助手。
4. **默认零外部联网与零密钥存储**：插件自身不连接任何外部网络、无遥测上报、不存储任何大模型 API 密钥；看盘与决策完全复用当前 `dsh-tui` 主会话已选模型（仅当玩家主动切换到云端语音识别 `deepseek-asr` 或云端播报音色 `stella / tide` 时，才通过 DSH 宿主语音服务收发音频）。

---

## 二、运行环境与游戏前置设置

- **操作系统**：Windows 10（64 位）
- **运行依赖**：Node.js `>= 22`、DSH（`>= 0.3.0-rc.1 < 1.0.0`）
- **游戏画面设置（必选）**：
  1. 在《霜港迷城》显示设置中切换为 **「无边框窗口（Borderless Windowed）」**；
  2. **关闭「屏幕边缘滚动（Edge Panning）」**，避免辅助移动光标时触发镜头漂移。
- **适用边界**：仅限单机战役本地辅助游玩，不支持联机对战或含反作弊保护的游戏环境。

---

## 三、获取源码与 DSH 三步安装

### 第 0 步：获取本地源码

通过 Git 克隆或从 [GitHub 仓库主页](https://github.com/FCMJoe/dsh-srpgb-lite) 下载源码压缩包并解压到本地目录（不通过 npm 安装）：

```powershell
git clone https://github.com/FCMJoe/dsh-srpgb-lite.git dsh-srpgb-lite
cd dsh-srpgb-lite
```

下文命令中的 `<插件目录>` 请替换为你的本地源码目录，`<DSH数据目录>` 替换为你的 `DSH_HOME` 路径。

### 第 1 步：环境自检与原生组件编译

```powershell
node ./bin/dsh-srpgb-lite.js doctor --dsh-home "<DSH数据目录>"
```

该命令会自动调用系统自带 `.NET Framework csc.exe` 编译原生助手，并检查当前电脑的 Windows 10 离线 OCR、原生语音音色与麦克风设备状态。

### 第 2 步：挂载到 `dsh-tui`（二选一）

- **方式一（推荐，DSH 官方命令，仅挂载本插件）**：

```powershell
dsh plugin --profile dsh-tui add "<插件目录>"
```

- **方式二（内置脚本一键挂载，自动备份原配置）**：

```powershell
# 仅挂载本插件（默认不改动宿主语音扩展包）
node ./bin/dsh-srpgb-lite.js install-dsh dsh-tui --dsh-home "<DSH数据目录>"

# 如需同步启用 DSH 官方内置语音扩展包，再显式追加 --with-voice
node ./bin/dsh-srpgb-lite.js install-dsh dsh-tui --dsh-home "<DSH数据目录>" --with-voice
```

> 插件运行期偏好配置默认保存在 `<DSH数据目录>/dsh-srpgb-lite/config.json`（也可通过环境变量 `DSH_SRPGB_LITE_HOME` 自定义），缺少 `DSH_HOME` 且未显式指定时会报错拒绝，绝不静默写入用户主目录。

### 第 3 步：启动游戏与 `dsh-tui` 开玩（含主会话模型与思考档位建议）

按前置要求打开《霜港迷城》无边框窗口，再启动 `dsh-tui` 即可通过文字、语音或屏幕红圈与主会话共同看盘、商量配牌与辅助操作。

> **主会话模型与思考档位实战建议**
> - 本插件本身不内置独立大模型，看盘、查规则与辅助决策 **100% 跟随当前 `dsh-tui` 主会话所选模型与上下文**。
> - **如果你的主会话使用 `deepseek-flash`，强烈推荐将思考档位设为 `low`**：在战棋多步看盘、按需检索规则与连续点击回合中响应迅速不拖沓，同时足以胜任常规配牌、先攻规划与走位判断。

---

## 四、随包附赠：《霜港迷城》AI 军师操作速查指南与规则手册

本仓库已随包附赠一套经过脱敏整理、专门面向 AI 军师设计的《霜港迷城》速查文档，位于 [`guides/frosthaven/`](guides/frosthaven/霜港迷城操作速查指南.md) 目录，便于主会话快速上手插件工具避坑与游戏规则核对：

| 文件 | 用途说明 |
|---|---|
| [`guides/frosthaven/霜港迷城操作速查指南.md`](guides/frosthaven/霜港迷城操作速查指南.md) | 入口总指南：插件 4 工具调用手法、1280×720 坐标换算与省 Token 技巧、烧牌硬刹停处理、电子版界面地图及 **「看见 X → 去哪查」路由总表** |
| [`guides/frosthaven/rules/00-索引.md`](guides/frosthaven/rules/00-索引.md) | 规则文件夹总目录与 3 秒快速定位索引 |
| [`guides/frosthaven/rules/01-核心规则.md`](guides/frosthaven/rules/01-核心规则.md) | 回合流程、牌库上下半区、移动地形、攻击与修正、状态条件、长短休/弃牌抵伤、召唤物、元素、道具经验、怪物 AI 与前哨阶段 |
| [`guides/frosthaven/rules/02-职业与卡牌速查.md`](guides/frosthaven/rules/02-职业与卡牌速查.md) | 六大初始职业定位总览、初始卡牌（先攻 / 英文名 / 编号 / 已核对中文）索引与旗矛手实机要点 |
| [`guides/frosthaven/rules/03-界面与术语对照.md`](guides/frosthaven/rules/03-界面与术语对照.md) | 电子版常见按钮/状态词（`ACTIVE / 已弃置 / 移除` 等）、中英规则术语对照与 Win10 离线 OCR 常见误识对策 |
| [`guides/frosthaven/rules/04-查询与核实.md`](guides/frosthaven/rules/04-查询与核实.md) | 规则权威顺序（卡面优先）、中英牌名四步查法、公开资料入口与数字版差异核实原则 |

### 开局一键引导词（推荐直接复制到 `dsh-tui` 主会话）

每次新开《霜港迷城》战棋会话时，可直接复制下面这段话发给 `dsh-tui` 主会话（按需把 `<插件目录>` 替换为本插件所在目录，若当前工作目录就是插件目录则保留相对路径即可）：

```text
这局咱们一起玩《霜港迷城》（Frosthaven）。请先读取 guides/frosthaven/霜港迷城操作速查指南.md 了解 dsh-srpgb-lite 工具用法、避坑规则和「看见 X → 去哪查」路由表。
后续遇到卡牌、规则、状态、术语或界面疑问时，只按路由表按需读取 guides/frosthaven/rules/ 对应的一小节，不要一次性读完整本规则浪费上下文。
默认你先做战术军师（结论先行、回复简短），只有我明确说“你来操作/你代打”时再调用 srpgb_act；遇到烧牌抵伤弹窗一律等我拍板。
```

---

## 五、桌宠交互与快捷键一览

插件默认以**右下角迷你挂件折叠态**驻留：仅显示鲸鱼娘立绘与简洁状态角标，收音、转写、回话、挂起乃至烧牌提示期间**全程零自动弹框**（绝不遮挡右侧物品栏），并且对游戏截屏自动隐形（你手画的红圈标注会正常保留在截图中）。

| 操作 / 快捷键 | 作用说明 |
|---|---|
| **鼠标左键拖拽桌宠** | 仅移动桌宠位置，误点不会展开大面板，点击全程不抢游戏焦点 |
| **鼠标右键点击桌宠 / 面板** | 展开或收起上方胶囊控制面板（含麦克风三档切换、播报静音、屏幕画圈标注、挂起/继续、急停、右上角无焦点设置栏点按录键改键、面板 `×` 隐藏） |
| **`CapsLock`（默认按住说话键）** | 在按键收音模式下按住即可说话，自动抑制大小写指示灯闪烁；可在右键面板右上角设置栏无焦点点按录键改键（完整支持单键如 `RightAlt` / `F8` / `MouseX1`、`Ctrl/Alt/Shift` + 主键或侧键组合如 `Ctrl+Space` / `Alt+V` / `Ctrl+MouseX1`，以及 `Ctrl+Alt` / `Ctrl+Shift` 等纯多修饰键并自动持久化；松开任一组成键立即停麦防卡麦，使用 `Ctrl+Alt` 时若继续按下 `A` / `P` 触发全局热键会自动作废空收音，且自动拦截直接绑定冲突保留热键） |
| **`Ctrl+Alt+A`** | 1 秒内松开键鼠并挂起辅助操作，方便你手动改牌或走位（绝不因鼠标空闲抢回控制权）；操作完再按一次 `Ctrl+Alt+A`，自动重截当前盘面无缝续打 |
| **`Ctrl+Alt+P`** | 持久化隐藏或唤回桌宠本体（同样支持点击面板 `×`，或通过对话/语音口令「隐藏桌宠 / 显示桌宠」切换）；隐藏期间后台收放音与共驾照常运行，不会被开麦声音重新唤出 |
| **`Esc`** | 1 秒内紧急刹停，立即释放全部键鼠输入并中止当前在途操作 |

> 想换桌宠皮肤？直接替换 `assets/pet/` 目录下的 4 张表情立绘（`pet-happy.png`、`pet-inspect.png`、`pet-ask.png`、`pet-dizzy.png`）即可。

---

## 六、OCR 盘面识别与语音交互模式

### 1. 盘面识别与稳态等图
- **Windows 10 内置离线 OCR**：调用系统自带 `Windows.Media.Ocr` 提取画面文字与 `0..1000` 归一化坐标，支持通过 `cropBox` 对指定区域局部放大查看卡牌与技能细节；若当前宿主未挂载图像附件能力，会自动降级为纯文本 + OCR 坐标表。
- **2D 界面分区稳态检测**：在敌方 3D 行动动画播放期间本地静默等待画面停稳，避免动画中途反复无效截屏。
- **回合辅助与烧牌危机保护**：批量执行点击、按键等动作时内置 `70ms` 悬停触发高亮（`hoverDelayMs: 70`），默认不因轻碰鼠标打断（`mousePreempt: false`）；遇到《霜港迷城》受击 **烧牌（Burn/Loss）抵消致死伤害** 弹窗时，在点击前自动硬刹停并语音/桌宠询问，玩家可直接口头回复 **「确认烧牌」** 或 **「别烧，硬抗」**，也可右键展开面板点按钮拍板。

### 2. 收音三档、语音识别与语音播报
- **收音三档（独立切换，默认 `off` 关麦）**：
  - **常开麦（`always_on`）**：全双工实时监听，内置双层自回声抑制，且 6 字以内短口令（如「别烧，硬抗」）免受自回声误过滤；
  - **按住说话（`ptt`）**：默认 `CapsLock` 按住发声，支持单键、修饰组合键（如 `Ctrl+Space`、`Ctrl+MouseX1`）及纯多修饰键（如 `Ctrl+Alt`）与无焦点录键改键；
  - **关麦（`off`，默认）**：立即释放麦克风设备句柄。
- **语音识别双模式**：
  - **本地离线 `SenseVoiceSmall`（`sensevoice-local`）**：纯 CPU INT8 推理，零显存占用，模型目录默认随 `<DSH数据目录>` 自动解析（仅在启用对应语音扩展包并实际准备/转写时按需使用，不随插件启动静默下载）；
  - **云端 `deepseek-asr`**：通过 DSH 宿主语音服务转写，支持随时在桌宠设置或工具中切换。
- **语音播报与一键静音**：
  - **一键独立静音**：静音后仅更新桌宠文字气泡不发声，且绝不污染回声参考队列；
  - **5 种可选音色**：支持 Windows 10 系统原生离线 OneCore 语音 **`Huihui`（默认）/ `Yaoyao` / `Kangkang`**，以及 DSH 云端语音 **`stella` / `tide`**。

---

## 七、数据存储、磁盘占用与清理说明

本插件坚持「纯内存运行、最小落盘」原则，方便你清楚掌控每一类磁盘文件的来源、量级与清理方式：

### 1. 插件自身写入的文件（仅 2 类，总计约 150～300 KB）
- **运行偏好配置（约 0.5 KB）**：`<DSH数据目录>/dsh-srpgb-lite/config.json` 是插件唯一的运行期配置文件，仅按白名单记录 `micMode`、`pttKey`、`sttProvider`、`ttsVoice`、`petEnabled`、`hoverDelayMs` 等非敏感运行偏好，**绝不保存任何密钥**，配置变更后经 `60ms` 防抖覆盖写入。
- **本地现编原生助手（常态约 150～300 KB）**：`<插件目录>/native/bin/SrpgbNative-<源码哈希>.exe` 及其 `.sha256` 校验文件；首次加载或 `native/*.cs` 源码变化时调用系统 `csc.exe` 现编，采用 `.tmp.<pid>.<时间>` 原子重命名并在成功后自动清理旧版可执行文件（单个约 150 KB；若重编时旧版正被进程占用，则留待下次重编时自动清理）。
- **纯内存运行与手动 CLI 边界**：原生子进程仅通过 `stdin/stdout` 走 JSON-RPC 通信，截屏、OCR、键鼠钩子、麦克风收音与语音播报全程在内存（`MemoryStream`）中完成 —— **运行时不落盘临时图片、不写 `.wav` 音频文件、不生成独立日志文件**（运行日志统一走宿主 `ctx.logger`）。只有你手动执行 `install-dsh` / `uninstall-dsh` 时，才会写入 `<DSH数据目录>/backups/` 备份、目标 profile 的 `package.json` 及 `node_modules` 模块链接。

### 2. 真正占用磁盘空间的部分：DSH 宿主共享附件库
- **观测截图持久化**：每次带图观测——包括 `srpgb_observe`（默认 `includeImage: true`）、`srpgb_act` 末尾稳态/最终帧（`srpgb-steady.jpg` / `srpgb-frame.jpg`）、`wait_steady` 以及烧牌/审批截图（`srpgb-burn-crisis.jpg` / `srpgb-approval.jpg`）——均通过宿主 `ctx.attachments.saveImage()` 交由宿主 `attachment-local` 按 SHA256 内容寻址保存至 `<DSH数据目录>/attachments/v1/objects/<2位>/<sha256>`。单张 `1280×720` JPEG 约 **100～140 KB**；插件不会越权删除宿主共享附件库，因此高频游玩并执行数百次带图观测后，该目录会累积数十至百余 MB。
- **会话记录与请求派生缓存**：主会话记录（`<DSH数据目录>/sessions/`）内**不会嵌入图片 Base64**，仅保存 OCR 文本、动作回执与轻量的 `ImageBlock` 附件引用（`attachmentId / mediaType / bytes / width / height`）；宿主另会在 `<DSH数据目录>/cache/attachments/request-images/` 缓存发往模型请求时使用的派生图（可重建缓存，通常约数 MB）。

### 3. 落盘目录、典型量级与清理对照表

| 路径 | 写入方 | 典型体积量级 | 清理与省空间建议 |
|---|---|---|---|
| `<DSH数据目录>/dsh-srpgb-lite/config.json` | 本插件 | 约 `0.5 KB` | 卸载后若不再保留个人偏好，可手动删除整个 `dsh-srpgb-lite` 目录 |
| `<插件目录>/native/bin/SrpgbNative-*.exe` & `.sha256` | 本插件 | 常态约 `150～300 KB` | 新版编译后自动清理旧版；关闭 `dsh-tui` 后也可手动清空，下次启动自动重编 |
| `<DSH数据目录>/cache/attachments/request-images/` | DSH 宿主 | 通常数 MB | 属于可重建派生缓存；关闭 `dsh-tui` 后可直接安全清理 |
| `<DSH数据目录>/attachments/v1/objects/` | DSH 宿主 | 单张约 `100～140 KB`；高频多局可累积数十至百余 MB | 仅需读文字坐标时可传 `includeImage: false` 显著省空间与 Token；需释放空间时，在关闭 `dsh-tui` 后配合历史会话一并清理旧附件 |
| `<DSH数据目录>/sessions/` | DSH 宿主 | 仅存文字与轻量附件引用 | 不含 Base64 原图；按你自己的历史会话保留习惯在关闭 `dsh-tui` 后按需归档或清理 |
| `<DSH数据目录>/backups/` | 手动 CLI | 每次仅数 KB | 仅在运行 `install-dsh` / `uninstall-dsh` 时生成的 `package.json.bak` 备份，确认稳定后可按需清理 |

---

## 八、干净卸载

```powershell
node ./bin/dsh-srpgb-lite.js uninstall-dsh dsh-tui --dsh-home "<DSH数据目录>"
```

卸载脚本会先自动备份目标 profile 的配置文件，再移除插件声明并安全解除 `node_modules` 模块链接（绝不会删除插件源码目录）。如需彻底清除个人偏好，可再按需手动删除 `<DSH数据目录>/dsh-srpgb-lite` 运行数据目录。

---

## 九、开源协议、致谢与免责声明

### 许可证
本项目遵循双版权声明的 [MIT License](LICENSE)（保留原作者 `anfreshman` 版权并追加修改方署名 `FCMJoe`）。更多版本动态与上游派生改造详情，请查阅 [更新日志（CHANGELOG.md）](CHANGELOG.md) 与 [上游派生改造账本（PATCHES.md）](PATCHES.md)。

### 致谢
1. 衷心感谢上游项目 [anfreshman/dsh-skydive](https://github.com/anfreshman/dsh-skydive)（基线 Commit `ad1442c2`，MIT License）及原作者 **anfreshman**：上游项目提供了全双工语音活动检测（VAD）、自回声抑制算法、Windows 分层透明桌宠与屏幕标注底座，以及 MIT 授权的 4 张鲸鱼娘表情立绘（`assets/pet/*.png`）。
2. 衷心感谢随包规则速查中所引用的公开卡牌索引 [Senryoku/frosthaven](https://github.com/Senryoku/frosthaven) 及官方公开 FAQ 社区整理者。

### 非官方免责声明
- 本项目及随包附赠的 `guides/frosthaven/` 操作速查与规则摘要均为**非官方开源社区辅助工具与资料**，与 Cephalofair Games 及《Frosthaven》电子版发行方无任何隶属、授权或背书关系。
- 《Frosthaven》及相关商标、名称、设定与美术资产归其各自权利人所有。
- 本工具仅限单机本地辅助游玩使用，请勿用于任何联机对战、含反作弊保护的环境或任何违反游戏服务条款的场景。
