# Agent 记忆（Memory）

Memory 是独立于知识库的长期记忆领域：Agent 在对话中自动积累关于用户的事实、偏好、决定、约束与经验，并在之后的对话中按需召回。它与知识文档共用 D1、Workers AI 与后台调度，但数据表、向量索引、授权范围和备份格式都相互独立；普通文件工具无法读写记忆。

设计目标是**低消耗、无需维护**：召回不调用生成模型；归纳每批只调用一次低价模型；待处理状态都有自动出口，记忆页面只是可选的查看与纠正窗口。

## 数据模型

| 概念 | 说明 |
| --- | --- |
| 记忆条目 | 一句自包含的陈述，类型为事实、事件、决定、偏好、约束、经验或意图之一；证据式版本保留类型；显式属性编辑可按管理规则调整类型。可带主体/属性键形成“单值身份”，同一身份同时只能有一个当前值。 |
| 约束力 | `must_not`/`must`/`should`/`prefer`/`none`，与类型正交。召回的约束通道按约束力选取。默认长期要求使用 `should`，灵活偏好使用 `prefer`，描述性记忆使用 `none`；`must` / `must_not` 仅用于极少数明确、长期、跨话题不可妥协的全局规则，会绕过相关性、预算与去重。项目内的严格要求仍保留原文及范围，不因措辞强烈而常驻。服务端对“不要、禁止、never”等表达做确定性兜底，至少视为 `should`。 |
| 语义版本 | 每次 `correct`（原内容错误）、`supersede`（现实变化）、`refine`（更精确）、`invalidate`（结束）都生成一个不可变版本，保存完整正文、有效期、处置和证据。`reinforce` 只追加证据。被纠正的旧版本永远不会作为历史事实返回。 |
| 证据 | 每个版本引用来源：用户陈述、用户纠正、可信观测可建立或改变已验证记忆；主动记录的 Agent 观察、推断、外部内容以及报告型经历保持未验证。 |
| 有效期 | 已知 / 未知 / 无界端点分开记录；自然日按来源时区换算为半开区间；未知不当作无界。 |
| 场景与目标 | 跨会话的项目、主题或目标，与记忆多对多。可显式管理成员；相似度仅建议场景，不自动合并或归属。 |
| Checkpoint | 场景当前状态中只有记忆才知道的部分：批准范围（不等于执行许可）、已验证结论、下一步（区分助手建议与用户确认）、约束引用。进度与待办以任务系统为准。 |

## 授权

OAuth 范围：`notes:read`、`notes:write`、`memory:read`、`memory:write`。授权页上的选择即最终授予的范围；服务端要求至少一项读取权限，写入必须同时具备对应读取权限，刷新令牌不会扩大范围。

| 预设 | 范围 | 用途 |
| --- | --- | --- |
| 知识库读写（默认） | `notes:read notes:write` | 现有 MCP 客户端，行为不变 |
| 知识库只读 | `notes:read` | |
| 记忆 Provider | `notes:read memory:read memory:write` | Hermes 记忆 Provider（只读知识）：可读知识、证据式归纳；重新授权后可主动管理记忆 |
| 记忆 Provider + 知识维护 | 全部四项 | Hermes 授权脚本的默认请求：主 Agent 可自主维护知识库 |
| 完整访问 | 全部四项 | |

撤销单个 OAuth 授权只隔离该客户端（包括正在进行的写入），不影响其他客户端。新版明确同意的 memory:write 授权可主动归档、恢复、编辑及预览后遗忘/删除场景；旧授权保持原权限。原始证据正文、Memory 备份导入导出和诊断仍仅所有者可用。详见下方 Memory V2 说明。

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
| `POST knowledge/search` | `notes:read` | 紧凑知识搜索：`query`、`limit?`（默认 5，最多 10，同时受实例搜索上限约束）、`folderId?`、`mode?`。每条返回短 ID、完整路径、revision、行范围与不超过 240 字的摘录 |
| `POST knowledge/call` | 依操作 | `{operation, args}`：执行同名 MCP 知识工具（全部非 Memory 工具），沿用 MCP 的授权、校验、错误码与 `retryable`。工具层错误以 HTTP 200 `{error}` 返回，成功为 `{result}`。`read_record` 未指定 `maxLines` 时默认 400 行；结果超过 60,000 字符返回 `RESULT_TOO_LARGE` |
| `POST knowledge/help` | `notes:read` | 无参数时列出可用操作及是否写入、当前授权是否可用；带 `operation` 时返回其参数 JSON Schema 与说明 |

