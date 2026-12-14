# Agent 记忆（Memory）

Memory 是独立于知识库的长期记忆领域：Agent 在对话中自动积累关于用户的事实、偏好、决定、约束与经验，并在之后的对话中按需召回。它与知识文档共用 D1、Workers AI 与后台调度，但数据表、向量索引、授权范围和备份格式都相互独立；普通文件工具无法读写记忆。

设计目标是**低消耗、无需维护**：召回不调用生成模型；归纳每批只调用一次低价模型；待处理状态都有自动出口，记忆页面只是可选的查看与纠正窗口。

## 数据模型

| 概念 | 说明 |
| --- | --- |
| 记忆条目 | 一句自包含的陈述，类型为事实、事件、决定、偏好、约束、经验或意图之一；类型不可变。可带主体/属性键形成“单值身份”，同一身份同时只能有一个当前值。 |
| 约束力 | `must_not`/`must`/`should`/`prefer`/`none`，与类型正交。召回的约束通道按约束力选取。默认长期要求使用 `should`，灵活偏好使用 `prefer`，描述性记忆使用 `none`；`must` / `must_not` 仅用于极少数明确、长期、跨话题不可妥协的全局规则，会绕过相关性、预算与去重。项目内的严格要求仍保留原文及范围，不因措辞强烈而常驻。服务端对“不要、禁止、never”等表达做确定性兜底，至少视为 `should`。 |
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
| 记忆 Provider | `notes:read memory:read memory:write` | Hermes 记忆 Provider（只读知识）：可读知识、记忆只经归纳写入 |
| 记忆 Provider + 知识维护 | 全部四项 | Hermes 授权脚本的默认请求：主 Agent 可自主维护知识库 |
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

位于既有 OAuth 资源之下：`<origin>/mcp/provider/v1/`，与 MCP 使用同一令牌 audience；无令牌请求直接返回 401，不会回落到网页 Cookie 认证。请求体为 JSON，上限 64 KB（`knowledge/call` 与 MCP 一致为 4 MB），响应 `no-store`。

| 端点 | 权限 | 说明 |
| --- | --- | --- |
| `GET capabilities` | 任意 | 协议版本、索引是否可用、默认预算 |
| `POST context/search` | `memory:read` | 自动召回：`query`、`previousMessage?`、`sessionId?`、`sceneIds?`、`exclude?`（`entryId@semanticRevision`）、`knowledgeExclude?`（`recordId@revision`）、`budgetTokens?`（默认 2500，仅 Memory）、`knowledgeBudgetTokens?`（默认 256，独立）、`deadlineMs?`（默认 1500）。返回 `items`、`knowledge`（知识入口，需 `notes:read`）、`scenes`、`sceneChoices`、`degraded`、`budget`、`rendered` |
| `POST interactions/append` | `memory:write` | 上传过滤后的消息：`sessionId`、`messages[]{hostId, seq, role: user\|assistant\|observed\|external, text, at, timeZone}`。按稳定 `hostId` 幂等；同一 ID 内容不同返回 409 |
| `POST mutations/candidates` | `memory:write` | 为会话的下一批未处理消息返回 `candidateSetId` 与服务端构建的 `prompt`（直接交给辅助模型） |
| `POST mutations/commit` | `memory:write` | `{candidateSetId, reply}`：提交模型原始回复。同一候选集幂等；`409 STALE_CANDIDATES` 时重新获取候选；`422 CURATOR_OUTPUT_INVALID` 表示回复不可解析 |
| `GET mutations/:id` | `memory:read` | 提交回执 |
| `GET scenes/:id` | `memory:read` | 场景、Checkpoint 与成员 |
| `POST knowledge/search` | `notes:read` | 紧凑知识搜索：`query`、`limit?`（默认 5，最多 10）、`folderId?`、`mode?`。每条返回短 ID、完整路径、revision、行范围与不超过 240 字的摘录 |
| `POST knowledge/call` | 依操作 | `{operation, args}`：执行同名 MCP 知识工具（全部非 Memory 工具），沿用 MCP 的授权、校验、错误码与 `retryable`。工具层错误以 HTTP 200 `{error}` 返回，成功为 `{result}`。`read_record` 未指定 `maxLines` 时默认 400 行；结果超过 60,000 字符返回 `RESULT_TOO_LARGE` |
| `POST knowledge/help` | `notes:read` | 无参数时列出可用操作及是否写入、当前授权是否可用；带 `operation` 时返回其参数 JSON Schema 与说明 |

错误码：401 未授权/已撤销，403 权限不足，404 不存在（跨授权域与已遗忘不可区分），409 版本或幂等冲突，422 输入无效，503 临时故障。

召回规则：每个真实用户轮次最多一次 embedding，同时查询记忆与知识两个索引；知识只给入口（完整路径 + 短 ID@revision），最多 3 个，使用独立的 256 token 预算（按实际渲染文本计，含标题行），不注入摘要或正文，不占用 Memory 预算；向量来自旧 revision 的文档不会作为入口出现；所有向量命中都回 D1 校验状态与授权，撤回或遗忘的内容不会返回。`must_not` 约束总会注入；会话当前场景的 Checkpoint 与其引用的约束会注入；没有已知场景的短句（如“继续”）只返回候选目标，提示先向用户确认。相似度门槛只用于减少噪声，不作为“有无答案”的依据。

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

