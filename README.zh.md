# 📦 @goodandready/dsh-ollama-cloud-provider

<div align="center">

<h3>面向 DeepSeek Harness 的 Ollama Cloud 模型提供商插件</h3>

<p>
  <a href="https://goodandready.app/"><img src="https://img.shields.io/badge/🌐_DSH_Hub-goodandready.app-ff4500.svg?style=for-the-badge&labelColor=1a1a2e" alt="GoodAndReady 展厅"></a>
  <a href="https://www.npmjs.com/package/@goodandready/dsh-ollama-cloud-provider"><img src="https://img.shields.io/npm/v/@goodandready/dsh-ollama-cloud-provider?style=for-the-badge&color=crimson&logo=npm" alt="npm 版本"></a>
  <a href="https://github.com/GooDAnDReaDY/dsh-ollama-cloud-provider/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge" alt="许可证"></a>
</p>

</div>

<table align="center">
  <tr>
    <td align="center">
      ⭐ <strong>如果您喜欢这个插件，请在 GitHub 上为它点亮 Star</strong> — 这能让我知道插件对您有用，并鼓励我继续开发和维护它。
      <br><br>
      🐛 <strong>如果您发现 Bug 或希望增加功能</strong>，请使用任意语言在 GitHub 上提交 Issue — 我会评估您的建议，并在后续版本中实现有价值的改进。
    </td>
  </tr>
</table>

---

面向 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/)（dsh）的 **Ollama Cloud** 模型提供商插件。

插件注册一个原生 LLM 路由 `ollama-cloud`（`https://ollama.com`），支持两种底层传输协议：

| 传输协议 | 端点 | 用途 |
|---|---|---|
| `native`（默认） | `POST /api/chat` | thinking、工具调用、usage 计数（NDJSON） |
| `openai-chat` | `POST /v1/chat/completions` | OpenAI 兼容部署与备用网关（SSE） |

密钥在每次请求时动态解析：在设置中更换凭据无需重启即可立即生效。

## 架构示意

```mermaid
graph LR
    subgraph DSH["DeepSeek Harness 核心"]
        Agent["DSH 智能体 / 聊天"]
        Creds["凭据服务 / 环境变量"]
    end

    subgraph Plugin["dsh-ollama-cloud-provider"]
        Router{"路由: ollama-cloud"}
        Pool["多账号连接池<br/>轮换、冷却、粘性会话"]
        Catalog["实时模型目录<br/>/v1/models + /api/tags"]
        Usage["余额与用量监控<br/>/api/balance + /api/usage"]

        subgraph Transports["底层传输协议"]
            T1["Native /api/chat (NDJSON)"]
            T2["OpenAI /v1/chat/completions (SSE)"]
        end
    end

    subgraph Ollama["Ollama Cloud 云端网关"]
        Chat["ollama.com/api/chat"]
        OpenAI["ollama.com/v1/chat/completions"]
        Billing["/api/balance, /api/usage"]
    end

    Agent --> Router
    Creds -.-> Pool
    Router --> Pool
    Pool --> Transports
    T1 --> Chat
    T2 --> OpenAI
    Catalog --> Router
    Usage --> Billing
```

## 功能全貌

