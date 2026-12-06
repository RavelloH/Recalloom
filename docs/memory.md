# Agent 记忆（Memory）

Memory 是独立于知识库的长期记忆领域：Agent 在对话中自动积累关于用户的事实、偏好、决定、约束与经验，并在之后的对话中按需召回。它与知识文档共用 D1、Workers AI 与后台调度，但数据表、向量索引、授权范围和备份格式都相互独立；普通文件工具无法读写记忆。

设计目标是**低消耗、无需维护**：召回不调用生成模型；归纳每批只调用一次低价模型；待处理状态都有自动出口，记忆页面只是可选的查看与纠正窗口。

## 数据模型

| 概念 | 说明 |
| --- | --- |
| 记忆条目 | 一句自包含的陈述，类型为事实、事件、决定、偏好、约束、经验或意图之一；类型不可变。可带主体/属性键形成“单值身份”，同一身份同时只能有一个当前值。 |
| 约束力 | `must_not`/`must`/`should`/`prefer`/`none`，与类型正交。召回的约束通道按约束力选取；服务端对“不要、禁止、never”等表达做确定性兜底，至少视为 `should`。 |
| 语义版本 | 每次 `correct`（原内容错误）、`supersede`（现实变化）、`refine`（更精确）、`invalidate`（结束）都生成一个不可变版本，保存完整正文、有效期、处置和证据。`reinforce` 只追加证据。被纠正的旧版本永远不会作为历史事实返回。 |
| 证据 | 每个版本引用来源：用户陈述、用户纠正、可信观测可以建立或改变记忆；助手报告与外部内容不能。 |
| 有效期 | 已知 / 未知 / 无界端点分开记录；自然日按来源时区换算为半开区间；未知不当作无界。 |
| 场景与目标 | 跨会话的项目、主题或目标，与记忆多对多。只能显式挂载，相似度不会合并或归属。 |
| Checkpoint | 场景当前状态中只有记忆才知道的部分：批准范围（不等于执行许可）、已验证结论、下一步（区分助手建议与用户确认）、约束引用。进度与待办以任务系统为准。 |

## 授权

OAuth 范围：`notes:read`、`notes:write`、`memory:read`、`memory:write`。授权页上的选择即最终授予的范围；服务端要求至少一项读取权限，写入必须同时具备对应读取权限，刷新令牌不会扩大范围。

| 预设 | 范围 | 用途 |
| --- | --- | --- |
| 知识库读写（默认） | `notes:read notes:write` | 现有 MCP 客户端，行为不变 |
| 知识库只读 | `notes:read` | |
| 记忆 Provider | `notes:read memory:read memory:write` | Hermes 记忆 Provider：可读知识、只写记忆 |
| 完整访问 | 全部四项 | |

撤销单个 OAuth 授权只隔离该客户端（包括正在进行的写入），不影响其他客户端。撤回、恢复、永久遗忘、场景删除与备份导入导出只对网页登录的所有者开放。

## 部署

Memory 使用的 D1 表包含在常规迁移中，部署后即可通过网页与 MCP 使用。语义召回需要一个**单独的** Vectorize 索引（可选）：

```bash
pnpm exec wrangler vectorize create recalloom-memory --dimensions=512 --metric=cosine
pnpm exec wrangler vectorize create-metadata-index recalloom-memory --property-name=scope --type=string
pnpm exec wrangler vectorize create-metadata-index recalloom-memory --property-name=gen --type=number
```

元数据索引必须在写入向量之前创建。然后在 Workers Builds 的构建变量中设置 `RECALLOOM_MEMORY_INDEX=recalloom-memory`，部署脚本会生成 `MEMORY_VECTORIZE` 绑定；不能与知识库索引同名。未设置时，记忆照常读写，召回退化为字面匹配，索引任务保留到绑定可用后再处理。

## Provider REST API

位于既有 OAuth 资源之下：`<origin>/mcp/provider/v1/`，与 MCP 使用同一令牌 audience；无令牌请求直接返回 401，不会回落到网页 Cookie 认证。请求体为 JSON，上限 64 KB，响应 `no-store`。

| 端点 | 权限 | 说明 |
| --- | --- | --- |
| `GET capabilities` | 任意 | 协议版本、索引是否可用、默认预算 |
| `POST context/search` | `memory:read` | 自动召回：`query`、`previousMessage?`、`sessionId?`、`sceneIds?`、`exclude?`（`entryId@semanticRevision`）、`budgetTokens?`（默认 2500）、`deadlineMs?`（默认 1500）。返回 `items`、`knowledge`（仅入口，需 `notes:read`）、`scenes`、`sceneChoices`、`degraded`、`rendered` |
| `POST interactions/append` | `memory:write` | 上传过滤后的消息：`sessionId`、`messages[]{hostId, seq, role: user\|assistant\|observed\|external, text, at, timeZone}`。按稳定 `hostId` 幂等；同一 ID 内容不同返回 409 |
| `POST mutations/candidates` | `memory:write` | 为会话的下一批未处理消息返回 `candidateSetId` 与服务端构建的 `prompt`（直接交给辅助模型） |
| `POST mutations/commit` | `memory:write` | `{candidateSetId, reply}`：提交模型原始回复。同一候选集幂等；`409 STALE_CANDIDATES` 时重新获取候选；`422 CURATOR_OUTPUT_INVALID` 表示回复不可解析 |
| `GET mutations/:id` | `memory:read` | 提交回执 |
| `GET scenes/:id` | `memory:read` | 场景、Checkpoint 与成员 |