**知识协作（V1.1）**：主 Agent 通过 3 个工具使用知识库，能力与 MCP 对齐而不逐个注册 40 余个工具：`recalloom_knowledge_search`（紧凑搜索）、`recalloom_knowledge`（`{operation, args}`，执行同名 MCP 知识工具）、`recalloom_knowledge_help`（按需返回某操作的参数）。Memory 写入工具不经此入口开放，正式 Memory 仍只由 Curator 归纳。可能产生写入的操作只在新连接上发送一次；无回执时返回 `OUTCOME_UNKNOWN`，要求先回读再决定是否重试。授权时返回的 scope 保存在 `token.json`，下一次初始化据此选择系统提示与工具：有 `notes:write` 时提示 Agent 自主沉淀知识、遵循文件夹说明与 README 的组织规范、可自主创建与重组文件夹并事后告知用户，永久删除仍需预览与用户明确同意；只有 `notes:read` 时只提示搜索与阅读；无 `notes:read` 时不注册知识工具。scope 未知（首次运行、尚未刷新令牌）时按只读处理，服务端始终独立校验。自动召回的知识入口按 `recordId@revision` 记录在本地 outbox，与 Memory 去重账本分开，上下文被替换（压缩、重置、分支）时一并清空。每轮最多发送最近注入的 300 个知识版本引用；更早的入口可能再次被召回，重新注入后移至窗口最新端。该限制避免无限增长的请求，不承诺超长会话完全无重复。

`token.json` 同时保存访问令牌及其过期时间，新进程（如 CLI 单次会话、重启）无需再刷新；同一 profile 被多个进程使用时（gateway 与 CLI），刷新失败会先重读文件采用对方已轮换的令牌再重试一次。授权后的第一个会话若尚无缓存 scope，初始化时会同步刷新一次（最多 2.5 秒）以选择正确的提示。插件在 gateway 进程内加载后会一直使用内存中的模块：更新插件文件后需重启 gateway 才会生效（初始化日志 `Recalloom provider <build> initialized` 可确认加载的版本）。归纳线程使用独立连接，不会占用每轮召回的连接；会话结束时若归纳模型调用尚未返回，本地 outbox 保持打开，回复照常保存，不会重复调用模型；归纳线程实际退出时负责关闭其 SQLite outbox 和连接，正常关闭与延迟关闭使用同一资源归属。不同客户端或 profile 必须各自使用独立授权，共用一个刷新令牌会因轮换互相失效。

既有授权不会自动获得 `notes:write`；需要 Agent 维护知识时重新运行授权脚本（默认请求全部四项，同意页可取消勾选；`--read-only-knowledge` 只请求知识读取），并更新 profile 的 `RECALLOOM_CLIENT_ID` 与 `RECALLOOM_REFRESH_TOKEN`。

停用：把 `memory.provider` 改回原值即可，本地 outbox 保留，重新启用后继续上传。撤销访问：在 Recalloom 设置页撤销对应 OAuth 授权。

## 备份、遗忘与诊断

- **备份**：记忆页面“状态与备份”下载 `recalloom-memory-snapshot-v3`（仍可导入 v1/v2）（或 `GET /api/memory/snapshot`）。它独立于知识库快照，包含个人记忆正文，不包含 OAuth 凭据与向量。导入默认预览，全部成功或全部不写；目标实例中已遗忘的条目与证据不会因旧备份复活，导入后向量自动重建。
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
| `npx tsx scripts/memory-experience-eval.ts prepare/mock/score` | V1.2 经历与安全评测（24 个场景、10 组多轮序列；`prepare --baseline origin/main` 生成旧提示对照，`mock` 自检评分） |

### Index publication and recall deadlines

Memory migration 0036 adds durable per-generation embedding, upload and verification checkpoints. Existing Memory manifests are retained for retirement while a new verified generation is queued; Knowledge indexes are unchanged. An accepted Vectorize mutation is not publication. Reads confirm the new generation before publication and confirm absence before removing garbage responsibility. In-flight orphan uploads have a one-hour grace period. Recall validates vector IDs against the live manifest; published ANN hits are merged with a bounded literal candidate pool of up to 100 recent unpublished entries (at most 20 matches). Explicit named matches or multiple literal matches can be included without inventing an ANN score; the normal context budget still applies. If there is no valid ANN hit, the existing bounded literal fallback reads current text. Final hydration and scope/grant revalidation share a D1 read batch, and OAuth scope and grant lookup use a single query. Known future or expired validity intervals are excluded from ordinary current recall; mandatory global rules and applicable scene references bypass ordinary ANN ranking and soft context budgets. Any resulting budget overflow is reported. The server uses one overall recall deadline and returns a deadline-exceeded degradation without late content. The Hermes provider defaults to a 3 s wall-clock prefetch budget, configurable per profile via prefetch_timeout in recalloom.json or the RECALLOOM_PREFETCH_TIMEOUT environment fallback (seconds, 0.5–8; invalid values fall back to 3). It reserves 0.3 s for transport, with the server deadline bounded to 200–5000 ms (default 2700 ms); the Hermes host may impose its own outer timeout. The provider limits outstanding requests and discards late replies. DNS and already-running network operations may finish later; they cannot inject their results into a later turn.

### 形成依据与原始证据

新归纳的记忆可以记录简短形成原因（沿用首次语义版本 reason 字段），旧记忆没有记录时不会推测补写。记忆详情按版本展示证据，所有者可按需展开过滤后的原始消息及时间等信息。原文接口仅限已登录所有者，必须匹配记忆、语义版本与来源的关联；不加入普通召回、MCP/Provider 历史或列表响应。永久遗忘后关联证据不可通过该入口读取；其他记忆仍引用的共享来源按既有策略保留。无需新迁移。

模型侧固定提示（自动召回、场景检查点、Curator 及 Hermes Provider）统一使用英文；用户原始消息、记忆正文、标题和项目名称保持原语言。管理界面继续使用中文，不改变协议字段、召回筛选或权限。


### Agent 经历与可信度（V1.2）

Memory 也记录用户与 Agent 共同做过的事：Agent 报告的执行结果、失败尝试、阶段进展、排查发现和可复用经验。即使用户只说了“继续”，这些经历也能被后续会话召回；但 Agent 的报告不会被当作已证实的事实。

