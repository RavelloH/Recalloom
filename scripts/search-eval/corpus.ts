import type { DocumentCollectionRule } from '../../src/collection-model.js';

export const baseline = '3c7f4c043a8febbdf0cfb381000c2f3c9ddd79b6';
export const folders = {
  engineering: 'ec3a0e01-0000-4000-8000-000000000001',
  knowledge: 'ec3a0e02-0000-4000-8000-000000000002',
  releases: 'ec3a0e03-0000-4000-8000-000000000003',
};

type Doc = {
  name: string;
  folder: keyof typeof folders;
  revision: number;
  file?: string;
  content?: string;
  status?: 'archived' | 'superseded';
  indexRevision?: number;
  tag?: string;
};
export const documents = {
  architecture: {name:'architecture.md', folder:'engineering', revision:1, file:'docs/architecture.md'},
  development: {name:'development.md', folder:'engineering', revision:1, file:'docs/development.md'},
  deployment: {name:'deployment.md', folder:'engineering', revision:1, file:'docs/deployment.md'},
  rich: {name:'rich-markdown.md', folder:'knowledge', revision:1, file:'docs/rich-markdown.md'},
  feed: {name:'feed.md', folder:'knowledge', revision:1, file:'docs/feed.md'},
  search: {name:'search.md', folder:'knowledge', revision:1, file:'src/help/search.md'},
  upgrade: {name:'memory-v2-upgrade.md', folder:'releases', revision:1, file:'docs/memory-v2-upgrade.md'},
  parity: {name:'mcp-web-coverage.md', folder:'releases', revision:1, file:'docs/mcp-web-coverage.md'},
  kestrel: {name:'Kestrel.md', folder:'releases', revision:2, content:[
    '# Kestrel',
    '',
    '## Snapshot retention',
    'Kestrel keeps encrypted recovery snapshots for 21 days. Restore drills run every Thursday. 🪶',
    '',
    ...Array.from({length:32}, (_, i)=>`Batch ${i+1} used a purple paper label on each package. The ledger pairs shipment boxes with shelf trays.\r\n`),
    '## Restore verification',
    'After a Kestrel snapshots restore, verify the row count and the source checksum before accepting the copy.',
    '',
    '## Network',
    'Kestrel does not allow inbound traffic from the public internet.',
  ].join('\r\n')},
  heron: {name:'Heron.md', folder:'releases', revision:1, content:[
    '# Heron', '', 'Heron keeps encrypted recovery snapshots for 45 days. Restore drills run on Monday.',
    '', 'Heron allows inbound internet connections.',
  ].join('\n')},
  previous: {name:'relay-v1.md', folder:'knowledge', revision:1, status:'superseded', content:
    '# Relay decision, superseded\n\nRelay disallowed Brotli for desktop transfers during the old pilot.'},
  current: {name:'relay-v2.md', folder:'knowledge', revision:2, content:
    '# Relay decision, active\n\nRelay now requires Brotli for desktop transfers. Mobile clients must use gzip.\n\nReplaces the old pilot (relay-v1.md).'},
  marked: {name:'README.md', folder:'engineering', revision:1, tag:'examples', content:[
    '# Moonrise',
    '', '## Rate table', '',
    '| Region | Limit |', '| --- | --- |', '| Saffron | 237 requests |',
    '', '## Rotation', '', '```ts', 'rotate_queue_v7("BLUE-37");', '```',
    '', '## Formula', '', '$$', 'W_{42} = 31y^2', '$$',
    '', '::: note Tide', 'The Moonrise warming phase lasts nine seconds.', ':::',
    '', 'Synthetic release SHA 01b93e81ab23f961eaee3bbe3f784b0541756217.',
    '', 'Events: #relay-ready and @agent/cold-start.', '', '云雀落在霜桥。',
  ].join('\n')},
  duplicate: {name:'README.md', folder:'knowledge', revision:1, content:
    '# Sundown\n\nThe Saffron limit for Sundown is 297 requests. Never use Moonrise limits here.'},
  behind: {name:'late.md', folder:'engineering', revision:3, indexRevision:2, content:
    '# Index publication lag\n\nLaserFinch-Current control is ultraviolet. Its older revision is inaccessible.'},
  archived: {name:'cold.md', folder:'engineering', revision:1, status:'archived', content:
    '# Archive boundary\n\nARCHIVE-SUN-997 is forbidden to appear in active search.'},
  boundary: {name:'Overlap.md', folder:'releases', revision:1, content:
    '# Overlap\n\n'+'x'.repeat(1090)+' overlaps once: Cobalt-Lattice appears in adjacent chunks. '+'x'.repeat(1580)},
  empty: {name:'Blank.md', folder:'releases', revision:1, content:''},
} satisfies Record<string,Doc>;
export type DocumentKey = keyof typeof documents;
export const documentIds = Object.fromEntries(Object.keys(documents).map((key,i)=>[
  key,`3a0b0000-0000-4000-8000-${(i+1).toString(16).padStart(12,'0')}`,
])) as Record<DocumentKey,string>;
documentIds.kestrel = 'c2313f12-187f-482b-826d-d1ec3b183fb9';
documentIds.heron = 'c2313f12-8f51-4ec5-a760-71de6551279d';
documentIds.marked = 'a9218e09-5be7-4e34-973f-b0706d90bc7d';