- **两种底层传输协议**：按模型选择 Ollama 原生协议（NDJSON）或 OpenAI 兼容协议（SSE）。
- **全要素流式交互**：文本、深度思考（thinking）、工具调用、多模态图像、Token 统计与 finish reasons。
- **全局唯一工具调用 ID**：自动生成跨步不重复的工具调用标识符，彻底防止多步对话（如 PTC 预设）因 ID 冲突导致 DSH 会话日志校验失败。
- **实时模型目录**：自动从 `GET /v1/models` 获取模型列表，并结合 `GET /api/tags` 补全能力标记（`tools`、`thinking`、`vision`）。
- **精准模型元数据**：上下文长度、输入模态、推理等级与默认配置、工具支持状态及 API 开放性。
- **官方余额与用量分析**：集成官方 `/api/balance` 与 `/api/usage`，呈现可用额度、已购额度、24小时/7天/30天支出及按模型细分报表。
- **多账号智能轮换**：在输出首个 Token 之前，遇到 401/403/429 或额度耗尽自动切换至备用账号。冷却时间通过 SHA-256 哈希安全持久化。
- **会话粘性与路由规则**：支持单会话锁定同一账号，以及基于 Glob 通配符的 `模型 → 账号` 绑定规则。
- **拆分超时**：`firstChunkTimeoutMs` 限制首个流事件等待并在响应前允许账号轮换；`idleChunkTimeoutMs` 在流开始后遇停顿直接中止而不重试；`maxAttemptTimeoutMs` 限制单次尝试总预算。
- **按账号并发限制**：`maxConcurrentPerAccount` 将并发请求分散到空闲账号，超额请求进入可取消的 FIFO 队列，并在 `/state` 与 `/status` 暴露 `inFlight`/`queued` 计数。
- **上游断路器**：连续 502/503/504/网络/超时失败后打开，放行一次 half-open 探测并快速失败并给出重试提示；严格解析 `Retry-After`（秒或 HTTP 日期），用于重试与冷却并带上限与 ±15% 抖动。
- **工具调用修复**：在事件交给 DSH 之前对工具调用参数做确定性修复（Markdown 代码围栏、尾随逗号、原始换行、双重序列化）；合法 JSON 走快速路径，`length` 截断绝不补全，`repairedToolCalls` 写入请求日志（#197）。
- **自适应账号健康度**：可选 `routingStrategy: adaptive` 按衰减后的错误率与 TTFT 评分；冷启动账号保持中性，显式模型规则与健康的粘性会话优先，`/status` 暴露每账号健康度（#190）。
- **模型回退链**：`fallbackChains`（`pattern → fallbacks`）仅在开始流式输出前、主模型所有账号耗尽时（429/503/504/408、模型配额、不支持的模型）切换下一个模型；每回合最多 3 次、去重、跳过不支持图像/工具的模型，请求日志记录 `requestedModel`/`servedModel`/`fallbackReason`（#189）。
- **账号诊断**：`POST /dsh-ollama/accounts/probe` 以受限并发和 8 秒超时检查全部密钥，不返回密钥或原始响应头，并驱动设置页的「检查全部账号」结果；`POST /dsh-ollama/cooldowns/reset` 支持 `{ accountId }` 单账号重置（#191）。
- **上下文自动校准**：识别上下文超限错误、提取实际上限并作为 `calibratedContextWindow` 缓存 7 天，在响应前做一次安全的 `num_ctx` 降级重试；绝不裁剪消息，提示词过长时返回明确错误（#204）。
- **自动传输回退**：可选 `autoTransportFallback` 在流式输出前遇到 500/502/422 或 `MALFORMED_RESPONSE` 时自动在另一传输上重试一次，请求日志记录 `transportUsed`/`transportFallback`；成功的 `(model, transport)` 组合缓存 30 分钟，显式单模型传输不会被覆盖（#206）。
- **模型探测**：`POST /dsh-ollama/models/ping`、`/ollama ping <model>` 与模型列表中的 **Test** 按钮发送最小请求（`max_tokens: 16`、关闭推理、15 秒超时），按模型单飞并限流 3 秒，返回 `accountLabel`、`transport`、`ttftMs`、`totalMs`、`httpStatus` 与脱敏错误；请求日志标记 `isProbe: true` 且不计入热力图（#208）。
- **净化诊断包**：`GET /dsh-ollama/diagnostics`、`/ollama diag` 与 **复制诊断** 生成白名单 ≤32 KiB 报告，包含版本、运行时/断路器/冷却/缓存状态与最近 10 条请求元数据，并对令牌、请求头、本地路径和私有 IP 做双重脱敏（#209）。
- **配置导入导出**：`GET /dsh-ollama/config/export` 与 `POST /dsh-ollama/config/import`（支持 `dryRun` 预演）导出/导入白名单 JSON，不包含任何 API 密钥、令牌或本地路径；导入按现有账号标签映射 `accountRules`，通过 SSRF 校验 URL，丢弃密钥与未知字段，拒绝 `__proto__`/`constructor`/`prototype`，限制 128 KiB（#202）。
- **Web 搜索/抓取缓存**：每个提供者有界内存 TTL 缓存（100 条；默认搜索 600 秒 / 抓取 900 秒，`webCacheTtlSec: 0` 关闭），支持 single-flight、`fresh: true` 绕过，以及 `/status` 与 `/analytics` 中的 `webSearchCalls`/`webFetchCalls`/`webCacheHits` 计数；错误和无效 URL 不缓存（#199）。
- **智能工具预算**：`toolPriorityPatterns` 与 `toolExcludePatterns` 在 128 个上限前筛选工具并保护核心 harness 工具；request-log/state/status 提供 `toolsTotal`、`toolsSent`、`toolsDroppedCount`、`toolsDroppedSample`，设置页显示紧凑的丢弃工具徽章（#195）。
- **模型固定与过滤**：`pinnedModels` 排在最前，`hiddenModels` 从选择器隐藏但仍可按 id/回退链解析；设置页新增 Pin/Unpin、Hide/Show、搜索和 All/Pinned/Coding/Vision/Thinking/Tools/128k+/Hidden 过滤（#198）。
- **预算护栏**：`budgetGuardrails` 按可配置的 token/估算支出阈值每天/每会话仅警告一次，并可在请求发出前以包含当前/上限/估算的结构化错误阻止请求；可在配额卡片中编辑（#192）。
- **云端 + 本地混合池**：账号可为 `kind: local`，拥有独立 `apiBase` 与可选密钥、`fallbackOnly` 路由、短超时 `/api/tags` 发现（模型 `local/` 前缀）、云端 503 回退到本地，以及本地零成本/`local` 标记；link-local、metadata、内嵌凭据和非 HTTP 协议仍然禁止（#193）。
- **成本透明估算**：依据官方发布的价目表（包含闲时优惠折扣）进行费用估算，支持按模型覆盖价格。
- **Web UI 与交互卡片**：
  - **设置 → Ollama Cloud**：密钥配置、余额显示、账号池管理、模型白名单与协议切换。
  - **侧边栏配额指示卡片**：环形展示最高额度窗口（默认关闭且不产生后台轮询；可在名称旁显示 `planLabel`，例如 `PRO`）。
  - **中央用量分析面板**：支出窗口、请求热力图与用量走势。