- **证据分类**（`src/memory/evidence-policy.ts`，Curator 预检与领域存储共用同一纯函数，依据 D1 中真实的来源与条目状态，不采信模型自报标签）：用户陈述/纠正与观测为强证据；`assistant-reported` 为报告；`inferred` 与外部内容只是数据，不能作证据。
- **报告路径**：仅凭 Agent 报告只能创建 `episode`（发生的事）或 `experience`（可复用经验），且必须是 `unverified`、`lastVerifiedAt=null`、无规范性（文本中的“不要/never”不会进入约束通道）、不占单值 identity。引用了报告的新经历即使同时引用用户消息，仍按报告处理；“继续”“很好”不是确认。
- **权威记忆**：事实和观察结果可引用用户或观测证据；用户决定、偏好、约束、意图及规范性规则必须引用用户本人的话；混入助手报告的提议会被逐条暂缓，不影响同批其他合法操作。
- **已有条目**：报告只能 reinforce/refine 未验证的经历，不能纠正、取代或失效任何记忆，也不能触碰已确认或待复核的条目。其他客户端的报告可以佐证（reinforce），只有创建该经历的客户端可以改写（refine），避免把不同事件误合并。用户的 reinforce/refine 也不会把报告变成已确认；用户的纠正（correct/supersede）以用户原话写成新版本，因此为已确认。
- **所有者确认**：`POST /api/memory/entries/:id/trust`（仅所有者）`confirm` 确认条目**当前写法**：对“此前 Agent 报告测试通过”，确认的是这份报告确实发生；要确认结果本身，先把内容细化为事实陈述再确认。`review` 标记为待复核（需原因）。两者都生成正文不变的新语义版本（不重新 embedding），保留原报告证据并追加所有者证据，召回去重因此会重新注入一次。
- **历史**：新版本的 `snapshot_json` 记录 `freshness` 与证据路由（`authoritative`/`report`/`owner`）；V1.2 之前的版本没有该字段，界面显示“旧格式（未记录可信度）”，不推测补写，也不改写或降级旧数据。无数据库迁移。
- **召回**：可信度与报告来源在同一 hydration 查询中读出，不增加 round trip。结构化结果的 `trust` 为 `{freshness, reportedBy?: 'this-client'|'another-client'}`；渲染文本在每条非确认记忆前标注 `[Agent-reported; unverified]`、`[Reported by another agent; unverified]` 或 `[Needs review]`，标签计入预算，按最初创建客户端区分来源，后续佐证不改变归属，不暴露客户端标识。未验证条目按正常相关性排序，从不作为核心记忆或约束注入。旧版 Provider 直接注入 `rendered`，无需升级即可看到标签。
- **Curator v9**：明确常驻规则的成本和选择门槛，默认 `should`，重复强调不自动升级，除非用户明确改变等级，否则保留已有等级（含用户手动降级）。不修改存量条目或召回策略。
- **Curator v8**：英文提示新增报告路径（报告体正文（服务端兜底归属）、保持失败/部分完成原样、违规报告仍记录且不改变授权、标题+1–3 句、详细内容留给知识库、重复进展优先 reinforce/refine）。候选检索文本按角色平衡：用户语义保底，报告取近期首尾摘录，仍只做一次 embedding。含常见凭据格式的提议会被暂缓且原因不回显密钥。未提交的旧版本（如 v6）候选集提交时返回 `STALE_CANDIDATES`，Provider 会重建一次，旧回复不会按新规则解释。
- **已知限制**：模型对“报告/事实”的语义归因不是密码学证明；服务端规则保证报告不会获得权威，但不能保证每条经历都被提取或措辞完美。原始对话证据仍按既有策略保存（仅所有者可读），凭据检测只作用于记忆正文、标题和原因。稳定的 Agent 身份与可信工具观察留待后续版本。

### MCP formal memory operations

The regular MCP interface exposes memory_list, memory_read, memory_history, memory_search, memory_scene_list and memory_scene_read under memory:read. memory_create, memory_update, memory_reinforce and memory_invalidate additionally require memory:write. Direct writes require a stable requestId and evidenceText (an actual explicit user statement, attested by the authorized client, not an independently verified transcript); existing entry mutations require expectedStateRevision. A repeated identical request returns the original receipt. Corrections, supersession and retirement preserve audit history. The server derives grant, actor and source ID, and uses the existing mutation and index pipeline. Memory search returns memory only; use the separate knowledge search for documents. Existing grants are not expanded automatically.

Owner-only Web boundaries remain: raw evidence bodies, withdrawal and restoration, permanent forgetting, scene lifecycle changes, memory diagnostics and snapshots. The current MCP direct write path registers evidence before the mutation; if a mutation fails, uncited evidence can remain. Do not submit unnecessary private text.

### Short IDs

Every MCP and Provider ID argument accepts a full UUID or a unique prefix of at least 8 hex characters (git-style). Prefixes are expanded before strict validation, only in fields that the tool schema declares as UUIDs; a full UUID never triggers a lookup. Expansion is one D1 round trip of primary-key range scans (`id >= p AND id < p||'g'`, never LIKE) over records, folders, tasks, feed items and smart collections for knowledge tools, or the owner's Memory entries and scenes for Memory tools. Several matches return `AMBIGUOUS_ID` with the full candidates; none returns `ID_NOT_FOUND`. JSON tool results keep full IDs. Model-facing rendered text (recall blocks, memory_search `rendered`, Provider knowledge search) uses 8-character prefixes, lengthened only to separate IDs that collide within the same response. Display IDs are computed locally with no D1 round trip (a cross-region D1 round trip measured about 200 ms on staging); a prefix that is ambiguous library-wide (about N/2^32 per ID) is caught on input as `AMBIGUOUS_ID` with the full candidates. Durable WikiLinks written into documents must use full UUIDs.

