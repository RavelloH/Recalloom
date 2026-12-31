# 搜索、向量索引与知识关系

Recalloom 具有元数据、字面文本、语义向量和混合检索，以及手动关系、自动 Wiki 引用、反向链接和知识图谱。知识图谱的语义关联在索引完成后由后台计算并保存，新文稿或修改后的文稿可能要稍等才出现。不同来源的结果可信度与时效不同。

## 检索选择

| 需求 | 推荐模式 |
| --- | --- |
| 已知完整路径 | resolve_path |
| 精确名称/描述 | search mode=metadata |
| 刚写入的关键词或源码片段 | search mode=literal |
| 按词项排序的全文检索 | search mode=lexical |
| 按语义寻找相关资料 | search mode=semantic |
| 综合检索 | search mode=hybrid 或 auto |
| 浏览某目录及近期内容 | browse、get_overview |
| 读取最终权威正文 | read_record、read_many |

semantic 使用 Vectorize，异步分块索引可能滞后；不可把“未检索到”视作“内容不存在”。minScore 是**原始语义相似度阈值**，Gemma 512 维默认 0.68，不适用于字面分数，也不表示答案正确概率；需要更宽泛候选时可以显式调低。搜索结果只是候选，需要继续读取正文验证。混合搜索优先精确匹配文稿自身名称、主标题；README 也可通过所在目录名称定位。摘要优先展示命中词附近的原文窗口，纯语义改写没有词面命中时回退块首。

`snippetFormat="markdown"` 的 `snippet` 返回有界的原始 Markdown 片段，保留 RMD 控制语法、代码、公式与链接。网页客户端复用正文嵌入渲染器显示文稿片段，任务列表通过任务接口显示结构化预览。MCP 保留返回的原文片段。异常超长单行保守截取时可返回 `snippetFormat="text"`。摘要可能位于块的中间，展示时会补充代码、公式或表头上下文。

语义命中可返回零起始 `chunkIndex`；能够核实原文位置时还返回一起始、包含末行的 `lineStart`、`lineEnd`。使用结果的 `id`、`revision` 和行范围调用 `read_record`，其中 `maxLines` 取 `min(2000, lineEnd-lineStart+1)`。行范围超过 2,000 行时，按返回的 `returnedLines` 推进 `lineStart`，并保持同一个 `revision` 分段读取。历史块无法精确映射时会省略行范围。

Search V2 默认用于混合搜索。普通搜索省略 `limit` 时采用实例默认值 10，单次最大值也默认为 10。实例所有者可在网页「设置 → 索引 → 搜索」改为 5 至 30 的整数，默认值须小于或等于最大值。显式 `limit` 接受 1 至 30，超过实例上限时按上限执行。据 `appliedLimit` 查看实际采用的额度，`limitClamped=true` 表示已收紧。设置读取失败时保持 10/10，并返回 `searchSettingsUnavailable=true`。紧凑 Provider 搜索仍采用默认 5、最多 10，并接受相同的实例上限。

网页版完整搜索默认按文档分组，API 和 MCP 仍默认文档视图。需要直接比较多处原文时，使用 `granularity="passage"`。此时 `limit` 和 `count` 按片段计算。若选择 `grouped`，两者按文档计算，每组返回至多 `passagesPerDocument` 条片段（默认 3，最大 8）。省略粒度或选择 `document` 时，每篇文档最多一条。片段的 `sourceStart` 和 `sourceEnd` 是 UTF-16 半开区间，`evidence` 标记各通道的证据范围，`snippetContext` 单独标记展示范围及补充表头。定位失败时使用 `locationDegraded`，只读原文时仍以指定修订为准。

`auto` 和 `hybrid` 优先返回范围内的精确记录或候选记录。路径、记录 ID、短 ID 或技术标识符在无法直接定位时仍会查找正文引用。向量候选饱和时可以有限扩召回，扩展故障标记为 `semanticExpansionUnavailable`。达到原文读取或片段展示上限时，`partialResults.sourceBudget` 或 `partialResults.snippetBudget` 会说明当前结果不完整。

全文索引由 D1 独立维护。新正文尚未发布时，`lexicalIndexMayLag` 提示可能漏召回，可以用 `literal` 检查精确原文。管理员可用 `index_pending(channel="lexical")` 分页安排历史回填，查看 `index_diagnostics.lexical` 的覆盖率和失败计数。该操作不会生成向量。

`rerank=true` 可为全文、语义或混合检索请求 Workers AI 精排。默认关闭。原文范围及版本不由模型生成。精排超时或响应异常时，返回首轮排序并标记 `rerankState="unavailable"`。

## 关系的不同类型

- 手动显式关系：由 manage_link 创建、移除，list_links 可读取。
- Wiki 自动引用：来自 Markdown [[id:UUID]]、[[/路径.md]] 与 RMD 1.0 的 ::: embed 目标 :::，不会由 manage_link 自动等价创建；其目标身份与索引见 wiki 帮助。
- 语义候选：Vectorize 根据文本相似度推荐，**不是已确认关系，不会自动保存为手动链接**。
- 同目录关系：关系图可展示同目录近邻，不能当作内容相互引用的证据。

related_records 返回已确认的入站/出站关系及可选语义候选，注意 semanticStatus。get_knowledge_graph 提供**有界图谱**：focusId 限定中心及近邻，省略时返回近期子图（最多 100 个节点），不是全库完整遍历。

关系图默认包含语义建议，可用 semantic=false 关闭。近期子图只抽样至多 6 篇已完成当前版本索引的文稿，并限制每个节点至多 4 条语义连线；没有语义边不代表文稿之间不存在相似内容。关注一篇文稿时会单独查询其语义近邻。

## 索引操作

新增或更新正文后会事务性合并索引任务，默认在响应后立即后台处理。每篇文稿保留一个目标版本；失败会退避重试，每项任务最多尝试 5 次，达到上限后需要手动重试。Cron 每 15 分钟兜底处理遗漏和超时任务。所有者可以在网页「设置 → 索引」暂停索引队列：暂停期间改动只排队，同一文稿合并为一个目标版本，修改过的文稿暂时不出现在语义结果中，关键词搜索不受影响；自动标签随索引一起推迟，记忆索引和向量清理照常。此时 index_diagnostics 返回 paused=true，index_pending 不处理索引任务，Agent 无需重试，也不能修改该状态。恢复后自动处理积压。使用 index_diagnostics 查看覆盖率、阶段、任务年龄分布与失败；index_pending 可处理有限批任务，或指定 recordId 重试一篇文稿（已完成任务需 rebuild=true）。这些操作修改索引，不编辑正文。已提交索引不代表已经验证语义查询可见。设置里的“索引”管理执行状态，“存储”展示实际容量、逻辑文本大小和向量估算；不同口径不能相加。执行记录保留 30 天用于排错；页面按需统计当前任务和容量，不保存周期性快照。

## 读取与分页

列表类结果使用 items、page；如需完整结果根据 page.nextCursor 继续。get_outline 和 read_many 可减少长文档一次性载入的开销。不要用图谱节点摘要或搜索摘录替代权威正文。