错误码：401 未授权/已撤销，403 权限不足，404 不存在（跨授权域与已遗忘不可区分），409 版本或幂等冲突，422 输入无效，503 临时故障。

召回规则：每个真实用户轮次最多一次 embedding，同时查询记忆与知识两个索引；知识只给入口（完整路径 + 短 ID@revision），最多 3 个，使用独立的 256 token 预算（按实际渲染文本计，含标题行），不注入摘要或正文，不占用 Memory 预算；向量来自旧 revision 的文档不会作为入口出现；所有向量命中都回 D1 校验状态与授权，撤回或遗忘的内容不会返回。`must_not` 约束总会注入；会话当前场景的 Checkpoint 与其引用的约束会注入；没有已知场景的短句（如“继续”）只返回候选目标，提示先向用户确认。相似度门槛只用于减少噪声，不作为“有无答案”的依据。

归纳协议：模型只能通过候选短句柄（`c1`）与消息编号引用对象；真实 ID、版本、授权与时间换算由服务端决定。无法安全执行的操作逐条转为“暂缓判断”，不会导致整批失败；暂缓项在后续批次随新证据重新评估（对同一证据再次暂缓不会重置计数），三次或 14 天后自动放弃（证据保留）。起始时间不晚于现值起始时间的取代或失效也按暂缓处理。记忆索引任务连续失败后冷却 6 小时再自动重试。已处理且未被任何记忆引用的对话文本 30 天后由定时任务清理；未处理的不会被清理。

## Hermes 记忆 Provider

位于 `integrations/hermes/recalloom/`，只依赖 Python 标准库。

1. 在自己的电脑上授权（会打开浏览器并预选“记忆 Provider”权限，凭据写入权限为 0600 的文件，不会打印）：
   ```bash
   node scripts/recalloom-provider-authorize.mjs https://your-recalloom.example
   ```
2. 将生成文件中的 `RECALLOOM_BASE_URL`、`RECALLOOM_CLIENT_ID`、`RECALLOOM_REFRESH_TOKEN` 写入目标 Hermes profile 的 `.env`，然后删除该文件。可选：`RECALLOOM_TIME_ZONE`（默认 UTC）、`RECALLOOM_PREFETCH_TIMEOUT`（默认 3 秒，接受 0.5–8 秒的小数；非法值回退默认）、`RECALLOOM_RECALL_INDICATOR`（默认 false，仅控制聊天通知）、`RECALLOOM_CURATOR_PROVIDER`/`RECALLOOM_CURATOR_MODEL`（默认 `gemini` / `gemini-3.8-flash`，推理强度 low）。
3. 将 `integrations/hermes/recalloom` 复制到 `$HERMES_HOME/plugins/recalloom`，在该 profile 的配置中设置 `memory.provider: recalloom`，重启 Hermes。

**Provider 设置**：Hermes 的 Memory Provider 配置面板支持 Recall indicator（布尔开关，默认关闭）和 Prefetch timeout（0.5–8 秒，默认 3 秒），以及已有连接、时区和 Curator 设置。非敏感配置保存到当前 profile 的 `$HERMES_HOME/recalloom.json`；对应 JSON 字段优先，环境变量仅作为未配置字段的兼容默认值（显式 false 不被覆盖）。OAuth refresh token 继续由 Hermes profile 密钥机制管理，不经面板写入 JSON。修改后需重新初始化 Provider；运行中 gateway 可能需要重启。关闭通知不会关闭记忆召回、去重或归纳。