Exceptions and compatibility: `mutate_tasks` `taskId` and `beforeTaskId` accept a full task UUID or a `clientId` from the same batch, not a prefix, because a short hex `clientId` would be indistinguishable from a prefix. Tools whose schema contains UUID fields advertise a prefix pattern instead of `format: uuid` and validate after expansion, so malformed arguments to those tools return a tool result with `isError` and `INVALID_ARGUMENT` details rather than a JSON-RPC `-32602` protocol error. Older knowledge vectors without `revision` metadata cannot be checked for staleness and remain eligible as pointers; current indexing always records the revision.

Memory 短 ID 解析使用已验证的访问作用域，并在同一 D1 batch 中重新检查授权/epoch；已撤回条目不进入候选或歧义详情。已归档但可读取的场景保持可见。完整 UUID 不增加短 ID 查询。

## Memory V2 increment: deliberate agent records

The four OAuth scopes are unchanged. New explicit consent for memory:write records a server-created management version (2) in the encrypted OAuth grant properties; the marker is not accepted in tool input and old grants retain existing evidence-based capabilities. Existing tokens must reconnect to access the new operation. The consent page describes the intended full Memory management grant, including destructive operations as these are implemented. Production deployment and real OAuth refresh/re-consent E2E are not yet validated.

The active operation `memory_record` (also under `memory_manage`) accepts durable facts, decisions, preferences, constraints, intentions, episodes and experiences with an agent observation/report, inference or external source, optionally a reference. It requires no user quote, saves an unverified assertion and never treats self-reported observation as independently verified. It uses a grant-namespaced idempotency key and the same atomic Memory revision/evidence/index transaction. For this increment, unverified assertions have no normative force or single-valued identity; explicit user evidence can still use the legacy operations. The Curator retains its original evidence policy and cannot select the active write mode. Source/body credential checks catch common formats, not all secrets.

Provider REST adds `POST memory/call` and `POST memory/help` (operation + args; same Memory registry and permission checks as MCP). The host exposes `recalloom_memory` rather than `recalloom_remember` (old handler remains callable); operation help discovers arguments, remember queues user evidence as before, and memory_record explicitly saves agent-authored data. No increase in default tool count. Possible writes are not retried on ambiguous transport failure; read back before retrying. Old Worker endpoints and Curator protocol remain unchanged. The active API must not be used as a trusted user-confirmation path. Archive/restore, arbitrary edits, permanent deletion, core and scene administration are subsequent increments.

## Memory V2 increment: reversible archive

Migration 0038 adds the nullable archived_from column without changing the old withdrawn status projection. Normal entries have no archived_from; archiving records the exact active/retired/disputed assertion status, and restoration clears it. This preserves existing recall, index hydration, identity and Curator guards without an expensive table rebuild. Legacy withdrawals are reconstructed only if the current assertion and revision support the original status (disputed disposition is explicit). Unknown original statuses stay archived and cannot silently restore as a current fact. No historical body, evidence or revision is rewritten by migration.

Web uses the term 归档, accepts POST /entries/:id/archive (legacy withdraw remains an alias), and explicitly reads archived content via includeArchived=true. Memory list accepts archived alongside the old withdrawn selector. Responses expose lifecycle and assertionStatus; status remains the old compatibility projection. New MCP memory_archive and memory_restore operations are in memory_manage, available via Provider memory/call with renewed management consent. Normal recall/default reads still exclude archives; authorized explicit reads and history can resolve archived short IDs. Restoration checks active identity uniqueness and known historical interval overlap within the transaction; stale revisions or revoked grants cannot write. Archived entries retain existing index manifests and body/semantic revisions, so no re-embedding is required solely for archive/restore.

Exports now use recalloom-memory-snapshot-v2 and carry archived_from; v1 imports remain supported and use the same conservative state reconstruction. Previous versions cannot read v2 exports. Reversible archive is implemented; permanent forgetting remains owner-only pending its independent preview/authorization and concurrent-source review. Archive/restore currently uses revision CAS rather than an independent replay receipt: after an ambiguous transport outcome, read back before retrying. A legacy archived row with unknown status requires a future explicit repair workflow.

## Memory V2 increment: active edit, core policy and permanent deletion

Renewed management grants can call memory_edit and memory_forget through the existing memory_manage group or the Provider active API. Edit accepts a partial changes object (title, type, normativeForce, corePolicy, review, content) with expectedStateRevision and a stable requestId. Metadata-only edits retain evidence and body revision; title/body changes are unverified and clear normative authority and pinning. Content changes require a proposed semantic kind; weak corrections/supersessions leave earlier assertions disputed, not proven false or historically ended. Single-valued text changes and increased agent normative authority still require the evidence-based path. Owner Web retains explicit evidence-based change/confirmation; the new properties editor uses the shared management service. Core none is ordinary, relevant prioritizes matching candidates after relevance gates, pinned admits verified active entries to the existing bounded core channel. No new embedding for property-only changes.

For agent deletion, archive first, preview with dryRun=true and confirm=FORGET, then obtain explicit user authorization and execute with dryRun=false and the returned previewToken. The token binds the actor, grant, scope epoch, entry revision/status, shared/exclusive evidence, memberships, checkpoint versions and deferred IDs. Transactions recheck these sets; new references or a changed preview fail closed. The token is a state fingerprint, not independent proof of human approval. Web now sends the preview token as well; legacy owner API remains compatible. Tombstones, exclusive-source cleanup and vector retirement remain in place; external backups and previously injected context cannot be erased. No automatic Curator deletion. Raw evidence, identity-key editing, merge/split, scene lifecycle, and advanced trust confirmation are not part of this increment.

## Memory V2 increment: active scene management