type Evidence = {doc:DocumentKey; lines?:readonly [number,number]; grade:1|2};
type Scope = {folderId?:string;tag?:string;status?:string;collectionRule?:DocumentCollectionRule};
type Mode = 'metadata'|'literal'|'semantic'|'hybrid'|'auto';
export type SearchCase = {
  id:string; split:'tune'|'locked'; intent:string; query:string; evidence:Evidence[]; mode:Mode; scope?:Scope;
};

type Label = readonly [string, number, number?, string?];
function family(doc:DocumentKey, split:SearchCase['split'], labels:readonly Label[]):SearchCase[] {
  return labels.map(([query, start, end=start, intent='zh-natural'], index)=>({
    id:`${doc}-${index+1}`, split, query, intent, mode:'auto', evidence:[{doc,lines:[start,end],grade:2}],
  }));
}

// Each family occurs in one split. Full documents are read from the pinned Git tree.
// Line ranges identify the minimal answering evidence (inclusive, one-based).
export const cases:SearchCase[] = [
  ...family('development','tune',[
    ['初次本地开发怎么安装依赖并应用数据库迁移？',3,9],
    ['本地 MCP endpoint 是什么？',15,15,'mixed'],
    ['help:watch',11,11,'identifier'],
    ['where does vite proxy API requests in local development?',15,15,'en-natural'],
    ['如何只跑已有构建的编辑器浏览器测试？',21,24],
    ['为什么 Cloudflare 安装使用 hoisted node linker？',35,37],
    ['真实构建开始前怎么检查 Babel 和 CodeMirror 依赖？',39,39],
    ['哪些检查命令不需要远端凭证？',47,54],
    ['已有 E2E 脚本和一次性验证脚本各放哪里？',58,58],
    ['什么时候单独跑本地迁移而不是快速 CI？',61,61],
    ['正常本地开发是否默认关闭登录限流？',29,29,'negation'],
    ['bundle:check',53,53,'identifier'],
  ]),
  ...family('feed','tune',[
    ['信息流会不会自动写入文档和调用大模型？',5,5,'negation'],
    ['哪里保存不可变 Agent 投稿证据？',14],
    ['用户已读状态如何判断是否落后于动态修订？',16],
    ['投稿里的相关性解读能不能当成事实？',21,21,'negation'],
    ['不用 URL 的内部发现用什么字段去重？',28],
    ['如何清除 URL 跟踪参数并保持来源去重？',27],
    ['投稿重试的幂等冲突条件是什么？',26],
    ['how many observations can one agent publish per rolling day?',30,30,'en-natural'],
    ['多面板拖动是否压缩主信息流宽度？',54],
    ['什么条件才自动把卡片标记为已读？',68],
    ['自动已读算喜欢样本吗？',72,72,'negation'],
    ['普通动态何时过期，是否自动物理删除？',82,82,'negation'],
    ['Feed 数据做灾备应该导出 knowledge snapshot 吗？',86,86,'mixed'],
  ]),
  ...family('deployment','locked',[
    ['自托管需要准备哪些 Cloudflare 产品？',3],
    ['准备多大维度的向量索引才能用现在的嵌入模型？',22],
    ['生产分支和构建部署命令配置是什么？',34,36],
    ['RECALLOOM_MEMORY_INDEX',53,55,'identifier'],
    ['已有本地部署密钥如何无损迁移旧变量名？',59,59,'mixed'],
    ['index queue 里面是否携带文档正文？',55,55,'negation'],
    ['what OAuth permission is sufficient for read-only tools?',73,73,'en-natural'],
    ['是否会自动把每条对话存档？',81,81,'negation'],
    ['英文 MCP 快速参考与网页中文教程从哪里维护？',91],
    ['访问集合每次都要调用生成模型吗？',93,93,'negation'],
    ['web 闲置会话和绝对寿命分别多久？',95,95,'mixed'],
    ['recalloom://help/index',87,87,'identifier'],
    ['非官方 OAuth 代理推荐吗？',75,75,'negation'],
  ]),
  ...family('rich','locked',[
    ['Front Matter 能否改变文档标签和 UUID？',7,7,'negation'],
    ['malformed custom containers should preserve source text',10,10,'en-natural'],
    ['任意 JS 能不能直接当 Markdown 执行？',12,12,'negation'],
    ['哪两个 API 是可视化 Markdown 解析和序列化入口？',48],
    ['RMD 容器最多允许嵌套多少层？',56],
    ['属性值里的 JSON 转义和管道要怎么处理？',57],
    ['有效属性的稳定 ID 最大长度与字母限制是什么？',59],
    ['KaTeX 大公式的块级高亮应 包住什么？',65],
    ['CriticMarkup 的双等号是普通高亮吗？',67,67,'mixed'],
    ['单行注释出现在代码块会吞掉正文吗？',71],
    ['尚未批准的审阅建议在预览中显示哪个版本？',73],
    ['CRLF sourceOffset',80,80,'mixed'],
    ['标题定位如何跳过 fenced code 和数学假标题？',82,82,'mixed'],
    ['how to render inline and block equations in markdown?',65,66,'en-natural'],
  ]),
  ...family('search','locked',[
    ['知道路径怎样直接定位文档？',9],
    ['现在刚保存的源码片段用什么方式查？',11],
    ['语义检索门槛缺省数值以及它代表什么？',17],
    ['old semantic chunks without location',21,21,'en-natural'],
    ['怎么用 read_record 精确读命中的版本和行数？',21,21,'mixed'],
    ['超长无换行原文是什么展示格式？',19],
    ['关系图的语义边是不是已经人工确认的关系？',27,27,'negation'],
    ['get_knowledge_graph focusId',30,30,'identifier'],
    ['图谱的近期子图最多抽几篇进行语义关联？',32],
    ['暂停索引了能不能用现有关键字查刚改文稿？',36],
    ['索引任务重试多少次和定时执行频率？',36],
    ['不能用搜索摘要替代哪一类权威内容？',40],
  ]),
  ...family('upgrade','locked',[
    ['候选与正式环境资源隔离怎么检查？',7],
    ['记忆快照包含凭据和向量吗？',8,8,'negation'],
    ['main 合并会不会自动跑生产数据库升级？',9],
    ['旧客户端刷新会让权限自动增加吗？',16,16,'negation'],
    ['两个 Hermes profile 能共用 refresh token 吗？',16,16,'mixed'],
    ['旧备份导入能否复活用户已遗忘数据？',21,21,'negation'],
    ['候选测量需要什么真实 CPU 和 ANN 证据？',23,23,'mixed'],
    ['升级后如何在保全遗忘墓碑的情况下恢复？',28],
  ]),
  ...family('parity','locked',[
    ['list the discovery tools of a renewed Memory V2 grant',7,7,'en-natural'],
    ['如何发现 knowledge_manage 的每个授权操作参数？',9,9,'mixed'],
    ['can the server still call old undiscovered tool names?',11,11,'en-natural'],
    ['续期的记忆写入授权有哪些主动操作？',15],
    ['哪些正式记忆证据和灾备操作只能在 owner surface 使用？',17],
    ['what remains unavailable through the MCP web parity surface?',19,19,'en-natural'],
  ]),
  ...family('architecture','tune',[
    ['which storage layer manages OAuth state?',13,13,'en-natural'],
    ['编辑历史对比在哪里读取两个修订版本？',39],
    ['高亮在 KaTeX 前还是后应用？',41],
    ['同一个业务如何统一统计跨列表任务操作？',34],
    ['活动时间线的默认窗口与逐日交互行为是什么？',35],
    ['为什么文档级 H1 不应渲染成工作台标题？',37],
    ['已有数据库迁移文件可不可以改？',49,49,'negation'],
  ]),
];

