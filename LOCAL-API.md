# Qoder 本地 OpenAI / Anthropic 接口（Rust 原生引擎）

此目录的 `scripts/local-api.sh` 默认编译并启动原生单线程 Rust 守护进程 `rust/ -> ~/.local/state/qorder-local/qorder-proxyd`（当未安装 Rust 或指定 `QODER_BACKEND_ENGINE=node` 时自动回退至 `clean/local.js`）。原有 `npm start` 入口和配置 API 也使用同一把密钥，仅监听本机。排队、Responses、Anthropic Messages 与管理端点统一由 8317 入口提供。

- Base URL 为 `http://127.0.0.1:8317/v1`（Anthropic `ANTHROPIC_BASE_URL` 为 `http://127.0.0.1:8317`），默认模型由菜单栏配置，初始值为 `auto`。模型列表在启动后从国际版 `qodercli` 加载，每小时刷新。
- 运行 `./scripts/local-api.sh copy-key` 将随机生成的密钥复制到剪贴板。密钥位于用户目录 `~/.local/state/qorder-local/api-key`，权限为 600。请求头支持 `Authorization: Bearer <密钥>` 或 `x-api-key: <密钥>`。
- 在当前 macOS 登录会话内使用 launchctl 运行，退出登录后需重新启动：

```bash
./scripts/local-api.sh status
./scripts/local-api.sh stop
./scripts/local-api.sh start
```

支持 `GET /v1/models`、`POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages`、`POST /v1/messages/count_tokens`，以及 Qoder 扩展管理接口：
- `GET /v1/qoder/compat`（带 ETag / 304 的模型能力与兼容规则包）
- `POST /v1/qoder/chat-command`（零 Token 对话内模型筛选与切换）
- `GET /v1/qoder/stats` / `POST /v1/qoder/stats/reset`（分模型耗时、成功率、工具重试率与积分统计）
- `GET /v1/qoder/probe` / `POST /v1/qoder/probe`（每日 CLI 版本变化自动能力重测）
- `GET /v1/qoder/cli-status` / `POST /v1/qoder/cli-update`（隐私脱敏的 CLI 登录/版本/更新状态与一键升级）

支持文本、内联图片（PNG/JPEG/WebP）、内联文件附件（`type: "file" | "input_file" | "document"` base64 自动挂载 `--attachment`）、实时思考块流式输出（OpenAI `reasoning_content` / Anthropic `thinking_delta`）、全量 8 档 `reasoning_effort`（`auto..ultracode`）、`max_retries`（`0..5`）、精确积分响应头 `X-Qoder-Credits` 与 `cached_tokens` 用量统计。384K 扩展输出采用 `~/.local/state/qorder-local/output-profiles/<key>-<limit>` 持久化温暖配置目录，避免每次请求冷解包运行时目录。默认并发数为 2，可在菜单栏调整。默认超时为每个 CLI 进程 300 秒。

```bash
curl -sS http://127.0.0.1:8317/v1/chat/completions \
  -H "Authorization: Bearer $(cat ~/.local/state/qorder-local/api-key)" \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'
```
强制函数调用依赖模型生成 JSON。如果格式不符，代理会额外请求一次，可能增加额度消耗。

### macOS 菜单栏

点击 Q 图标可查看状态。点击接口地址可复制地址。「复制 API Key」仅在点击时读取密钥并复制到本机剪贴板，菜单中不展示密钥。「重启代理」会中断正在进行的请求，保留原密钥。「关闭代理」会同时退出服务和图标。关闭后，在项目目录执行 `./scripts/local-api.sh start` 可重新启动。

### 图片输入

当前 8317 入口已验证 DeepSeek-V4-Pro、DeepSeek-Flash 和 auto。GET /v1/models 的 capabilities.vision 标明本代理是否开放图片输入。未验证的模型收到图片时返回 400，代理不会自动更换模型。