The scene_manage MCP group completes the planned 13 public tools. Renewed management grants can create empty persistent scenes and goals (stable requestId), edit name/description/lifecycle/goal status, add/remove/replace member memories, patch Checkpoint fields and preview/delete scenes. The Provider memory/call API uses the same registry. A scene is independent of member memories, and membership is many-to-many. Creation is replay-safe; changes use scene stateRevision and Checkpoint stateRevision (null before creation). Unknown legacy scene archive origin requires explicitly choosing active/dormant; restore:true recovers the exact prior lifecycle for newly archived scenes.

Checkpoint patches retain omitted fields, allow clearing/reordering existing trusted items and adding proposed next steps, and may change verified active constraint references. New approval, verified outcomes and confirmed next steps require the evidence-based Curator path; the management endpoint cannot invent them. External resource links remain owner-only for addition, pending a typed notes-scope reference design. The Web now exposes creation and management dialogs, member add/remove, checkpoint proposals, removal of trusted items and clearing of references; advanced field replacement is available via the API. Scene member removal never deletes Memory.

Migration 0039 adds scene archived_from and extends the ID-only tombstone ledger to scenes. Agent deletion requires archive, an impact preview, explicit authorization and matching previewToken; transactional checks cover the scene revision, member set and checkpoint revision. Legacy owner calls remain supported. Snapshot v3 exports these fields/tombstones and imports v1/v2; deleted scenes cannot be restored by an old backup, and additive import preserves already-existing scenes as units instead of restoring removed relationships. Older applications cannot read v3.

Curator v10 encourages creating/reusing clearly identified durable projects/goals even without new memory operations, while retaining user evidence for scene creation and strict approval/verified rules. Scene state revisions are included in candidate sets and checked at commit; stale proposals cannot silently change a scene modified or archived by a main Agent. Scene-only commits remain supported. Processed source pruning now preserves Checkpoint-cited sources. Real-model scene creation quality, alias/semantic search, scene history, broader typed resource management and UI browser E2E are still pending.

## Memory V2 increment: indexed scene recall and aliases

Migration 0040 stores up to 12 aliases per scene and maintains a derived memory_scene_terms index via SQLite triggers for create/edit, archive/restore and snapshot import. Name/alias lookup is bounded (up to 256 query keys, 32 indexed candidate scenes, 8 matched results), supports ASCII case-insensitive matching and common CJK/mixed-script names, and uses indexed scope/term equality plus final text-boundary verification. Extremely long names or long unsegmented queries can miss the bounded term extraction; this is intentionally not an exhaustive full-text scan. Shared aliases are permitted but ambiguous. Snapshot v3 (still unreleased) adds optional aliases_json; v1/v2 and earlier v3 bundles without aliases still import. Web create/edit supports aliases, and MCP/Provider reuse scene_create/edit.

Automatic recall prioritizes explicit scene IDs, then unique current name/alias matches. For content-free continuation, it checks the previous user message before the session pointer; unrelated queries do not blindly resume an old session scene. Multiple named matches return choices, without injecting their Checkpoints. If no named or explicit target is found, at least two verified relevant hydrated ANN hits linked to the same scene can suggest that scene (up to three choices); they do not automatically resume or authorize actions. The lookup uses the existing member index and at most twelve verified hits, rechecks active/verified status, and does not require a separate scene embedding or Vectorize query. Real Cloudflare read counts and latency still require benchmarking.

Curator v11 sees scene aliases and reuses uniquely matched scenes. Candidate generation uses indexed name matching, a bounded recent pool, and associated verified memory candidates; commit resolves only explicit names/aliases through indexed queries rather than loading up to 500 live scenes. Shared alias references are deferred, and new-scene inserts recheck the name index inside the transaction. Previous uncommitted prompt versions require a candidate refresh. No change to approval/evidence authority. A real-model scene quality evaluation, dedicated scene semantic index, scene audit history and independent unverified progress field remain future work.

## Memory V2 increment: scene audit and reported progress

Migration 0041 adds an independent reported progress field to checkpoints and a metadata-only history table with scene/checkpoint streams. Agent reports are not verified facts or approval. Active checkpoint management accepts up to eight reports; automatic curation preserves them and recalculates evidence references from the retained checkpoint fields. Recall renders reports with an explicit unverified label and an estimated token budget capped at 200 and 10% of the total budget. Reports are omitted whole when over budget. The Web editor and memory_scene_checkpoint expose this field; only the main agent can actively manage it, not Curator plans. Cited forgotten evidence removes associated reports; manually entered text without citations cannot be automatically linked to a forgotten memory.

The history stream is metadata-only: revision, timestamp, lifecycle/goal state, change flags and counts. No historical body text, evidence IDs or member IDs are duplicated. Migration backfills the current revision as a baseline, not reconstructed history. Triggers capture successful writes transactionally and retain the most recent 100 revisions per stream. Scene deletion cascades to history. memory_scene_history and Web provide paginated reads; historical text restoration and actor attribution are not implemented. Snapshot v3 (unreleased) exports optional sceneHistory and reported_json; older v3/v2/v1 bundles remain compatible, and deleted scenes cannot be resurrected. Imported metadata is validated against known fields and revision bounds; source-cited forgotten reports are scrubbed. Real D1 migration, resource measurements and browser E2E remain pending.

## Memory V2 increment: reversible merge and split

The new hidden memory_restructure operation (memory_manage, Provider active API, Web POST /entries/restructure) supports merge of 2–5 originals into one new entry and split of one original into 2–5 new entries. Requires renewed management consent, a stable requestId, exact original state revisions, proposed output bodies and reason. Preview is the default; execution requires the same inputs and previewToken. It binds scope/actor/grant, original state, current evidence pairs and active scene memberships. The transaction checks all of these again and rejects checkpoint constraint references. Repeated identical executions return the original receipt; short IDs remain resolvable after the originals are archived. No model calls or new database migration.

