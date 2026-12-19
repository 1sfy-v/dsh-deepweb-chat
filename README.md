# dsh-deepweb-chat · 聊天模式（严格隐私读屏 + 独立记忆）

给 DSH 增加一个独立的 **聊天模式**（preset id：`deepweb-chat`）。它只允许读取白名单浏览器窗口里**当前屏幕可见**的文字，在本机做 Windows OCR 和敏感信息屏蔽，把整理出的摘要写入自己的小本本；这套记忆与主模式长期记忆分开存放。

> v0.2.0 隐私加固版：默认只读浏览器窗口、敏感字段在离开本机插件边界前就屏蔽、原始截图默认不落盘、移除了聊天模式的全部联网工具，并增加对 DSH 0.2.x 的兼容预设逻辑。

## 它怎么工作

```text
白名单浏览器窗口（msedge.exe / chrome.exe / firefox.exe ...）
  │  screen_read：Pillow 截取当前可见窗口像素（默认不保存 PNG）
  ▼
本机 Windows.Media.Ocr 识别（winsdk）
  │  本地敏感信息过滤（返回模型 / 写入记录之前）
  ▼
已过滤 OCR 文本 ── chat_transcript_append ──▶ raw/<tr-id>.json（按行重叠去重）
  │  模型在聊天模式里写摘要
  ▼
chat_memory_save（写入前再次过滤）
  ▼
$DSH_HOME/whale-chat-memory/store.json（聊天模式专属记忆）
```

**数据流边界要记住：** 截屏、OCR、过滤、存储在本机完成；但为了让模型总结，过滤后的 OCR 文本仍会作为工具结果发送给你在 DSH 里配置的模型提供方（云端账号就是云端模型；本地模型才全程不出本机），也会记入当前 DSH 会话日志。想更私密，请使用本地模型，并只截取确实需要总结的窗口。

## v0.2 严格隐私默认值

| 配置项 | 默认值 | 作用 |
|---|---|---|
| `strictCapture` | `true` | 只允许白名单进程的可见浏览器窗口；不传 `window_title` 或传 `bbox` 会被拒绝 |
| `allowedProcesses` | `msedge.exe`, `chrome.exe`, `firefox.exe`, `brave.exe`, `chromium.exe` | 用 Windows 进程映像名校验，不只看窗口标题；DSH 自身进程不在白名单里 |
| `strictRedaction` | `true` | 整行屏蔽疑似敏感内容 + 正则屏蔽凭证/隐私标识；宁可多屏蔽 |
| `redactionCustomWords` | `[]` | 自定义敏感词，可在 profile 配置里追加 |
| `saveScreenshots` | `false` | 默认只生成临时截图，OCR 完立即删除；设为 `true` 才会保存**未脱敏的原始像素**到 `screenshots/` |

**过滤发生在哪里：**

- `screen_read`：OCR 原始文本先在本地过滤，然后才写入 `frames/`、追加转写、返回给模型；帧记录不保存原始未过滤文本。
- `chat_transcript_append`：手动传入的 `text` 也二次过滤，旧版本的已过滤帧仍会再次过滤。
- `chat_memory_save`：标题、摘要、要点、标签再次过滤后才写 `store.json`。
- 过滤结果只报告类别和数量（如“手机号×1、邮箱×1”），不把原始值写进错误信息或返回值。

**识别到的敏感模式包括：** 私钥块、JWT、Bearer 令牌、常见 API 密钥格式、含账号密码的 URL、邮箱、身份证号、手机号、长数字串、`password/token/api_key/CVV` 等凭证字段，以及整行出现“密码/验证码/银行卡/身份证/私钥/助记词/支付密码”等关键词的疑似敏感行。还可以用 `redactionCustomWords` 添加自己的敏感词。

> 这是保守的本地过滤，不是“万无一失”的数据防泄漏系统：OCR 可能把某个密钥认错几个字符而绕过正则，图像/二维码里的秘密也认不出来。真正的硬边界是**只截白名单浏览器 + 删掉不必要内容 + 默认不存截图**。发现新的敏感格式，请补正则或加自定义敏感词。

## 记忆隔离：不串台的设计