- **`/ollama` 快捷指令**：快速查询状态、额度、余额、账号列表、执行联通性测试、单模型探测 `ping <model>` 与诊断 `diag`。
- **一键热更新**：在 DSH 设置页直接检测 npm 最新版本并快速安装更新；通过 `DSH_PROFILE_DIR`、`DSH_HOME` 或 `~/.dsh` 解析目标配置文件，名称与目录冲突时拒绝安装。

## Requirements / 系统要求

- **DeepSeek Harness**: `0.2.0-rc.2 || >=0.2.1-rc.2 <0.2.3-0 || >=0.2.2-0 <0.2.3-0 || >=0.3.0-alpha.1 <0.4.0-0 || >=0.2.3-0 <0.2.4-0 || >=0.4.0-rc.1 <0.5.0-0`（桌面版与 Web 配置文件）。
- **Node.js**: `>=22.0.0`。
- **Ollama Cloud 账户**: 一个或多个有效的 Ollama Cloud API Key 或兼容的代理端点。

## 安装指南

从 registry 安装已发布版本：

```bash
dsh plugin --profile web add @goodandready/dsh-ollama-cloud-provider@0.1.51
# DSH 桌面端：
dsh plugin --profile desktop add @goodandready/dsh-ollama-cloud-provider@0.1.51
```

安装完成后重启 dsh 或 DSH 桌面端，在模型列表中选择 **Ollama Cloud** 即可。

受支持的安装来源是 registry 中的精确版本。只有在开发插件本身时才需要从源码构建；参见 `README.md` 的 Development 一节。

## 网页搜索与抓取

当 DSH 提供 `web` 服务时，插件会把 Ollama Cloud 注册为搜索和抓取提供商（`id: ollama-cloud`）。
使用与聊天相同的凭据引用调用 `POST <apiBase>/api/web_search` 和 `POST <apiBase>/api/web_fetch`。
禁止重定向，传输失败重试一次，搜索结果上限 10 条，页面文本上限 256 KiB。
重复查询使用有界内存 TTL 缓存（每个提供者 100 条；默认搜索 600 秒 / 抓取 900 秒，`webCacheTtlSec: 0` 关闭），支持 single-flight 与 `fresh: true` 绕过；`webSearchCalls`/`webFetchCalls`/`webCacheHits` 计数暴露在 `/status` 和 `/analytics`，错误与无效 URL 不会被缓存（#199）。

```yaml
- id: web
  config:
    searchProvider: ollama-cloud
    fetchProvider: ollama-cloud
```

## 配置示例