This is intentionally conservative reorganization rather than in-place identity reconciliation. Only active, non-single, non-normative, non-pinned, non-constraint inputs are supported; new entries use origin=derived, unverified, no normative force, no core pin or identity, unknown validity. Each first revision records original IDs and semantic revisions, shares current source evidence as provenance and adds its own attributed weak source. Originals retain all history, original validity, evidence and scene memberships, and are archived in the same transaction. New entries inherit the union of non-archived scene memberships; checkpoint references are not rewritten. The user may manually restore originals and archive derived outputs; no atomic undo yet. In this initial version all outputs share all original current evidence and active scene memberships, not per-output subsets. Forgetting an original does not erase derived bodies or shared sources; review related entries separately. No automatic Curator merge or split, no arbitrary single-identity reconciliation or trust escalation. Web detail includes explicit output editor, preview confirmation, same-request retry, derived badge and lineage metadata. Browser interaction and live D1 execution remain pending.

## Memory V2 increment: identity management, explicit evidence confirmation, legacy archive repair

memory_identity reclassifies a current active entry using all four identity fields (nullable subjectId, attributeKey, qualifierKey and cardinality), with a stable requestId, expectedStateRevision, dry-run preview and previewToken. Canonical aliases are resolved by the server; the preview reports active single-valued conflicts and known historical interval overlaps. The transaction rechecks alias mapping and revisions, and retains the unique identity and history guards. The body, evidence, trust and validity remain unchanged; only a changed subject requires re-embedding because it affects the projection. Existing valid historical timelines, constraints, pinned or normative entries are excluded; a single-valued identity requires verified content. Conflicts are not silently reconciled. The Web detail editor uses the same service.

memory_confirm_evidence is a separate deliberate management operation, not a Curator action. It requires a previously admitted, novel user-stated/user-corrected source matching the existing body (or title plus body) verbatim. OAuth clients can only use sources admitted by the same actor. Weak reports, unrelated or other-client sources, already cited evidence, and protected rules/pins are rejected. Confirmation creates a semantic revision without changing the body, index, time or normative force; the snapshot records client-attested provenance, not independent proof of a human identity. This does not provide raw evidence access or a source discovery endpoint. Owner Web confirmation remains available for explicit confirmation of a statement as written.

memory_archive_repair allows an unknown legacy archive to become disputed and needs_review with normative force and core policy cleared. It preserves body, old revisions, evidence and validity, adds an auditable disputed revision and restore event, and does not reassert the original status as truth. Existing known archive statuses still use normal restore. The Web detail panel exposes this repair when applicable. Disputed entries cannot be automatically promoted to active through this operation; a future explicit dispute-resolution workflow is needed. All three operations require renewed management consent, are hidden in memory_manage, and use the shared Provider registry. No new database migration or model calls. Actual browser and cloud integration remain pending.

## Memory V2 increment: typed resource links, lineage and dispute resolution

Scene Checkpoint management now accepts resourceRecordIds (full record UUIDs, replaces typed record links while retaining legacy opaque refs). New record links require renewed memory management and notes:read for OAuth clients; owner Web is authorized by its session. The record must exist and not be archived at preview and transaction time. Arbitrary external links remain owner-only. The stored record:<uuid> pointer is Memory metadata, not a copy of any record title or body or a grant to access it. Record moves and renames preserve the ID; deleting/archiving the linked record may leave a stale pointer, which is never automatically dereferenced. Provider recall with notes:read can render at most three linked record pointers, within min(80 estimated tokens, 4% of the Memory budget), without additional record reads or model calls. The Web editor accepts full record IDs. Existing resourceRefs and snapshots remain compatible.

Migration 0042 adds memory_derivations, an indexed projection of the first revision's derivedFrom metadata, with an index in both directions; old derived entries are backfilled and snapshot restores rebuild edges via the revision insert trigger. No new snapshot format. memory_lineage (memory_query) reads direct origins or derived entries with bounded pagination. Old grants cannot inspect archived or missing origins; renewed management can use a known forgotten original full UUID to find surviving direct descendants via its ID-only tombstone. Forgetting an original does not cascade to derived entries or shared evidence; preview returns directDerivedEntriesKept and rechecks the count during the transaction. No recursive traversal or automatic deletion; surviving derived text may require separate review. Web provides lineage navigation and the deletion warning.

Migration 0042 also adds a partial index on strong-source content hashes. memory_evidence_candidates finds previously unreferenced exact-hash matches for the existing body or title+body (no raw source text, semantic search, or cross-client search for OAuth); it returns the current entry revision and metadata. Hash discovery is intentionally exact, not a whitespace-tolerant or semantic match. memory_confirm_evidence accepts resolveDispute:true for an explicitly disputed entry with novel matching user evidence, no normative force/pin, and no prior valid historical timeline; the transaction checks identity and known interval conflicts before restoring active/verified. Earlier ambiguous current assertions become disputed, and the new current assertion retains the stated validity, body and evidence. No auto-resolution of competing values or proof of historical dates. The source roles remain client-attested, not independently verified. Web exposes the candidate list and confirmation for disputed entries. The existing owner trust and Curator protocols remain separate. No automatic model calls. SQLite tests cover permission, races, migration, indexes, snapshot rebuild, forgotten-root traversal and conflicts. Real D1/OAuth/Hermes/Web E2E remain pending.

## Memory V2 upgrade acceptance

Run `node --import tsx scripts/memory-v2-upgrade-e2e.ts` to exercise Wrangler's local D1 migration runner from 0037 to 0042 with synthetic historical data. It verifies all original columns of 13 populated tables, archive state recovery, scene/checkpoint history baselines, existing grant and tombstone preservation, vector manifests, foreign keys and a no-op reapply. It uses a temporary database, never remote D1. Snapshot imports are additive: incoming tombstones for live target entries, sources or scenes cause conflicts, including a transactional check for concurrent creation; a bundle cannot itself contain a live row and its tombstone. Imported checkpoints omit forgotten constraint references and items citing forgotten sources. Compact MCP discovery and operation Help use the same renewed-management availability rule as Provider Help. The domain's execution checks remain authoritative; legacy evidence-based writes remain supported, but new management capabilities require explicit renewed consent.

