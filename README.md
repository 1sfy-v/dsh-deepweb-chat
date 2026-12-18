# dsh-deepweb-chat · 聊天模式（读屏摘要 + 独立记忆）

给 DSH 增加一个独立的 **聊天模式**（preset id：`deepweb-chat`）。它能把屏幕上可见的 DeepSeek 网页对话用本机 OCR 读出来，整理成摘要，存进自己的小本本；这套记忆和主模式的长期记忆完全分开。

## 它怎么工作

```
屏幕上可见的 DeepSeek 网页
  │  screen_read（Pillow 截图，仅当前可见像素）
  ▼
本机 Windows.Media.Ocr 识别（winsdk，中文/英文）
  │  chat_transcript_append（按行重叠去重，存 raw/<tr-id>.json）
  ▼
模型在聊天模式里写摘要
  │  chat_memory_save
  ▼
$DSH_HOME/whale-chat-memory/store.json（聊天模式专属记忆）
```

- 不碰浏览器 cookie / token / localStorage。
- 不调用 `chat.deepseek.com` 的任何内部接口，不联网。
- 不自动点击、不自动滚动、不改网页；只读屏幕上当前可见的内容。
- 主模式记忆（例如 `dsh-whale-memory` 的 `$DSH_HOME/whale-memory/store.json`）保持原样，两套存储彼此不读写。

## 目录与隔离

| 内容 | 位置 |
|---|---|
| 插件代码 | 本目录（`dsh-deepweb-chat/`） |
| 聊天模式摘要库 | `$DSH_HOME/whale-chat-memory/store.json` |
| 聊天模式原始转写（OCR 证据） | `$DSH_HOME/whale-chat-memory/raw/` |
| 单帧 OCR 记录 | `$DSH_HOME/whale-chat-memory/frames/` |
| 截屏 PNG | `$DSH_HOME/whale-chat-memory/screenshots/` |
| 主模式长期记忆（如使用 `dsh-whale-memory`） | `$DSH_HOME/whale-memory/store.json` |

隔离分三层：

1. **Preset 作用域**：`dsh-deepweb-chat` 只挂在 `deepweb-chat` preset 里，主模式不注册 `chat_memory_*` / `screen_read`。
2. **提示词独占**：插件在聊天模式注册唯一的 `complete: true` 系统提示词段（独立人格 + 专属摘要索引），全局插件的 systemPrompt 注入（包含主模式记忆、语气插件）被压掉。
3. **工具与存储**：
   - 聊天模式创建 agent 时额外 `deny` 主记忆的 `memory_remember / memory_recall / memory_list / memory_forget`；
   - 如果你同时用 `dsh-whale-memory` 作主模式记忆，可给它加 `onlyPresets: ['whale']` 的模式过滤：其它 preset 的 agent 创建时用空提示词段遮住主记忆，并用 `restrict` 隐藏主记忆工具；主库文件保持原路径、原内容不变。公开包不包含该插件源码。
   - 可选：把 `onlyPresets` 设为 `[]` 可恢复旧行为（所有模式共享主记忆），但不建议在想要隔离时这么做。

## 安装

### 1. 安装 OCR 的 Python 依赖