| 内容 | 位置 |
|---|---|
| 主模式长期记忆（若使用 `dsh-whale-memory`） | `$DSH_HOME/whale-memory/store.json` |
| 聊天模式摘要库 | `$DSH_HOME/whale-chat-memory/store.json` |
| 已过滤原始转写（OCR 证据） | `$DSH_HOME/whale-chat-memory/raw/` |
| 已过滤单帧记录 | `$DSH_HOME/whale-chat-memory/frames/` |
| 可选截屏目录（默认关闭且不脱敏） | `$DSH_HOME/whale-chat-memory/screenshots/` |

1. **Preset 作用域**：聊天模式的系统提示词由本插件注册唯一的 `complete: true` 段（独立人设 + 专属摘要索引 + 不可信数据规则），全局插件的 systemPrompt 注入被压掉。
2. **工具最小权限**：聊天模式只暴露本插件的 8 个工具（`screen_read`、`chat_transcript_*`、`chat_memory_*`）；`web_search / web_fetch / memory_*` 等一律不在白名单。agent 创建时再用 `tools.restrict({ allow: [...] })` 收紧为本插件工具；旧版 API 若报错会退回 `deny: memory_*`。
3. **存储哨兵**：聊天摘要库带 `kind: "dsh-deepweb-chat-store"` 标记；若 `storeDir` 指向 `whale-memory`（或子目录/`$DSH_HOME` 根目录）或 `store.json` 不属于本插件，启动即报错，避免误写/覆盖主记忆。
4. **主记忆插件侧门禁**：若你同时使用 `dsh-whale-memory`，请给它加 `onlyPresets: ['whale']` 模式过滤（本机版本已打补丁，公开包不包含那份第三方源码）；非 whale 模式的 agent 会在 agent 创建时遮掉主记忆提示词段并隐藏 `memory_*`。
5. **清理**：`chat_memory_forget(id, drop_transcript=true)` 现在会一起回收该转写引用且未被别处引用的单帧 JSON 和截图 PNG；DSH 会话日志本身不归本插件管理，需要你按 DSH 的会话清理功能处理。

**仍然做不到的“绝对保证”：** 同进程插件没有操作系统级沙箱；其它插件若主动读 `~/.dsh/whale-chat-memory` 或主记忆文件仍可能做到；用户把聊天摘要手动复制到主模式当然也会带过去。v0.2 做到的是工具层、提示词层、存储层的默认隔离与误写防护，不能替代用户权限隔离和多层审核。

## 兼容性：DSH 0.2.x 与 0.3.x

- `package.json` 的 `engines.dsh`：`^0.2.2-rc.5 || ^0.2.3-alpha.4 || ^0.3.0-rc.3`。
- **DSH 0.2.x（0.2.2-rc.5 / 0.2.3-alpha.4）**：已核对 `agentPresets.composedPreset`、`agent/created`、`tools.restrict({allow/deny})`、`systemPrompt` 的 `complete` 语义均存在；0.2.x 没有 `@deepseek-ai/dsh-tool-registry-native`，预设在读运行版本为 `0.2.*` 时会自动禁用这一行（0.2 的 `dsh-tools` 自身承担注册表）；同时移除了 0.3 才有的 working-directory-context / latest-reminder / tool-web 引用，减少对旧客户端的依赖。
- **DSH 0.3.x（0.3.0-rc.3 / rc.4 等）**：保留原生注册表白名单并实机加载。
- 运行时仍只支持 **Windows**：系统 Python 3.11、Pillow ≥ 11、`winsdk==1.0.0b10`、Windows 自带中文 OCR 包（`zh-Hans-CN`）；旧版 Android DSH 客户端不在支持范围。

## 安装

### 1. 安装 OCR 的 Python 依赖

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-python-deps.ps1
```

脚本会把 `pillow` / `winsdk` 装进本插件目录 `.pydeps/`（约 57 MB，不随发布包分发）。

### 2. 加入 DSH profile

把本目录交给 DSH：**Plugins → Add plugin** → 选择插件目录（或本地安装包）。安装后重启/重载 DSH，新建会话的模式选择里出现 **聊天模式**（`deepweb-chat`）。

> 如果 Add plugin 报找不到 `...\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs`，说明当前安装缺 pnpm 运行时；把 npm `pnpm` 包解压到该目录，或重装 DSH 恢复后再试。

### 3. 按需调整配置（可选）

在 profile 的 `cordis.patch.yml` 里按 id `deepweb-chat` 覆盖 config。例如：

```yaml
- id: deepweb-chat
  name: dsh-deepweb-chat
  config:
    strictCapture: true
    allowedProcesses: [msedge.exe, chrome.exe, firefox.exe]
    strictRedaction: true
    redactionCustomWords: ['项目代号', '某客户名']
    saveScreenshots: false