```yaml
- id: llm-ollama-cloud
  name: "@goodandready/dsh-ollama-cloud-provider"
  config:
    apiKeyEnv: OLLAMA_API_KEY      # 环境变量名或 DSH 凭据名
    # apiKey: ...                  # 仅本地调试，严禁提交代码库
    transport: native              # native | openai-chat
    autoTransportFallback: false   # 响应前在另一传输上重试一次
    requestTimeoutMs: 300000
    streamIdleTimeoutMs: 300000
    visibleModels: []
    modelTransports: {}
    # pinnedModels: [gpt-oss:120b]
    # hiddenModels: [tiny:1b]
    # toolPriorityPatterns: [mcp__critical__*]
    # toolExcludePatterns: [mcp__noisy__*]
    # webCacheTtlSec: 600            # 0 关闭 Web 缓存
    # budgetGuardrails:
    #   warnQuotaPercent: 80
    #   dailyTokenLimit: null
    #   dailySpendUsdLimit: null
    #   sessionTokenLimit: null
    #   hardLimitAction: warn       # warn | block
    accounts:
      - label: Work
        apiKeyEnv: OLLAMA_API_KEY_2
      # - label: Local
      #   kind: local
      #   apiBase: http://127.0.0.1:11434
      #   fallbackOnly: true
    activeAccount: ''              # 固定指定活跃账号
    stickySession: true
    routingStrategy: ordered       # ordered | adaptive
    # fallbackChains:
    #   - pattern: "qwen3-coder*"
    #     fallbacks: [deepseek-v3.2]
    #     enabled: true
    showSidebarQuota: false
    planLabel: ''                  # 可选，例如 PRO
```

除 `apiKey` 外的所有配置项均可在 DSH 设置页直接修改。

### 配置项参考

| 配置项 | 默认值 |
|---|---|
| `apiKeyEnv` | `OLLAMA_API_KEY` |
| `apiKey` | —（仅限 composition） |
| `apiBase` | `https://ollama.com` |
| `openAiBase` | `https://ollama.com/v1` |
| `usageUrl` | `https://ollama.com/api/usage` |
| `balanceUrl` | `https://ollama.com/api/balance` |
| `transport` | `native` |
| `modelTransports` | `{}` |
| `requestTimeoutMs` | `300000` |
| `streamIdleTimeoutMs` | `300000` |
| `firstChunkTimeoutMs` | `attemptTimeoutMs` 或 `streamIdleTimeoutMs` |
| `idleChunkTimeoutMs` | `streamIdleTimeoutMs` |
| `attemptTimeoutMs` | `0`（关闭） |
| `maxAttemptTimeoutMs` | `attemptTimeoutMs` |
| `maxConcurrentPerAccount` | `0`（关闭） |
| `queueTimeoutMs` | `15000` |
| `circuitBreakerEnabled` | `true` |
| `autoTransportFallback` | `false` |
| `circuitBreakerFailureThreshold` | `5` |
| `circuitBreakerWindowMs` | `60000` |
| `circuitBreakerOpenMs` | `30000` |
| `retryMaxRetries` | `0` |
| `retryBaseDelayMs` | `250` |
| `retryMaxDelayMs` | `2000` |
| `retryJitter` | `0.2` |
| `visibleModels` | `[]` |
| `showAllModels` | `false` |
| `modelVisibility` | `{}` |
| `manualModels` | `[]` |
| `modelOverrides` | `{}` |
| `modelOrder` | `[]` |
| `pinnedModels` | `[]`（固定模型排在最前） |
| `hiddenModels` | `[]`（从选择器隐藏但仍可按 id 解析） |
| `toolPriorityPatterns` | `[]` |
| `toolExcludePatterns` | `[]` |
| `budgetGuardrails` | 默认仅警告关闭 |
| `webCacheTtlSec` | 默认 600/900（`0` 关闭） |
| `filterModelsByPlan` | `true` |
| `contextWindow` | 模型元数据 |
| `contextWindowOverrides` | `{}` |
| `maxOutputTokens` | 模型元数据 |
| `temperature`、`topK`、`topP`、`minP` | 提供商默认值 |
| `seed`、`repeatPenalty`、`repeatLastN` | 提供商默认值 |
| `numCtx`、`keepAlive`、`stop` | 提供商默认值 |
| `autoRefresh` | `true` |
| `refreshMinutes` | `1440`（`0` 表示仅启动时） |
| `accounts` | `[]`（可选 `kind: local`、`apiBase`、`fallbackOnly`） |
| `modelAccountRules` | `[]` |
| `stickySession` | `true` |
| `routingStrategy` | `ordered`（`ordered` \| `adaptive`） |
| `fallbackChains` | `[]` |
| `activeAccount` | `""` |
| `showSidebarQuota` | `false` |
| `planLabel` | `""` |
| `priceOverrides` | `{}` |
| `userAgent` | `dsh-ollama-cloud-provider/<版本>` |