行为：每轮对话先写入 profile 内的本地 SQLite（`$HERMES_HOME/recalloom/outbox.sqlite3`），再由插件自己的后台线程上传与归纳，不占用 Hermes 的共享后台队列；超过服务端上限（单条 16 KiB、单次请求 64000 字节）的长消息在本地拆成连续多条后上传，较长的积压分多次请求发送；满 5 轮、空闲 60 秒、约 8k token、压缩前、会话结束或调用 `recalloom_remember` 时触发一批。模型回复在提交前持久化，网络重试不会重复调用模型。cron、flush、子代理会话与机器人发言不读不写。轮换后的刷新令牌保存在 `$HERMES_HOME/recalloom/token.json`（0600）。

**知识协作（V1.1）**：主 Agent 通过 3 个工具使用知识库，能力与 MCP 对齐而不逐个注册 40 余个工具：`recalloom_knowledge_search`（紧凑搜索）、`recalloom_knowledge`（`{operation, args}`，执行同名 MCP 知识工具）、`recalloom_knowledge_help`（按需返回某操作的参数）。Memory 操作不经知识入口开放；新版主 Agent 可通过 recalloom_memory 主动管理，自动归纳仍走独立 Curator 协议。可能产生写入的操作只在新连接上发送一次；无回执时返回 `OUTCOME_UNKNOWN`，要求先回读再决定是否重试。授权时返回的 scope 保存在 `token.json`，下一次初始化据此选择系统提示与工具：有 `notes:write` 时提示 Agent 自主沉淀知识、遵循文件夹说明与 README 的组织规范、可自主创建与重组文件夹并事后告知用户，永久删除仍需预览与用户明确同意；只有 `notes:read` 时只提示搜索与阅读；无 `notes:read` 时不注册知识工具。scope 未知（首次运行、尚未刷新令牌）时按只读处理，服务端始终独立校验。自动召回的知识入口按 `recordId@revision` 记录在本地 outbox，与 Memory 去重账本分开，上下文被替换（压缩、重置、分支）时一并清空。每轮最多发送最近注入的 300 个知识版本引用；更早的入口可能再次被召回，重新注入后移至窗口最新端。该限制避免无限增长的请求，不承诺超长会话完全无重复。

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

Owner-only boundaries remain: raw evidence bodies, Memory diagnostics and snapshots. Renewed management grants additionally expose the active operations documented below. The current MCP direct write path registers evidence before the mutation; if a mutation fails, uncited evidence can remain. Do not submit unnecessary private text.

### Short IDs

Every MCP and Provider ID argument accepts a full UUID or a unique prefix of at least 8 hex characters (git-style). Prefixes are expanded before strict validation, only in fields that the tool schema declares as UUIDs; a full UUID never triggers a lookup. Expansion is one D1 round trip of primary-key range scans (`id >= p AND id < p||'g'`, never LIKE) over records, folders, tasks, feed items and smart collections for knowledge tools, or the owner's Memory entries and scenes for Memory tools. Several matches return `AMBIGUOUS_ID` with the full candidates; none returns `ID_NOT_FOUND`. JSON tool results keep full IDs. Model-facing rendered text (recall blocks, memory_search `rendered`, Provider knowledge search) uses 8-character prefixes, lengthened only to separate IDs that collide within the same response. Display IDs are computed locally with no D1 round trip (a cross-region D1 round trip measured about 200 ms on staging); a prefix that is ambiguous library-wide (about N/2^32 per ID) is caught on input as `AMBIGUOUS_ID` with the full candidates. Durable WikiLinks written into documents must use full UUIDs.

Exceptions and compatibility: `mutate_tasks` `taskId` and `beforeTaskId` accept a full task UUID or a `clientId` from the same batch, not a prefix, because a short hex `clientId` would be indistinguishable from a prefix. Tools whose schema contains UUID fields advertise a prefix pattern instead of `format: uuid` and validate after expansion, so malformed arguments to those tools return a tool result with `isError` and `INVALID_ARGUMENT` details rather than a JSON-RPC `-32602` protocol error. Older knowledge vectors without `revision` metadata cannot be checked for staleness and remain eligible as pointers; current indexing always records the revision.