错误码：401 未授权/已撤销，403 权限不足，404 不存在（跨授权域与已遗忘不可区分），409 版本或幂等冲突，422 输入无效，503 临时故障。

召回规则：每个真实用户轮次最多一次 embedding，同时查询记忆与知识两个索引；所有向量命中都回 D1 校验状态与授权，撤回或遗忘的内容不会返回。`must_not` 约束总会注入；会话当前场景的 Checkpoint 与其引用的约束会注入；没有已知场景的短句（如“继续”）只返回候选目标，提示先向用户确认。相似度门槛只用于减少噪声，不作为“有无答案”的依据。

归纳协议：模型只能通过候选短句柄（`c1`）与消息编号引用对象；真实 ID、版本、授权与时间换算由服务端决定。无法安全执行的操作逐条转为“暂缓判断”，不会导致整批失败；暂缓项在后续批次随新证据重新评估，三次或 14 天后自动放弃（证据保留）。已处理且未被任何记忆引用的对话文本 30 天后由定时任务清理；未处理的不会被清理。

## Hermes 记忆 Provider

位于 `integrations/hermes/recalloom/`，只依赖 Python 标准库。

1. 在自己的电脑上授权（会打开浏览器并预选“记忆 Provider”权限，凭据写入权限为 0600 的文件，不会打印）：
   ```bash
   node scripts/recalloom-provider-authorize.mjs https://your-recalloom.example
   ```
2. 将生成文件中的 `RECALLOOM_BASE_URL`、`RECALLOOM_CLIENT_ID`、`RECALLOOM_REFRESH_TOKEN` 写入目标 Hermes profile 的 `.env`，然后删除该文件。可选：`RECALLOOM_TIME_ZONE`（默认 UTC）、`RECALLOOM_PREFETCH_TIMEOUT`（默认 3 秒，接受 0.5–8 秒的小数；非法值回退默认）、`RECALLOOM_RECALL_INDICATOR`（默认 false，仅控制聊天通知）、`RECALLOOM_CURATOR_PROVIDER`/`RECALLOOM_CURATOR_MODEL`（默认 `gemini` / `gemini-3.8-flash`，推理强度 low）。
3. 将 `integrations/hermes/recalloom` 复制到 `$HERMES_HOME/plugins/recalloom`，在该 profile 的配置中设置 `memory.provider: recalloom`，重启 Hermes。

**Provider 设置**：Hermes 的 Memory Provider 配置面板支持 Recall indicator（布尔开关，默认关闭）和 Prefetch timeout（0.5–8 秒，默认 3 秒），以及已有连接、时区和 Curator 设置。非敏感配置保存到当前 profile 的 `$HERMES_HOME/recalloom.json`；对应 JSON 字段优先，环境变量仅作为未配置字段的兼容默认值（显式 false 不被覆盖）。OAuth refresh token 继续由 Hermes profile 密钥机制管理，不经面板写入 JSON。修改后需重新初始化 Provider；运行中 gateway 可能需要重启。关闭通知不会关闭记忆召回、去重或归纳。

行为：每轮对话先写入 profile 内的本地 SQLite（`$HERMES_HOME/recalloom/outbox.sqlite3`），再由插件自己的后台线程上传与归纳，不占用 Hermes 的共享后台队列；满 5 轮、空闲 60 秒、约 8k token、压缩前、会话结束或调用 `recalloom_remember` 时触发一批。模型回复在提交前持久化，网络重试不会重复调用模型。cron、flush、子代理会话与机器人发言不读不写。轮换后的刷新令牌保存在 `$HERMES_HOME/recalloom/token.json`（0600）。

停用：把 `memory.provider` 改回原值即可，本地 outbox 保留，重新启用后继续上传。撤销访问：在 Recalloom 设置页撤销对应 OAuth 授权。

## 备份、遗忘与诊断