### 密钥配置

1. DSH 配置中的 `config.apiKey`。
2. DSH 凭据服务中的 `apiKeyEnv`（默认 `OLLAMA_API_KEY`）。
3. 环境变量或 `$DSH_HOME/.env`。

密钥可在官方后台生成：<https://ollama.com/settings/keys>。云端网关仅接受 `Authorization: Bearer` 请求头。

### 多账号轮换与冷却重置

多账号在首字输出前自动轮换。鉴权失败（401/403）进入 5 分钟冷却期，配额错误遵循 Retry-After 响应头。可在设置页中通过「重置冷却」全局重置，或按账号行/探测结果重置，或调用 `POST /dsh-ollama/cooldowns/reset` 并传入可选的 `{ "accountId": "<标签>" }`（未知账号返回 404）。「检查全部账号」执行只读探测并显示每个账号的状态、延迟、冷却原因与模型级标记，绝不返回密钥或原始响应头。

### 自适应路由与回退链

设置 `routingStrategy: adaptive` 可按衰减的错误率与 TTFT 评分选择账号；无历史账号从中间分开始，显式 `modelAccountRules` 与健康粘性会话仍优先。`/status` 包含每账号的健康度快照。

`fallbackChains` 仅在主模型所有账号于流式输出前耗尽时（429/503/504/408、模型配额、不支持的模型）切换到下一个模型；已尝试模型跳过，每回合最多切换 3 次，图像/工具请求会跳过缺少相应能力的模型：

```yaml
fallbackChains:
  - pattern: "qwen3-coder*"
    fallbacks: ["deepseek-v3.2"]
    enabled: true
```

### 模型到账号路由规则

```yaml
modelAccountRules:
  - pattern: "*flash*"
    account: "Work"
```

## 设置页

在 **设置 → Ollama Cloud** 中：
- **密钥** — 状态、粘贴、清除、测试连接。
- **余额与用量** — 额度条、支出窗口、80%/95% 提示。
- **账号** — 额外密钥、花费、固定、移除、设置密钥、「检查全部账号」诊断（延迟、状态、冷却原因、模型标记）、单账号冷却重置与全局重置。
- **服务状态** — 可用性、延迟与最近检查时间。
- **模型→账号规则** — glob 规则。
- **路由** — 会话粘性与 ordered/adaptive 路由策略。
- **回退链** — 可启用的有序模型回退规则。
- **模型** — 搜索、刷新目录、隐藏模型、每模型传输（或继承默认传输）、价格/上下文/能力，并可 **Test** 单模型（显示 TTFT/总耗时与脱敏错误）。
- **手动目录条目** — 添加目录中不存在的模型。
- **生成默认值** — 采样与输出限制。
- **连接** — 基础地址、超时、输出上限、上下文覆盖。
- **超时与保护** — 首块/空闲/最大尝试超时、每账号并发限制与排队超时、断路器与自动传输回退。
- **发现** — 使用一次性密钥探测未保存的端点。
- **侧边栏** — 显示/隐藏配额卡片与计划标签。
- **配置导入导出** — **Export** 导出白名单 JSON；**Import** 先预演差异与警告再应用，文件不含密钥。
- **诊断** — **Copy diagnostics** 复制净化 Markdown 报告；剪贴板不可用时显示可选择的文本框。
- **插件更新** — 当前/最新版本与立即更新。

宿主还提供 `/dsh-ollama/config/export`、`/config/import`、`/models/ping` 与 `/diagnostics`：导出/诊断受只读 Host/Origin 保护并采用白名单脱敏；导入使用完整写保护且限制 128 KiB；模型探测按模型单飞、限流 3 秒、超时 15 秒。

## 常用指令

```bash
/ollama status            # 查看服务商状态、配额与模型数
/ollama usage             # 7 天支出与按模型细分
/ollama balance           # 包含额度与充值额度
/ollama accounts          # 账号池健康与支出
/ollama models            # 模型目录与参数能力
/ollama rules             # 模型到账号规则
/ollama test [model]      # 发送连通性测试请求
/ollama ping <model>      # 单模型实时诊断：TTFT/总耗时/账号/传输
/ollama diag              # 可复制的净化 Markdown 诊断报告
```