Memory 短 ID 解析使用已验证的访问作用域，并在同一 D1 batch 中重新检查授权/epoch；已撤回条目不进入候选或歧义详情。已归档但可读取的场景保持可见。完整 UUID 不增加短 ID 查询。

## Memory V2：主动管理与场景恢复

### 授权与可信边界

OAuth 仍使用原有四个 scope。新版授权页明确说明记忆管理能力，服务端在新签发的 `memory:write` 授权中保存管理契约版本 2。旧 access/refresh token 继续支持原有的证据式写入，但刷新不会自动获得新增管理权限。需要主动管理的客户端应重新走授权流程；只读客户端无需重新授权。撤销授权与清空作用域的 epoch 检查覆盖关键读取、写入及幂等回执。

- `memory_record`：主动记录观察、报告、推断或外部信息。全部标记为未验证；不凭空生成用户证据，不授予强制约束或单值身份。使用稳定 requestId，正文与来源进入同一版本和索引体系。常见凭据格式会被拒绝，但检测不保证识别全部秘密。
- 自动 Curator 继续使用证据协议，不调用主动管理入口。报告型经历与强证据区分；新批准、已验证进展及确认的下一步需要证据。服务端不能独立证明客户端转述真实或模型语义归因正确。
- Provider `POST memory/help`（可选 operation）发现当前授权可用的操作与参数；`POST memory/call` 接收 {operation, args}。工具层结果为 {result} 或 {error}，与 MCP 共享注册表和校验。capabilities.memoryManagement 指示新版主动管理权限。Hermes 主 Agent 使用 `recalloom_memory`，旧 remember handler 保留；知识入口仍独立。可能已执行但无回执的操作先回读，不盲目重试。
- 原始证据正文、Memory 快照与诊断、账号与 OAuth 管理仍为所有者能力。新增任意外部资源链接也仅限所有者；新增类型化知识记录指针另需 notes:read。

### 记忆生命周期与整理

归档与断言状态独立。兼容字段 status 仍使用 withdrawn；archived_from 保存原 active/retired/disputed，恢复时检查当前身份唯一性和历史有效期重叠。不明旧归档保持未知，使用 memory_archive_repair 显式修复为待复核争议状态，不自动恢复为事实。正常召回和默认读取排除归档，管理授权可显式读归档与历史。归档本身不重新嵌入。

memory_edit 支持属性、类型、召回策略与文本编辑。非证据式文本/标题变更降为未验证，不提高规范权威或保留 pin；单值身份正文的证据式变更另走原协议。corePolicy=none 为普通，relevant 仅在相关候选中优先，pinned 仅用于已验证活动记忆的有限核心通道。

memory_restructure 支持预览后合并 2–5 条或拆分为 2–5 条：原条目归档，新条目未验证，保存派生关系、共享证据与场景关系。保护单值身份、约束与 pinned 条目；原语义历史不改写。memory_lineage 提供分页的直接来源及派生条目追踪。身份重分类通过 memory_identity 预览冲突并按版本提交，不覆盖其他身份历史。memory_evidence_candidates 与 memory_confirm_evidence 只允许使用已存在、匹配正文的用户来源进行显式证据确认，检查作用域、来源和版本；不将 Agent 自报当作证明。

永久遗忘需要先归档，dryRun=true 预览影响、取得用户明确同意后，再带 previewToken 和 confirm=FORGET 执行。预览绑定授权、epoch、版本及有关引用集，并在事务内复查；它是状态指纹，不是独立的用户同意证明。删除正文、历史和独占来源，保留其他条目共享的证据，向量异步清理；ID 墓碑阻止旧备份复活。外部副本和已经进入模型上下文的数据无法撤回。自动 Curator 不执行永久删除。

### 场景、Checkpoint 与召回

`scene_manage` 支持独立创建项目或目标（即使尚无成员）、编辑属性与生命周期、成员管理、Checkpoint 编辑和预览删除。场景归档恢复保持原生命周期；删除场景保留成员记忆并写入场景墓碑。变更采用 scene/Checkpoint 版本 CAS。场景历史记录为有限的元数据变更摘要，不是旧正文恢复机制。