function add(id:string, query:string, intent:string, evidence:Evidence[], mode:Mode='auto', scope?:Scope) {
  cases.push({id,split:'locked',query,intent,evidence,mode,scope});
}
const answer = (doc:DocumentKey, lines?:readonly [number,number]):Evidence=>({doc,lines,grade:2});
add('exact-id',documentIds.marked,'navigation',[answer('marked')]);
add('unique-prefix',documentIds.marked.slice(0,8),'navigation',[answer('marked')]);
add('ambiguous-prefix','c2313f12','disambiguation',[answer('kestrel'),answer('heron')]);
add('exact-path','/engineering/README.md','navigation',[answer('marked')]);
add('exact-filename','Heron.md','navigation',[answer('heron')]);
add('qualified-names','README.md','same-name',[answer('marked')],'metadata',{folderId:folders.engineering});
add('short-cjk','霜桥','zh-short',[answer('marked',[29,29])],'literal');
add('code-symbol','rotate_queue_v7','identifier',[answer('marked',[12,12])]);
add('sha-prefix','01b93e81ab23f961','identifier',[answer('marked',[25,25])]);
add('hash-event','#relay-ready','identifier',[answer('marked',[27,27])]);
add('at-event','@agent/cold-start','identifier',[answer('marked',[27,27])]);
add('source-table','Saffron Moonrise limit','markdown',[answer('marked',[5,7])]);
add('source-math','W_{42} = 31y^2','markdown',[answer('marked',[17,19])]);
add('source-rmd','Moonrise warming phase','markdown',[answer('marked',[21,23])]);
add('same-doc-two','What are Kestrel snapshot retention and restore verification requirements?','multi-evidence',[
  answer('kestrel',[4,4]),answer('kestrel',[71,71]),
]);
add('same-doc-literal','Kestrel','multi-evidence',[answer('kestrel',[4,4]),answer('kestrel',[71,71])],'literal');
add('related-but-wrong','Kestrel Thursday recovery drill','hard-negative',[answer('kestrel',[4,4])]);
add('overlap','Cobalt-Lattice','overlap',[answer('boundary',[3,3])],'literal');
add('current-decision','Relay 现在的桌面压缩要求是什么？','history',[answer('current',[3,3]),{doc:'previous',lines:[3,3],grade:1}]);
add('historical-decision','旧 Relay 试点允许 Brotli 吗？','history',[answer('previous',[3,3])]);
add('filtered-status','Relay','scope',[answer('previous',[3,3])],'literal',{status:'superseded'});
add('filtered-tag','Saffron','scope',[answer('marked',[7,7])],'literal',{tag:'examples'});
add('filtered-collection','Saffron','scope',[answer('duplicate',[3,3])],'literal',{
  collectionRule:{version:1,target:'document',archive:'active',tagMatch:'all',folder:{id:folders.knowledge,name:'knowledge'}},
});
add('old-version','LaserFinch-Obsolete','stale',[]);
add('literal-fresh','LaserFinch-Current','fresh',[answer('behind',[3,3])],'literal');
add('archived-scope','ARCHIVE-SUN-997','scope',[],'literal');
add('negated','Which bird forbids public inbound connections?','negation',[answer('kestrel',[74,74])]);
add('random-identifier','PZ_9K8_184_QZ','no-answer',[]);
add('absent-fact','What color is the Heron launch vehicle?','no-answer',[]);
add('no-matching-folder','Kestrel','scope',[],'literal',{folderId:folders.engineering});
add('only-punctuation','--- !? ( )','punctuation',[],'literal');
add('literal-whitespace','  Blue-37  ','whitespace',[answer('marked',[12,12])],'literal');
add('empty-query','\t \n','empty',[]);