```

`saveScreenshots: true` 会保存未脱敏的完整窗口像素，截图本身没有遮挡，请只在明确需要时打开并自行加密/及时清理。

## 在聊天模式里怎么用

1. 新建会话，模式选 **聊天模式**。
2. 把 Edge/Chrome 里的 DeepSeek 网页摆在屏幕上**可见、未被遮挡、非最小化**的位置。
3. 对助手说「读一下屏幕上的对话」，助手会调用类似：

```text
screen_read({ window_title: "Edge", title: "DeepSeek 量子计算聊天" })
```

- `window_title` 是必填（严格模式）：匹配白名单浏览器的可见窗口标题；`bbox` 被拒绝，整屏抓取被拒绝。
- 第一屏带 `title` 时自动新建原始转写 `transcript_id`。
- OCR 结果中的疑似敏感信息会先变成 `[已屏蔽:…]`，助手只能看到过滤后的文本。

4. 网页往下滚一屏后说「继续读」，助手调用 `screen_read({ window_title: "Edge", transcript_id: "tr-..." })`，重叠行自动去掉。
5. 读完说「总结并记住」，助手调用 `chat_memory_save({ title, summary, key_points, tags, transcript_id })`，摘要再过滤后进入专属库。
6. 以后在聊天模式里用 `chat_memory_recall / list / get` 查摘要，`chat_transcript_read` 分页看已过滤原文，`chat_memory_forget(..., drop_transcript=true)` 清理摘要与关联原始文件。

### 工具一览

| 工具 | 作用 |
|---|---|
| `screen_read` | 严格白名单截当前可见浏览器窗口 → 本机 OCR → 脱敏 → 返回文本；可自动追加转写；默认不留截图 |
| `chat_transcript_append` | 把 `frame_id` 或手动 `text` 二次脱敏后追加到原始转写，重叠行去重 |
| `chat_transcript_read` | 分页读取已过滤原始转写 |
| `chat_memory_save` | 标题/摘要/要点/标签二次脱敏后保存专属摘要，可关联 `transcript_id` |
| `chat_memory_recall` | 按关键词/标签检索专属摘要 |
| `chat_memory_list` | 列出摘要索引 |
| `chat_memory_get` | 读取单条完整摘要 |
| `chat_memory_forget` | 删除摘要；`drop_transcript=true` 时回收未被引用的原始转写、单帧和截图文件 |

## 已知边界

- **只读可见像素**：窗口被 DSH 或其他应用遮挡时会连同遮挡物一起识别；最小化、锁屏会失败或只读到露出的部分。工具不切窗口、不自动滚动。
- **OCR 不是原文**：代码块、表格、公式、彩色小字可能丢或认错。摘要要核对关键数字；原文和摘要分开存。
- **过滤不是万能**：保守规则会误屏蔽正常讨论“密码/验证码/银行卡”的整行；也可能漏掉 OCR 认错格式的秘密或图片/二维码内容。不要用它读取你不想让云端模型看到的敏感信息——请用本地模型或不要按键。
- **模型调用会出网**：OCR/脱敏在本地，但发送给云端模型的内容仍由你的 DSH 模型路由决定；DSH 会话日志也会保留已过滤的 tool 结果。
- **主记忆隔离依赖正确安装**：若你使用其它全局记忆插件，请确认它在聊天模式里没有注入；工具白名单只覆盖本插件声明的工具。

## 开发与测试

```powershell
# 用 DSH 自带 Electron 作为 Node
$env:ELECTRON_RUN_AS_NODE = "1"
& $env:DSH_NODE_EXECUTABLE --test .\test\privacy.test.mjs .\test\store.test.mjs .\test\plugin.test.mjs .\test\whale-memory-gate.test.mjs

# 真实窗口冒烟（默认抓 Edge；也可指定可见测试窗口）
$env:SMOKE_PROCESS = "systemsettings.exe"; $env:SMOKE_WINDOW_TITLE = "设置"
& $env:DSH_NODE_EXECUTABLE .\scripts\smoke-live.mjs

# 单独测 OCR
python .\python\screen_ocr.py ocr-image --image <测试图.png> --json
```

## License

MIT