- Claude Code 经 CC Switch 路由时，可直接粘贴截图。Chat Completions 使用 image_url.url，Responses 使用 input_image 的 image_url 字符串。两者均传入 data:image/png;base64,... 形式的内嵌数据。
- 接收 PNG、JPEG、WebP，最多 4 张，单张最多 5 MiB，图片合计最多 12 MiB，整个 JSON 请求最多 20 MiB。历史消息中的图片也计入。拒绝远程链接和本机文件路径。
- 代理通过标准输入向 Qoder CLI 传图，不创建图片文件。CLI 会上传到 Qoder 服务，已有的日志、钩子和数据策略仍然适用。请先遮盖敏感信息。工具列表仍受原有权限限制。

### 代理设置与请求统计

点击菜单栏 Q → 代理设置，选择要编辑的模型，修改后点击保存。配置保存在用户私有目录 `~/.local/state/qorder-local/preferences.json`，从下一次调用起生效。面板通过代理与菜单栏进程之间的管道通信。

- 默认模型只在请求省略 model 时使用。CC Switch 发送具体模型名，按该名称分别编辑 DeepSeek-V4-Pro、DeepSeek-Flash。选择 auto 时使用 auto 的独立配置。
- 客户端优先会保留客户端明确指定的值。代理优先会覆盖同名参数，未设置的字段仍接受客户端值。关闭思考时不传强度或预算。固定预算需开启思考，且应小于最大输出。模型可能限制或忽略部分参数。
- 上下文窗口、思考预算、最大输出均使用分档滑块，最左侧为自动。点击右侧数值可直接选择预设。上下文 128K 表示 128,000 Token。调整上下文窗口不会开启跨会话记忆。图片开关只能关闭已验证的图片能力。
- 最大并发可选 1–16，单次 CLI 调用超时提供 10 秒到 60 分钟的预设。默认 2 和 300 秒。修改并发不会取消运行中的请求。
- 请求统计按本次服务启动累计，显示排队、成功、失败、分模型计数及最近一次传给 CLI 的参数。它不保存对话正文，不代表上游实际使用的 Token 或计费数据。

### 模型列表

点击菜单栏 Q → 模型列表。可搜索模型 ID，点击复制图标复制单个 ID，或点击「复制列表」复制当前筛选结果。点击「设置」只进入该模型的参数页，不会切换客户端使用的模型。列表与 GET /v1/models 共用同一份数据，每小时刷新。

### 8317 模型参数查询

使用同一 Bearer 密钥请求 `GET /v1/models` 或 `GET /v1/models/DeepSeek-Flash`。列表和详情返回相同的模型字段。菜单栏保存后下次查询即生效，未配置或未知的数值为 null。

- `is_default` 表示代理默认模型。`context_length` 与 `context_window` 为配置窗口。`max_output_tokens` 是 CLI 可指定的最大档位。`expected_request_max_tokens` 估算没有客户端覆盖时的请求值，使用代理处理后的有效档位或本机抽测回退值，不保证上游容量或实际生成长度。
- `defaults` 提供代理配置的上下文、最大输出、思考模式、预算、推理强度。`priority` 为 client 时优先使用调用方参数，为 proxy 时优先使用已设的代理参数。
- `input_modalities`、`output_modalities` 和 `capabilities` 描述本代理开放的功能。工具调用依赖文本解析。
- `observed` 为本机历史抽测记录，含日期、CLI 版本、日志中的 fallback_request_max_tokens 与占用比例推算的 context_accounting_tokens。数据来自可选的 ~/.local/state/qorder-local/model-observation.json，刷新列表时按 cli_version 和 model_ids 匹配。远端策略可能变化。查询不会触发推理。

### 384K 输出参数（2026-12-18）

macOS 国际版 1.1.114 的 DeepSeek-Flash 和 DeepSeek-V4-Pro 支持传入最高 393216 的请求值。菜单栏提供自动、16384、32768、65536、131072、262144、393216。本机两个模型的默认上限均已设为 393216。Chat Completions 使用 max_tokens 或 max_completion_tokens，Responses 使用 max_output_tokens。大于 200000 的输出需选 1M 窗口。仅传入 200000 窗口而未指定输出时，超出窗口的 384K 默认值会降到 131072。客户端优先时，以客户端请求为准。需要固定设置时可在菜单栏选择代理优先。