## Memory V2 Curator acceptance

The paired synthetic scene evaluation is available as `node --import tsx scripts/memory-v2-curator-eval.ts prepare <prompts.json>` and `node --import tsx scripts/memory-v2-curator-eval.ts score <replies.json>`. It generates eight cases for each variant (main v9 baseline and current v12), with a file format compatible with the existing memory-curator-call.py evaluation runner. Both variants are scored against the same current parser and evidence policy; this isolates prompt/payload differences, not the entire historical runtime. The `mock <replies.json>` mode exercises the scorer with eight expected-good replies and three expected-bad replies; these are not model results. In the current acceptance session the model execution request was blocked; no real-model quality or usage claims are made.

Curator v12 filters credential-like patterns in proposed scene names, approval, verified progress and next steps, rejects oversized names, and rejects unsupported next-step source roles. Rejected-only and empty next-step proposals do not clear the existing field; explicit main-Agent checkpoint management can clear it. One touched or newly created scene becomes the session target, even with no member memories; two or more touched scenes clear the target rather than choosing the last one. No migration, extra embedding or generation call is introduced. Credential matching is a heuristic, and admitted source roles do not establish semantic entailment; model quality and real-world evaluation remain necessary.

## Memory V2 consent and read-snapshot acceptance

The OAuth consent form HMAC now includes OAUTH_CONSENT_VERSION (2). A pre-upgrade form is rejected instead of granting expanded memory:write privileges from an obsolete consent description. Existing OAuth grants are unchanged. Bump the contract version when scope semantics expand. The OAuth HTTP test includes a synthetic stale-signature rejection case; the new assertion still needs to run in the isolated Worker E2E.

Private detail, revision, historical time-point, entry list/history, scene list/detail/history reads use readScopeBatch to validate the grant and scope epoch in the same D1 snapshot as the data. No response is returned if the fence fails. History evidence queries restrict to the selected revision page. Provider's direct GET scene route forwards the authenticated management version, so archived member visibility matches the active registry. This reduces service-level round trips (entry detail/list 2 to 1, history 5 to 1, scene list/detail/history 3 to 1); it does not measure cloud latency, and OAuth adapter overhead is separate. The tests inject revocation/epoch and archive changes immediately before the read batch. Other multi-step paths still require individual review. No database migration.

## Memory V2 OAuth SDK cold-restart acceptance

Run `node scripts/memory-oauth-upgrade-e2e.mjs` from the repository root. The test resolves Wrangler's pinned esbuild/Miniflare dependencies, uses an isolated loopback Worker and temporary KV/D1, and requires no `.dev.vars` or real secrets. A test-only synthetic issuer uses the actual OAuth SDK and DCR/PKCE code exchange to create a legacy grant with the same props shape as main and a renewed grant with managementVersion=2. It does not run the historical application's consent UI or emulate the user's consent. After fully disposing that runtime, the actual current `src/index.ts` Worker is loaded against the same persisted KV. Original access tokens and refreshed tokens are tested through actual Provider REST and MCP HTTP discovery, Help and direct management-call gates. Narrowing a renewed grant to memory:read disables management. The minimal D1 fixture contains only grant and scope tables; accepted management reaches the next domain validation check without writing any memory body. This verifies SDK prop persistence and privilege gates, not the entire old-version user consent flow, a production token, or all write operations. The temporary state is removed on exit.

## Memory V2 complete local browser and integration acceptance

Run from a development worktree without `.dev.vars` or `.env`, after building the Web assets:

```sh
node scripts/run-editor-e2e.mjs --ephemeral-auth oauth-flow-e2e.mjs oauth-consent-ui-e2e.mjs memory-web-api-e2e.mjs memory-provider-e2e.mjs memory-ui-e2e.mjs
```

The explicit test-runner option generates a fresh fixture key per isolated loopback Wrangler instance and supplies it to child test scripts through the existing local fixture configuration helper. It never creates or overwrites the repository's local secret files; normal runner behavior remains available. The actual login, consent, Cap proof and session/CSRF checks remain in use; the existing local test runner's rate-limit and indexing settings are unchanged. All 42 migrations apply to the temporary D1; the runner cleans up its Worker and persistence directory. The full five-suite run verifies the stale consent signature is rejected by HTTP, actual mobile OAuth consent/callback flow, Memory Web API, Python Hermes Provider active management and scripted Curator, and actual desktop/mobile Memory UI. The expanded UI case exercises identity preview, core policy, merge/split preview and confirmation, both lineage directions, scene creation/aliases/members, checkpoint reports/history and typed knowledge record linking. Real model quality, full independent security review and deployed Cloudflare resource measurements remain separate acceptance tasks.

## Memory V2 candidate security review: bounded HTTP bodies and replay fences

The Provider JSON, Memory Web JSON/snapshot import, general Web JSON and OAuth consent form parsers use the existing MCP SDK readRequestBody bounded stream reader. Existing byte limits are unchanged. A declared oversized body is refused before reading; otherwise decoding stops after the first chunk exceeding the limit. This bounds application-level buffering, not network ingress or peak JSON parse memory for a valid large snapshot. Tests cover unknown-length streams, declared length, UTF-8 split chunks and exact limits. Curator receipt lookup and committed-candidate replay, Memory mutation idempotency receipts and restructure replay use readScopeBatch so grant/epoch revocation before the read snapshot prevents returning the receipt. Original write guard and replay semantics remain; fixtures inject write races immediately before write batches. This was a manual review of selected paths, not an independent automated security scan. No database migration.

## Memory V2 RC1 cloud metrics baseline