Checkpoint 区分历史批准、已验证进展、未验证报告、确认/提议的下一步和约束引用。历史批准不是本次执行授权；任务系统对任务进度仍具权威。管理工具可清除或重排已有可信项、记录未验证报告和提议，不能制造新可信批准、结果或用户确认。类型化 resourceRecordIds 为完整 UUID，存储 record:<uuid> 指针，需 notes:read 和管理授权。指针不复制知识正文、不授予访问权；归档/删除知识可能留下失效指针。

名称和最多 12 个别名使用派生索引。召回优先显式场景 ID、唯一当前名称或别名；短续接先看上一条用户消息，再看会话场景。歧义返回选项，不注入对应 Checkpoint。至少两个已验证相关的 ANN 成员命中可建议场景，不自动恢复。查询键、候选和建议数均有限；共享别名高扇出可能访问较多索引行。没有额外的场景向量或生成模型调用。

场景正文共享剩余 Memory 估算预算，多个场景分配空间；已验证进展、历史批准、下一步、报告和资源指针均计入。报告另限 200 tokens/10%，资源指针最多三个且限 80 tokens/4%（需知识读取权限）。省略整条而非截断，scene_context_budget_limited 指示总额度不足；完整结构化内容仍可按需读取。强制约束预留并允许必要的预算溢出，required_constraints_over_budget 指示该情况。估算预算不等于精确 tokenizer，也不限制整个结构化响应。

### 备份与迁移

0038 记录记忆归档来源并保守回填；0039 记录场景归档来源与场景墓碑；0040 建立别名索引；0041 增加报告及场景历史；0042 增加派生关系与证据哈希索引。保留已有正文、证据、有效期、授权及向量代际数据，不要求为归档或属性变更重嵌入全部记忆。快照格式为 v3，兼容导入 v1/v2 和缺少新增可选字段的旧 v3；旧版本应用不可假定能导入新版快照。预览及事务拒绝活数据与墓碑冲突；导入不得复活被遗忘记录。迁移前的数据库级备份仍是必要的灾备手段。

升级与回滚操作参见 [Memory V2 升级与验收](memory-v2-upgrade.md)。

### 可重复验收

| 测试 | 命令或入口 |
| --- | --- |
| 全量与工程检查 | `pnpm check`、`pnpm test`、`pnpm build:web`、`pnpm bundle:check` |
| 带历史数据的本地升级 | `node --import tsx scripts/memory-v2-upgrade-e2e.ts` |
| 真实 OAuth SDK 跨运行时刷新 | `pnpm test:memory:oauth-upgrade` |
| 浏览器、API、Provider 隔离验收 | `node scripts/run-editor-e2e.mjs --ephemeral-auth oauth-flow-e2e.mjs oauth-consent-ui-e2e.mjs memory-web-api-e2e.mjs memory-provider-e2e.mjs memory-ui-e2e.mjs rmd-security-e2e.mjs rmd-visual-e2e.mjs`（先构建 Web；无 .dev.vars/.env 的工作树，真实登录流程、临时密钥与 D1/KV） |
| 普通召回与万级场景 | `node --import tsx scripts/memory-recall-bench.ts`、`node --import tsx scripts/memory-scene-scale-bench.ts`（本地模拟向量；不代表云端计费） |
| Curator 配对评测 | `node --import tsx scripts/memory-v2-curator-eval.ts`（prepare/mock/score，真实模型回复另行生成；mock 不是模型质量实测） |
| 真实嵌入组件 | `node --import tsx scripts/memory-embedding-live-eval.ts`（合成语料、真实 Workers AI、本地精确余弦；需要既有 API 权限） |

云端 Vectorize 数据面可能晚于 mutation 处理状态。组件诊断的 `--vectorize-rc1` 只允许完全为空的隔离候选索引，精确追踪并删除测试 ID、确认删除变更完成；不用于正式实例。RC 指标脚本只读指定候选实例的聚合数据，初始化与稳态召回需分窗采集。真实向量组件测试不等于完整应用召回或实际模型归纳质量。