需要本机有 Python 3.11 和联网安装依赖的能力；脚本会把 `pillow` / `winsdk` 装进插件目录 `.pydeps/`（该目录约 57 MB，不随发布包分发）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-python-deps.ps1
```

等价于：

```powershell
python -m pip install --target .\.pydeps pillow "winsdk==1.0.0b10"
```

Windows 需要安装中文 OCR 语言包（`Language.OCR~~~zh-CN`）。默认 OCR 语言 `zh-Hans-CN`。

### 2. 把插件加入 DSH 当前 profile

在 DSH 桌面端的 **Plugins → Add plugin** 里选择或粘贴本目录路径。

安装后重载/重启 DSH，新建会话时模式选择里会出现 **聊天模式**（id：`deepweb-chat`）。

> 如果 Add plugin 报 `Cannot find module ...\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs`，说明当前安装缺少 pnpm 运行时。把 npm 的 `pnpm` 包解压到 `resources\runtime\primary-runtime\dependencies\pnpm`（保留包内 `bin/`、`dist/` 等），或重装 DSH 恢复该目录后再点「重试」。

> 若 DSH 未热重载，重启一次生效。

## 在聊天模式里怎么用

1. 新建会话，模式选 **聊天模式**。
2. 把 Edge/Chrome 里的 DeepSeek 网页对话摆在屏幕上能看到的位置（不要最小化、别被 DSH 窗口挡住）。可以让浏览器和 DSH 并排，或者把浏览器放另一块屏。
3. 对助手说「读一下屏幕上的对话」。助手会调用：

```text
screen_read({ window_title: "Edge", title: "DeepSeek 量子计算聊天" })
```

   - `window_title` 可选，不传就读整个虚拟屏幕；也可以用 `bbox: [left, top, right, bottom]` 指定物理像素区域。
   - 第一屏带 `title` 时会自动新建原始转写 `transcript_id`。
4. 网页往下滚了一屏后，对助手说「继续读」。它会调用：

```text
screen_read({ window_title: "Edge", transcript_id: "tr-..." })
```

   新一屏开头与已有转写结尾重叠的行会被自动去掉。
5. 读完说「总结一下并记住」。助手会调用 `chat_memory_save({ title, summary, key_points, tags, transcript_id })`，摘要进入聊天模式专属库。
6. 以后在这个模式里可以问「之前读过的 xxx 讲了什么」，助手用 `chat_memory_recall` / `chat_memory_list` / `chat_memory_get` 查；需要核对 OCR 原文用 `chat_transcript_read`；删条目用 `chat_memory_forget`。

### 工具一览

| 工具 | 作用 |
|---|---|
| `screen_read` | 截当前可见屏幕/窗口/区域 → Windows OCR；返回 `frame_id`、OCR 文本；带 `title`/`transcript_id` 时自动追加原始转写 |
| `chat_transcript_append` | 把某个 `frame_id` 的 OCR 文本或手动 `text` 追加到原始转写，按重叠行去重 |
| `chat_transcript_read` | 分页读取原始转写（OCR 证据） |
| `chat_memory_save` | 保存/更新聊天模式专属摘要（可关联 `transcript_id`） |
| `chat_memory_recall` | 按关键词/标签检索摘要 |
| `chat_memory_list` | 列出摘要索引 |
| `chat_memory_get` | 读取单条完整摘要 |
| `chat_memory_forget` | 删除摘要，可选删除未被引用的原始转写 |

## 已知边界

- **只读可见像素**：如果浏览器被 DSH 窗口遮住、最小化、处于锁屏，`screen_read` 会失败或只识别到露出的部分。工具不会替你切换窗口，也不会自动滚动；滚动需要你自己来（或后续另加自动化）。
- **OCR 不是原文**：代码块、表格、公式、彩色小字可能丢或认错（实测日期里的 `-` 曾被识成 `一`）。所以原文转写和摘要分开存，摘要要核对关键数字。
- **隐私**：截屏 PNG 和 OCR 文本保存在聊天模式专属目录（本地），会包含屏幕上读到的内容；`chat_memory_forget` 可删摘要/转写，截图 PNG 目前不自动删，可手动清 `screenshots/`。
- **语言**：默认中文 OCR（`zh-Hans-CN`）；别的语言可传 `lang`，但系统要有对应 OCR 包。
- **Python 依赖**：首次使用前要装好 `pillow` 与 `winsdk` 到本插件 `.pydeps/`。

## 开发与测试

```powershell
# 用 DSH 自带的 Electron 当 Node（普通 PATH 没有 node）
$env:ELECTRON_RUN_AS_NODE = "1"
& $env:DSH_NODE_EXECUTABLE --test .\test\store.test.mjs .\test\plugin.test.mjs

# 单独测 OCR
python .\python\screen_ocr.py ocr-image --image <你的测试图.png> --json
```

## License

MIT