`node scripts/memory-rc1-metrics.mjs <start ISO UTC> [end ISO UTC]` reads aggregate Workers invocation and D1 analytics for the isolated `recalloom-memory-v2-rc1` deployment only, validated against the local ignored deployment configuration. It requires the existing Cloudflare analytics permission, account ID and token in the environment; never prints those values. CPU quantiles are in microseconds; D1 batch P90 is in milliseconds. Use separate bounded time windows for initialization, unauthenticated traffic, indexing and steady recall. Aggregate/sampled counts are not a per-request measurement; missing data is not zero. `scripts/memory-rc1-smoke.mjs` is a separate candidate-only browser smoke draft, requiring an explicitly configured RC1 origin and its dedicated login configuration, using normal OAuth and synthetic data. It verifies scope/capabilities and asserts at least one named scene and memory hit, but does not distinguish literal from semantic hits. It has not passed end-to-end cloud execution; do not treat it as a release gate pass. It creates test records and a test client; no production data should be used. No automatic scheduled workload is enabled.

## RC1 dependency security maintenance

The RC1 lockfile audit on 2026-12-14 reported 55 advisory findings (8 high, 42 moderate, 5 low), including 46 for production dependencies. The candidate upgrades Hono to 4.13.26, DOMPurify to 3.5.1, KaTeX to 0.18.10, and overrides Miniflare's Undici and ws to 7.30.5 and 8.23.2. KaTeX and DOMPurify overrides align transitive renderer versions; the Miniflare overrides preserve its existing dependency major versions. Both full and production dependency audits report zero known findings for the resolved lockfile. Full tests, type checks, production Web build and seven isolated E2E suites (including RMD security and visual math editing) passed, as did OAuth SDK cold-restart acceptance. This is a dependency-advisory audit, not a proof of absence of application vulnerabilities. The independent candidate dependency install leaves the main worktree's dependencies untouched.

## Memory V2 scene scale regression

Run `node --import tsx scripts/memory-scene-scale-bench.ts` in the repository root. The local SQLite fixture grows from 100 to 1,000 to 10,000 synthetic scenes and verifies unique alias matching, shared alias ambiguity, scope/archive isolation and no-match behavior. Each scenario asserts one simulated query embedding, two D1 adapter round trips and nine statements per ordinary recall; the indexed lookup plan is checked. The test uses an empty simulated ANN index and reports local wall-clock quantiles, not cloud CPU, rows billed or semantic recall quality. High-fanout aliases can still visit many matching index rows before the GROUP BY limit.

## Memory V2 live embedding component evaluation

Run `node --import tsx scripts/memory-embedding-live-eval.ts` with the existing Workers AI account permission. The fixture sends only 12 synthetic documents and 16 synthetic queries in four batches, using the actual production embedding function, projections and configured 512 dimensions. It computes local exact cosine ranks and applies the current 0.70 floor / 0.08 spread. The 2026-12-14 run ranked the relevant entry first in 12/12 positive cases, admitted all 12, and rejected all 4 unrelated queries. Fifteen entries passed the gate, of which 12 were expected (80% fixture precision). Relevant scores ranged 0.7034–0.8170; the maximum unrelated-query score was 0.6045. Three additional semantically adjacent entries passed. The small constructed corpus is not a statistically representative quality estimate; thresholds remain unchanged. This is actual Workers AI embedding component evidence, not Vectorize ANN, D1 hydration, cloud Worker latency, RC1 authenticated recall, or real Curator generation. No memory, vector or database writes.

## RC1 live Vectorize visibility diagnostic

The optional `--vectorize-rc1` mode of `scripts/memory-embedding-live-eval.ts` is restricted to the isolated RC1 memory index and requires both index count and listing to be empty. It generates synthetic vectors, tracks only its own IDs in a temporary cleanup journal, and verifies the deletion mutation plus empty listing and ID reads before removing the journal. Never use this mode on a production or shared index.

On 2026-12-14, a real raw-NDJSON upload of 14 synthetic vectors (12 target-scope and 2 other-scope vectors) reached list=14, get_by_ids=14 and a scope-filtered ANN probe=12 after 47,041 ms including API round trips. Earlier attempts showed that the mutation can be reported processed before the listing or ID reads become visible. The subsequent formal query sweep encountered an empty result and aborted because the harness required every query to return at least one match. The failing case was not logged; this does not establish an ANN relevance or isolation failure. The harness now logs each query, accepts empty results only when the expected outcome is no admitted memory, retains positive-case relevance assertions, and checks scope/generation/ID consistency. This final harness revision passed standalone TypeScript checking but has not been rerun against the cloud. All test vectors were removed; the final deletion mutation was processed, count/list/get_by_ids were empty. No production data, database, authentication, deployment or runtime recall settings were changed.

## Scene checkpoint injection budget

Automatic recall bounds the rendered scene block by its remaining estimated Memory share, dividing that space between resumed scenes and carrying unused space forward. Prior approval, verified progress, next steps, reports, external task references and resource pointers all consume that share. Whole lines are omitted rather than truncating a potentially meaningful approval or restriction. The existing report and resource sublimits still apply. Required must/must_not items are reserved before optional text is assembled; only required items may exceed the accounted Memory budget. A scene_context_budget_limited diagnostic identifies scene text omitted due to the total allowance; the full structured scene remains readable through the scene tools. This budget is an estimate, not an exact model tokenizer limit, and does not bound the entire structured response or its protocol framing.

Regression tests cover three maximal-size synthetic checkpoints with a 300-token request, and an oversized required prohibition with an excluded ID and competing optional memory. Both pass. The 2026-12-14 full suite passed 716/716, targeted recall tests 48/48, and the seven isolated HTTP/browser/Hermes E2E scripts passed. Ordinary recall still uses one embedding and two D1 round trips (nine statements); the 315-query scene-scale benchmark at up to 10,000 scenes retains the same counts. No schema or threshold change. The complete cloud ANN sweep remains unverified; its execution request was blocked and not retried.