- **备份**：记忆页面“状态与备份”下载 `recalloom-memory-snapshot-v1`（或 `GET /api/memory/snapshot`）。它独立于知识库快照，包含个人记忆正文，不包含 OAuth 凭据与向量。导入默认预览，全部成功或全部不写；目标实例中已遗忘的条目与证据不会因旧备份复活，导入后向量自动重建。
- **撤回**：可恢复，立即从所有召回中消失。
- **永久遗忘**：先预览，再同步删除正文、全部版本、断言、仅被它使用的证据，并排队删除向量；被其他记忆引用的证据保留。仅保存 ID 的墓碑阻止重放与导入复活。已发送给模型的上下文和外部备份无法撤回。
- **诊断**：`GET /api/memory/diagnostics` 与记忆页面只显示计数与状态（记忆、约束、待归纳消息、暂缓项、索引任务与失败、授权数），不包含正文。Provider 的本地计数（批次、模型调用与耗时、召回次数/耗时/失败）见插件 `diagnostics()`。

## 测试

| 命令 | 范围 |
| --- | --- |
| `pnpm test` | 记忆领域、授权、召回、归纳、场景、快照单元测试（真实 SQLite） |
| `python integrations/hermes/tests/test_provider.py` | Provider 单元测试（假服务端） |
| `node scripts/run-editor-e2e.mjs memory-web-api-e2e.mjs memory-provider-e2e.mjs memory-ui-e2e.mjs oauth-flow-e2e.mjs oauth-consent-ui-e2e.mjs` | 隔离 Worker/D1：网页 API、真实 OAuth 下的 Provider、浏览器界面、授权 |
| `npx tsx scripts/memory-vector-cloud-test.ts` | 真实 Workers AI 与 Vectorize（仅允许 `*-dev` 隔离索引，测试后清理） |
| `npx tsx scripts/memory-curator-eval.ts prepare/score` + `scripts/memory-curator-call.py` | 用真实模型评测归纳协议（模型调用在 Hermes 内完成，密钥不离开 Hermes） |

### Index publication and recall deadlines

Memory migration 0036 adds durable per-generation embedding, upload and verification checkpoints. Existing Memory manifests are retained for retirement while a new verified generation is queued; Knowledge indexes are unchanged. An accepted Vectorize mutation is not publication. Reads confirm the new generation before publication and confirm absence before removing garbage responsibility. In-flight orphan uploads have a one-hour grace period. Recall validates vector IDs against the live manifest; published ANN hits are merged with a bounded literal candidate pool of up to 100 recent unpublished entries (at most 20 matches). Explicit named matches or multiple literal matches can be included without inventing an ANN score; the normal context budget still applies. If there is no valid ANN hit, the existing bounded literal fallback reads current text. Final hydration and scope/grant revalidation share a D1 read batch, and OAuth scope and grant lookup use a single query. Known future or expired validity intervals are excluded from ordinary current recall; mandatory global rules and applicable scene references bypass ordinary ANN ranking and soft context budgets. Any resulting budget overflow is reported. The server uses one overall recall deadline and returns a deadline-exceeded degradation without late content. The Hermes provider defaults to a 3 s wall-clock prefetch budget, configurable per profile via prefetch_timeout in recalloom.json or the RECALLOOM_PREFETCH_TIMEOUT environment fallback (seconds, 0.5–8; invalid values fall back to 3). It reserves 0.3 s for transport, with the server deadline bounded to 200–5000 ms (default 2700 ms); the Hermes host may impose its own outer timeout. The provider limits outstanding requests and discards late replies. DNS and already-running network operations may finish later; they cannot inject their results into a later turn.

### 形成依据与原始证据

新归纳的记忆可以记录简短形成原因（沿用首次语义版本 reason 字段），旧记忆没有记录时不会推测补写。记忆详情按版本展示证据，所有者可按需展开过滤后的原始消息及时间等信息。原文接口仅限已登录所有者，必须匹配记忆、语义版本与来源的关联；不加入普通召回、MCP/Provider 历史或列表响应。永久遗忘后关联证据不可通过该入口读取；其他记忆仍引用的共享来源按既有策略保留。无需新迁移。

模型侧固定提示（自动召回、场景检查点、Curator 及 Hermes Provider）统一使用英文；用户原始消息、记忆正文、标题和项目名称保持原语言。管理界面继续使用中文，不改变协议字段、召回筛选或权限。


### MCP formal memory operations

The regular MCP interface exposes memory_list, memory_read, memory_history, memory_search, memory_scene_list and memory_scene_read under memory:read. memory_create, memory_update, memory_reinforce and memory_invalidate additionally require memory:write. Direct writes require a stable requestId and evidenceText (an actual explicit user statement, attested by the authorized client, not an independently verified transcript); existing entry mutations require expectedStateRevision. A repeated identical request returns the original receipt. Corrections, supersession and retirement preserve audit history. The server derives grant, actor and source ID, and uses the existing mutation and index pipeline. Memory search returns memory only; use the separate knowledge search for documents. Existing grants are not expanded automatically.

Owner-only Web boundaries remain: raw evidence bodies, withdrawal and restoration, permanent forgetting, scene lifecycle changes, memory diagnostics and snapshots. The current MCP direct write path registers evidence before the mutation; if a mutation fails, uncited evidence can remain. Do not submit unnecessary private text.