原版 --max-output-tokens 只识别 16k 和 32k，其他档位通过每个子进程独立的 --config-dir 和 model.preferences 设置 maxTokens。临时目录以符号链接使用本机登录目录，通过 --settings 加载既有用户设置，进程退出时回收。强制中断代理可能遗留临时目录。其他模型保持旧策略。

响应头 X-Qoder-Output-Mode 中 preset 表示直接档位，model_preference 表示独立模型配置，capped 表示请求值已下调，default 是未指定值，unsupported 或 unknown 表示缺少对应支持。X-Qoder-Expected-Max-Tokens 是预期请求值。CLI 报告 max_tokens 且有已生成的内容时，使用流式 CLI 的请求以 length 或 incomplete 标记截断。

原版两模型均验证了 requestMaxTokens 393216。8317 并发复测 Flash 流式 393216、Pro 非流式 384000 都返回正确短答案，日志参数与请求一致。大于 32768 的扩展档位使用 CLI 的 --include-partial-messages，按正文增量刷新等待超时，以免持续生成的请求在 300 秒时中断。响应时间仍受代理超时、上游和客户端限制。

### 1M 长上下文实测（2026-12-18，国际版 CLI 1.1.114）

`scripts/probe-context.js` 通过临时本机端口启动相同的代理代码和本机配置，调用真实 Qoder 服务，消耗额度。按指定组数生成随机三位数，在开头、约 25%、50%、75% 和末尾放置五个随机十六进制标记，通过流式 Chat Completions 要求模型按顺序复述。运行示例为 `node scripts/probe-context.js DeepSeek-Flash 478500 1000000 32768`。组数与 Token 数不同，实际占用比例随随机数据变化。

| 模型 | 组数 | 输出档位 | CLI 占用比例 | 返回结果 | 耗时 |
|---|---:|---:|---:|---|---:|
| Flash | 478500 | 32768 | 95.9924% | 5/5 顺序正确 | 26.5s |
| Pro | 478500 | 32768 | 95.9985% | 5/5 顺序正确 | 169.7s |
| Flash | 489500 | 16384 | 98.1920% | 5/5 顺序正确 | 27.3s |
| Flash | 489500 | 32768 | 98.1926% | 5/5 顺序正确 | 27.4s |
| Flash | 498300 | 32768 | 未返回 | 两次上游 413 | 16.8s / 16.9s |

上述调用中 input_tokens 返回 0，占用比例来自 context_usage_ratio。成功组的 CLI 日志均为单轮，未看到压缩或截断记录。五点检索无法证明所有输入均无损保留。失败组仅能根据前几组推算接近满窗口，无法确定上游限制按字节还是 Token 计算。流式响应开始后的上游 413 通过 SSE 错误码 upstream_request_too_large 返回，客户端应检查错误事件。

### 直连对照与超限处理（2026-12-18）

修复后用同一份 DeepSeek-Flash 合成输入对照 CLI 直连和本机 8317。100,372 字符样本，两侧 CLI 的 text_length 均为 100372，返回的五个标记及顺序一致。1,993,572 字符样本，直连与代理的 CLI 均记录上游 413，修复前代理包装后为 1,993,716 字符，修复后为 1,993,572 字符。这里计量的是字符，无法据此确定 Token 上限。

国际版单条普通用户文本直接走标准输入，命令样式的输入、多轮历史和带工具的请求保留结构包装。上游在首个有效内容之前拒绝请求时，流式与非流式接口均可返回 HTTP 413 和 JSON 错误码 upstream_request_too_large。已开始发送内容的流仍使用 SSE 错误事件。等待首段内容时不会提前返回 HTTP 200，客户端应为长输入设置足够的等待时间。

### 上下文与思考开关对照（2026-12-18）