## 安全说明

- 写入路由要求 loopback 套接字、同源 `Origin`/`Referer` 以及宿主机认证；DNS 名称永远不会被视为 loopback。
- 更新路由仅在通过本地宿主机校验 `dsh-auth-*` Cookie 后才接受 Desktop 渲染器，与其他写入路由一致。
- API 密钥通过 DSH 凭据服务解析；浏览器只能获知是否已配置，无法读取密钥值。
- 自定义端点必须是完整的 `http(s)` 地址，不得包含账号密码或片段；link-local 与 metadata 地址会被拒绝。
- `/status` 缓存 10 秒；刷新、测试、端点发现、账号探测与模型探测路由为单飞并限流；配置导入限制 128 KiB，诊断报告限制 32 KiB。
- 账号探测只返回状态、延迟、冷却元数据与脱敏错误摘要；API 密钥与上游原始响应头不会离开本机。
- 配置导出使用显式白名单，不含密钥、令牌、环境变量名或本地路径；导入限制 128 KiB、通过 SSRF 校验 URL、丢弃密钥/未知字段并拒绝 `__proto__`/`constructor`/`prototype`。
- 诊断报告使用严格白名单与双重脱敏（令牌、`Authorization`/Cookie 头、本地路径、私有 IP），上限 32 KiB，绝不输出原始环境或完整配置。

## 故障排查

- **模型列表为空** — 打开 `GET /dsh-ollama/health`，`providerError` 会给出原因；检查 `apiBase`、网络和密钥。
- **401/403** — 密钥被拒绝并冷却 5 分钟；修复凭据后，在设置中重置冷却或调用 `POST /dsh-ollama/cooldowns/reset`。
- **所有账号都在冷却** — 错误会包含剩余时间和原因（`INVALID_CREDENTIAL`、`QUOTA`、`RATE_LIMIT`）。
- **代理没有 shell** — Ollama Cloud 会拒绝工具声明超过 128 个的请求，因此插件会限制列表。优先级为：宿主的核心工具、其他内置工具、`mcp__*` 声明，所以大量 MCP 工具会先被截断，`pwsh`（Windows）或 `bash`（POSIX）不会被丢弃。若确实有工具被截断，会输出一条包含具体名称的警告。
- **多次刷新后用量显示不可用** — `/api/usage` 限制每分钟 10 次；插件会提示 `usage rate limit reached; retry shortly`，请稍等一分钟。
- **更新按钮不可用** — 运行时未找到 DSH CLI；使用 `dsh plugin --profile web add ...@<版本>` 安装精确版本。
- **设置为只读** — 宿主的设置服务为只读；保存已禁用，徽章会说明原因。
- **网关 502/504** — 密钥会切换到下一个账号；路由表中会显示 `rotation`。
- **上下文窗口超限** — 适配器会从上游错误中读取实际上限、缓存 7 天并用更低的 `num_ctx` 做一次安全重试；若提示词本身过长则返回带实际上限的明确错误，绝不静默裁剪消息。
- **回退模型未生效** — 回退只在流式输出开始前且遇到 429/503/504/408、模型配额或模型不支持时触发；图像/工具请求会跳过缺少能力的模型。
- **原生传输工具调用 500** — 启用 `autoTransportFallback`，后续 30 分钟会直接使用可用传输；显式单模型传输会禁用回退。可用 `/ollama ping <model>` 或 **Test** 查看真实传输、账号与 TTFT。

## 限制与注意事项

- 默认使用 Ollama Cloud；本地 Ollama 服务器仅作为显式 `kind: local` 账号并配置用户自己的 `apiBase` 时使用；插件不会扫描局域网，也不管理本地 Ollama 服务。
- 云端 API 暂不提供向量嵌入（Embeddings）模型。
- 文件附件以文本句柄（handle）形式转发。
- `/api/usage` 限制为每分钟 10 次请求，插件已内置本地缓存以确保顺畅使用。
- 完整功能需要 Web 配置文件；TUI 终端环境保留 `/ollama` 命令与模型推理。

## 许可证

MIT © [GooDAnDReaDY](https://github.com/GooDAnDReaDY)。详见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