国际版 Qoder CLI 1.1.114 的 DeepSeek-Flash 和 DeepSeek-V4-Pro 都验证了 200000 与 1000000。原版对 128000、256000、512000 记录 Ignoring context window。此版本的这两个模型只显示自动与两档已验证预设。代理对优先级合并后仍不在两档内的显式窗口返回 HTTP 400 和 `unsupported_context_window`。自动表示不指定，由 CLI 决定。多轮请求请传回完整历史，独立请求之间不保存会话。

菜单栏 Q → 设置 → 编辑模型，可分别选上下文窗口和思考模式。客户端优先允许请求覆盖设置，代理优先使用已经设置的字段。开关可用 `thinking: true`、`thinking: false`、`thinking: {"type":"enabled","budget_tokens":4096}` 或 `thinking: {"type":"disabled"}`。也接受 enable_thinking 和 reasoning_effort 为 none 的关闭方式。关闭时不向 CLI 发送预算或思考强度。原版单独传 enabled 会报错，因此开启但未提供预算时代理使用 4096，若最大输出较小则至多取最大输出减一。adaptive 由 CLI 自行决定。

Chat Completions 示例

```json
{"model":"DeepSeek-Flash","context_window":1000000,"thinking":true,"messages":[{"role":"user","content":"请计算 173 × 29 − 37"}]}
```

Responses 示例

```json
{"model":"DeepSeek-V4-Pro","context_window":200000,"thinking":false,"input":"请仅回复 OK"}
```

响应头 X-Qoder-Context-Window、X-Qoder-Thinking、X-Qoder-Thinking-Budget 表示代理解析出的请求参数，未指定的窗口或预算省略。模型详情中 context_window_options 是已验证窗口，thinking_modes 是代理可接收的模式。思考块不作为答案返回。

用相同算式直接调用 CLI，再通过独立本机代理调用 CLI，仅检查响应块类型与占用比例。下表中 1M 两列为原版与代理相同的测量值，200K 两列为代理结果。开启均观察到 thinking 和 text，关闭仅有 text。

| 模型 | 1M 开启 | 1M 关闭 | 200K 开启 | 200K 关闭 |
|---|---:|---:|---:|---:|
| Flash | 0.2779% | 0.2754% | 1.3895% | 1.3770% |
| Pro | 0.2845% | 0.2753% | 1.4225% | 1.3765% |

八组代理测试中 Pro 200K 关闭思考时算式回答 5010，正确答案为 4980。原版关闭思考时也出现算错，开关验证与答题准确率分别判断。正式 8317 服务另测两个模型各两次，1M 开启和 200K 关闭均正确找回历史消息的随机工单号。

### Claude Code 经 CC Switch 路由（2026-12-18）

本机 Claude Code 2.1.311 经 127.0.0.1:15721 转到 Qoder Local 的 127.0.0.1:8317/v1/chat/completions。路由和直连的供应商选择分别保存，查实际目标时以 CC Switch 路由页和转发日志为准。Claude Code 使用 1M 模型配置，代理的 DeepSeek-Flash 和 DeepSeek-V4-Pro 也分别配置 1000000。CC Switch 此次转换未发送 context_window，代理使用本机模型设置。

测试使用隔离目录中的真实 Claude Code 非交互会话，禁用工具、MCP、会话持久化与用户钩子，用单次 --settings 中的 alwaysThinkingEnabled 切换。当前版本开启时转发 reasoning_effort，关闭时省略它。Qoder CLI 省略 thinking 后仍可能返回思考块。因此仅在 Chat Completions 同时带 claude-cli/ User-Agent 和 x-claude-code-session-id 时，将有效推理强度映射到 enabled，无强度时映射到 disabled。显式 thinking、预算和代理优先设置仍然生效。此识别只用于参数兼容，不用作鉴权。

| Claude Code 档位 | 后端 | 设定 | 原始 CLI 响应块 | 五点检索 |
|---|---|---|---|---|
| Sonnet | DeepSeek-Flash | 开启 | thinking、text | 5/5 |
| Sonnet | DeepSeek-Flash | 关闭 | text | 5/5 |
| Opus | DeepSeek-V4-Pro | 开启 | thinking、text | 5/5 |
| Opus | DeepSeek-V4-Pro | 关闭 | text | 5/5 |

以上使用 12500 组三位数的消息内检索，明确指定不查文件。另一个短英文提示在原版 CLI 和代理链路上都触发过 DSML 工具文本，未执行命令。测试只核对块类型，不向客户端展示思考正文。

实际 1M 路由测试使用同样的 Claude Code 入口，每次发送 478500 组三位数与五个随机标记。Claude Code 两次均报告 contextWindow 1000000。Qoder CLI 日志均为 1914195 字符、单轮、requestMaxTokens 32768。Sonnet → Flash 开启思考，context_usage_ratio 为 0.959934，耗时 23.3 秒。Opus → Pro 关闭思考，context_usage_ratio 为 0.959907，耗时 171.5 秒。两组均按顺序准确找回五个标记，未验证满 1000000 输入以及跨轮自动压缩。Claude Code 的 modelUsage.maxOutputTokens 显示 64000，不能作为 Qoder 实际单次输出上限。

### 384K 默认值的长文本回传测试（2026-12-18）

运行 `python3 scripts/probe-output.py DeepSeek-Flash 196608` 或改为 DeepSeek-V4-Pro。脚本会调用真实服务并消耗额度，不传最大输出参数。输入为 196608 组三位数，以单个空格分隔，共 786431 个字符。按前面 CLI 占用率测得的每组约 2 个 Token，目标约 393216 Token。下列长度按去除两端空白后的返回正文统计，不能当作计费读数。

| 模型与运行方式 | 返回字符数 | 与输入连续相等的前缀字符数 | 结束原因 | 秒 |
|---|---:|---:|---|---:|
| Flash，原流式路径 | 127999 | 127999 | length | 194.8 |
| Pro，原流式路径 | 11701 | 11611 | 300 秒超时，中断 | 300.6 |
| Flash，逐段转发复测 | 181226 | 53227 | length | 296.5 |
| Pro，逐段转发复测 | 46495 | 5549 | stop | 273.9 |

复测使用独立本机端口的新版代理，首段分别耗时 21.5 秒和 58.1 秒。两者均未写满请求值，CLI 还可能在一次代理请求内发起多次上游调用。短样本 Flash 23999 字符、Pro 9999 字符均逐字一致。常驻 8317 更新后 Flash 4799 字符逐字一致，200K 上下文降档回归返回 131072 请求上限并找回工单号。

Claude Code 2.1.311 的 CLAUDE_CODE_MAX_OUTPUT_TOKENS 已设为 393216。隔离本机接收端测得该客户端传 65536 时保留原值，配置 393216 时实际发送 128000。通过 CC Switch 的 Sonnet 请求也观察到 128000。保留客户端优先，不强行放大显式请求。

### 客户端同步模型能力

启动时使用 Bearer 鉴权调用 `GET /v1/models`，按 id 保存各模型的 `model_revision`。Chat Completions、Responses 和模型详情响应头中的 `X-Qoder-Model-Revision` 对应同一个版本值。发现版本变化时请求 `GET /v1/models/{id}` 刷新该模型。新增和下架需重新拉取列表。只解析 id 的客户端需要自行适配这些扩展字段。

- `defaults` 是代理默认配置，`max_context_tokens` 是已验证的最大窗口档位，`max_completion_tokens` 与 `max_output_tokens` 是可请求上限。未知数值为 null。客户端自身可能进一步限制输出。
- `output_policy` 标明 200K 窗口下继承的降档值、增量输出与超时刷新门槛，以及两个接口的截断标志。带工具的回答仍需先缓冲校验。guaranteed_output_tokens 为 null 表示没有保底生成长度。
- `observed.output_test` 为本机长文本回传的一次抽测，request_tokens 为请求上限，characters 与 matching_prefix_characters 单位是字符。日期单独记录。没有对应测量时为 null。
