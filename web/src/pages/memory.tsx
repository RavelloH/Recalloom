import {useEffect,useMemo,useState} from 'react';
import {useInfiniteQuery,useQuery,useQueryClient} from '@tanstack/react-query';
import {Button} from '@astryxdesign/core/Button';
import {Badge} from '@astryxdesign/core/Badge';
import {Banner} from '@astryxdesign/core/Banner';
import {Dialog} from '@astryxdesign/core/Dialog';
import {Selector} from '@astryxdesign/core/Selector';
import {TextArea} from '@astryxdesign/core/TextArea';
import {TextInput} from '@astryxdesign/core/TextInput';
import {FileInput} from '@astryxdesign/core/FileInput';
import {ClickableCard} from '@astryxdesign/core/ClickableCard';
import {SegmentedControl,SegmentedControlItem} from '@astryxdesign/core/SegmentedControl';
import {Icon} from '../icon';
import {useConfirmDialog} from '../confirm-dialog';
import {WorkspaceToolbar,WorkspaceSearch} from '../workspace-toolbar';
import {PageTitle,ErrorText,LoadingRows,Empty,fmt} from './shared';
import {MemoryEntryPanel} from '../memory/entry-panel';
import {memoryList,createMemory,sceneList,readScene,readSceneHistory,createScene,editScene,editSceneMembers,editCheckpoint,updateScene,forgetScene,diagnostics,importSnapshot,TYPE_LABELS,FORCE_LABELS,FRESHNESS_LABELS,
 type MemoryType,type NormativeForce,type MemoryListItem,type Scene} from '../memory/data';
import '../styles/features/memory.css';

type Tab='entries'|'scenes'|'status';
export function MemoryPage(){
 const [tab,setTab]=useState<Tab>('entries');
 return <div className="page workspace-page memory-page">
  <PageTitle title="记忆" description="Agent 在对话中积累的长期记忆。它会自动维护，你只需在需要时纠正、归档或遗忘。"/>
  <SegmentedControl label="记忆视图" size="sm" value={tab} onChange={value=>setTab(value as Tab)}>
   <SegmentedControlItem value="entries" label="记忆"/><SegmentedControlItem value="scenes" label="场景与目标"/><SegmentedControlItem value="status" label="状态与备份"/>
  </SegmentedControl>
  {tab==='entries'&&<EntriesView/>}{tab==='scenes'&&<ScenesView/>}{tab==='status'&&<StatusView/>}
 </div>;
}

function EntriesView(){
 const [search,setSearch]=useState(''),[query,setQuery]=useState(''),[status,setStatus]=useState('active'),[type,setType]=useState('');
 const [open,setOpen]=useState<MemoryListItem|null>(null),[creating,setCreating]=useState(false);
 useEffect(()=>{const t=setTimeout(()=>setQuery(search.trim()),250);return()=>clearTimeout(t);},[search]);
 const list=useInfiniteQuery({queryKey:['memory-list',status,query,type],initialPageParam:undefined as string|undefined,
  queryFn:({pageParam})=>memoryList({status,query,type},pageParam),getNextPageParam:last=>last.page.nextCursor??undefined});
 const items=useMemo(()=>list.data?.pages.flatMap(p=>p.items)??[],[list.data]);
 return <>
  <WorkspaceToolbar filters={<>
   <Selector label="状态" isLabelHidden size="sm" variant="secondary" value={status} onChange={setStatus}
    options={[{value:'active',label:'当前有效'},{value:'retired',label:'已结束或历史'},{value:'disputed',label:'有争议'},{value:'archived',label:'已归档'},{value:'all',label:'全部'}]}/>
   <Selector label="类型" isLabelHidden size="sm" variant="secondary" value={type||'all'} onChange={v=>setType(v==='all'?'':v)}
    options={[{value:'all',label:'全部类型'},...(Object.keys(TYPE_LABELS) as MemoryType[]).map(t=>({value:t,label:TYPE_LABELS[t]}))]}/>
  </>} search={<WorkspaceSearch label="搜索记忆" placeholder="搜索标题或内容…" value={search} onChange={setSearch}/>}
  actions={<Button label="添加记忆" size="sm" variant="secondary" icon={<Icon name="plus" size="sm"/>} onClick={()=>setCreating(true)}/>}/>
  {list.isError&&<ErrorText error={list.error}/>}
  {list.isPending?<LoadingRows kind="compact"/>:!items.length?<Empty page icon="bulb" title="还没有记忆" description="开启 Hermes 记忆 Provider 后，对话中的长期信息会自动出现在这里。"/>:
   <div className="memory-list">{items.map(item=><ClickableCard key={item.id} label={item.title} className="memory-row" onClick={()=>setOpen(item)}>
    <div className="memory-row-head"><strong>{item.title}</strong><span className="memory-badges"><Badge label={TYPE_LABELS[item.type]}/>
     {item.freshness!=='verified'&&<Badge variant={item.freshness==='needs_review'?'error':'info'} label={FRESHNESS_LABELS[item.freshness]??item.freshness}/>}
     {item.normativeForce!=='none'&&<Badge variant="warning" label={FORCE_LABELS[item.normativeForce]}/>}{item.status!=='active'&&<Badge label={{retired:'已结束',withdrawn:'已归档',disputed:'有争议'}[item.status]??item.status}/>}</span></div>
    <p className="muted small">{item.excerpt}</p><p className="muted small">{fmt(item.updatedAt)}</p>
   </ClickableCard>)}</div>}
  {list.hasNextPage&&<Button label="加载更多" variant="secondary" size="sm" isLoading={list.isFetchingNextPage} onClick={()=>void list.fetchNextPage()}/>}
  {open&&<MemoryEntryPanel id={open.id} withdrawn={open.status==='withdrawn'} listRevision={open.stateRevision} onClose={()=>setOpen(null)}/>}
  {creating&&<CreateMemoryDialog onClose={()=>setCreating(false)}/>}
 </>;
}

function CreateMemoryDialog({onClose}:{onClose:()=>void}){
 const client=useQueryClient();
 const [type,setType]=useState<MemoryType>('preference'),[force,setForce]=useState<NormativeForce>('none'),[title,setTitle]=useState(''),[content,setContent]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 const save=async()=>{setBusy(true);setError(null);try{await createMemory({type,title,content,normativeForce:force});await client.invalidateQueries({queryKey:['memory-list']});onClose();}catch(e){setError(e);}finally{setBusy(false);}};
 return <Dialog isOpen onOpenChange={o=>{if(!o&&!busy)onClose();}} purpose="form" width={520} padding={4} aria-label="添加记忆">
  <div className="memory-edit"><h2>添加记忆</h2>
   <Selector label="类型" value={type} onChange={v=>setType(v as MemoryType)} options={(Object.keys(TYPE_LABELS) as MemoryType[]).map(t=>({value:t,label:TYPE_LABELS[t]}))}/>
   <TextInput label="标题" value={title} onChange={setTitle} width="100%"/>
   <TextArea label="内容" description="写成一句完整、独立可读的话，例如“在 Recalloom 项目中使用 pnpm 而不是 npm”。" value={content} onChange={setContent} width="100%"/>
   <Selector label="约束力" value={force} onChange={v=>setForce(v as NormativeForce)} options={(Object.keys(FORCE_LABELS) as NormativeForce[]).map(f=>({value:f,label:FORCE_LABELS[f]}))}/>
   {error!==null&&<ErrorText error={error}/>}
   <div className="memory-actions"><Button label="保存" variant="primary" isDisabled={busy||!title.trim()||!content.trim()} isLoading={busy} onClick={()=>void save()}/><Button label="取消" isDisabled={busy} onClick={onClose}/></div>
  </div>
 </Dialog>;
}

function ScenesView(){
 const client=useQueryClient(),{confirm,confirmation}=useConfirmDialog();
 const [status,setStatus]=useState('active'),[error,setError]=useState<unknown>(null),[selected,setSelected]=useState<string|null>(null),[creating,setCreating]=useState(false);
 const scenes=useQuery({queryKey:['memory-scenes',status],queryFn:()=>sceneList(status)});
 const act=async(work:()=>Promise<unknown>)=>{setError(null);try{await work();await client.invalidateQueries({queryKey:['memory-scenes']});}catch(e){setError(e);}};
 return <>{confirmation}
  <div className="memory-actions"><Selector label="状态" isLabelHidden size="sm" variant="secondary" value={status} onChange={setStatus}
   options={[{value:'active',label:'活跃'},{value:'dormant',label:'休眠'},{value:'archived',label:'已归档'},{value:'all',label:'全部'}]}/><Button label="创建场景" size="sm" variant="primary" onClick={()=>setCreating(true)}/></div>
  {creating&&<SceneCreateDialog onClose={()=>setCreating(false)} onSaved={async id=>{setCreating(false);setSelected(id);await client.invalidateQueries({queryKey:['memory-scenes']});}}/>}
  {selected&&<SceneDetailDialog id={selected} onClose={()=>setSelected(null)}/>}
  {error!==null&&<ErrorText error={error}/>}{scenes.isError&&<ErrorText error={scenes.error}/>}
  {scenes.isPending?<LoadingRows kind="compact"/>:!scenes.data?.items.length?<Empty page icon="bulb" title="没有场景" description="主动创建场景，或由 Agent 在对话中识别长期项目和目标。"/>:
   <div className="memory-list">{scenes.data.items.map((s:Scene)=><div key={s.id} className="memory-scene">
    <div className="memory-row-head"><strong>{s.name}</strong><span className="memory-badges"><Badge label={s.kind==='goal'?'目标':'场景'}/>
     {s.goalStatus&&<Badge label={{proposed:'提议',active:'进行中',paused:'暂停',completed:'已完成',cancelled:'已取消'}[s.goalStatus]??s.goalStatus}/>}<span className="muted small">{s.memories??0} 条记忆</span></span></div>
    {s.description&&<p className="small">{s.description}</p>}
    {!!s.aliases?.length&&<p className="muted small">别名：{s.aliases.join('、')}</p>}
    {s.checkpoint?.approval&&<p className="small">已批准：{s.checkpoint.approval.text}</p>}
    {s.checkpoint?.verified.map((v,i)=><p key={'v'+i} className="small">已验证：{v.text}</p>)}
    {s.checkpoint?.next.map((n,i)=><p key={'n'+i} className="small">{n.status==='confirmed'?'下一步：':'建议：'}{n.text}</p>)}
    <div className="memory-actions">
     <Button size="sm" variant="secondary" label="管理" onClick={()=>setSelected(s.id)}/>
     {s.kind==='goal'&&s.goalStatus!=='completed'&&<Button size="sm" variant="secondary" label="标记完成" onClick={()=>void act(()=>updateScene(s.id,{expectedStateRevision:s.stateRevision,goalStatus:'completed'}))}/>}
     <Button size="sm" variant="secondary" label={s.status==='archived'?'恢复':'归档'} onClick={()=>void act(()=>editScene(s.id,{expectedStateRevision:s.stateRevision,...(s.status==='archived'&&s.archivedFrom?{restore:true as const}:{status:s.status==='archived'?'active':'archived'})}))}/>
     <Button size="sm" variant="destructive" label="永久删除" onClick={()=>void act(async()=>{
      const preview=await forgetScene(s.id,s.stateRevision,true);
      if(await confirm({title:'永久删除这个场景？',destructive:true,actionLabel:'永久删除',description:'场景及检查点会被删除，保留 '+preview.memberMemoriesKept+' 条成员记忆。'}))
       await forgetScene(s.id,s.stateRevision,false,preview.previewToken);})}/>
    </div>
   </div>)}</div>}
 </>;
}

function StatusView(){
 const client=useQueryClient(),{confirm,confirmation}=useConfirmDialog();
 const d=useQuery({queryKey:['memory-diagnostics'],queryFn:diagnostics,refetchInterval:30000});
 const [file,setFile]=useState<File|null>(null),[message,setMessage]=useState(''),[error,setError]=useState<unknown>(null),[busy,setBusy]=useState(false);
 const restore=async()=>{
  if(!file)return;setBusy(true);setError(null);setMessage('');
  try{
   const bundle=JSON.parse(await file.text());
   const preview=await importSnapshot(bundle,true);
   if(preview.conflictCount){setMessage(`有 ${preview.conflictCount} 处冲突，未导入。`);return;}
   const ok=await confirm({title:'导入记忆备份？',actionLabel:'导入',description:`将导入 ${preview.entries} 条记忆和 ${preview.sources} 条证据；${preview.skippedIdentical} 条已存在被跳过，`+
    `${preview.skippedForgotten.entries} 条已遗忘的记忆不会恢复。`});
   if(!ok)return;
   await importSnapshot(bundle,false);setMessage('导入完成，向量索引会在后台重建。');await client.invalidateQueries();
  }catch(e){setError(e);}finally{setBusy(false);}
 };
 const n=(r?:Record<string,number>,k?:string)=>k?r?.[k]??0:Object.values(r??{}).reduce((a,b)=>a+b,0);
 const x=d.data;
 return <>{confirmation}
  {d.isError&&<ErrorText error={d.error}/>}
  {x&&<div className="memory-stats">
   <div><span className="muted small">当前记忆</span><strong>{n(x.entries,'active')}</strong><span className="muted small">历史 {n(x.entries,'retired')} · 归档 {n(x.entries,'withdrawn')}</span></div>
   <div><span className="muted small">约束</span><strong>{n(x.constraints)}</strong><span className="muted small">禁止 {n(x.constraints,'must_not')}</span></div>
   <div><span className="muted small">待归纳消息</span><strong>{x.curation.unprocessedMessages}</strong><span className="muted small">最近提交 {x.curation.lastCommit?fmt(x.curation.lastCommit):'—'}</span></div>
   <div><span className="muted small">暂缓判断</span><strong>{n(x.curation.deferred,'open')}</strong><span className="muted small">会自动复评或放弃，无需处理</span></div>
   <div><span className="muted small">向量索引</span><strong>{x.index.bound?n(x.index.jobs,'pending')+n(x.index.jobs,'retry')+' 待处理':'未绑定'}</strong><span className="muted small">失败 {n(x.index.jobs,'failed')} · 待回收 {x.index.garbage}</span></div>
   <div><span className="muted small">授权客户端</span><strong>{x.grants}</strong><span className="muted small">在设置中管理</span></div>
  </div>}
  {x&&!x.index.bound&&<Banner status="info" container="section" title="未配置记忆向量索引" description="记忆仍可读写，召回会退化为字面匹配。部署时绑定 MEMORY_VECTORIZE 即可启用语义召回。"/>}
  {x?.index.recentFailures.length?<Banner status="warning" container="section" title="索引最近出现错误" description={x.index.recentFailures[0]!.error}/>:null}
  <h3>备份</h3>
  <p className="muted small">记忆备份独立于知识库备份。它包含个人记忆正文，请妥善保存。</p>
  <div className="memory-actions"><Button label="下载记忆备份" variant="secondary" icon={<Icon name="backup" size="sm"/>} onClick={()=>{window.location.href='/api/memory/snapshot';}}/></div>
  <FileInput label="从备份恢复" accept="application/json,.json" value={file} onChange={f=>setFile(Array.isArray(f)?f[0]??null:f)} isDisabled={busy}/>
  <div className="memory-actions"><Button label="预览并导入" variant="secondary" isDisabled={!file||busy} isLoading={busy} onClick={()=>void restore()}/></div>
  {message&&<p className="small" role="status">{message}</p>}{error!==null&&<ErrorText error={error}/>}
 </>;
}

function SceneCreateDialog({onClose,onSaved}:{onClose:()=>void;onSaved:(id:string)=>Promise<void>}){
 const [name,setName]=useState(''),[description,setDescription]=useState(''),[aliases,setAliases]=useState(''),[kind,setKind]=useState<'persistent'|'goal'>('persistent'),[busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 const save=async()=>{setBusy(true);setError(null);try{const x=await createScene({name,description,kind,aliases:aliases.split(/[\n,，、]/).map(s=>s.trim()).filter(Boolean)});await onSaved(x.id);}catch(e){setError(e);}finally{setBusy(false);}};
 return <Dialog isOpen onOpenChange={v=>{if(!v&&!busy)onClose();}} purpose="form" width={520} padding={4} aria-label="创建场景">
  <div className="memory-edit"><h2>创建场景</h2>
   <Selector label="类型" value={kind} onChange={v=>setKind(v as typeof kind)} options={[{value:'persistent',label:'长期场景'},{value:'goal',label:'目标'}]}/>
   <TextInput label="名称" value={name} onChange={setName} width="100%"/>
   <TextArea label="描述" value={description} onChange={setDescription} width="100%"/>
   <TextInput label="别名（用顿号或逗号分隔）" value={aliases} onChange={setAliases} width="100%"/>
   {error!==null&&<ErrorText error={error}/>}
   <div className="memory-actions"><Button label="创建" variant="primary" isDisabled={busy||!name.trim()} isLoading={busy} onClick={()=>void save()}/><Button label="取消" isDisabled={busy} onClick={onClose}/></div>
  </div>
 </Dialog>;
}
function SceneDetailDialog({id,onClose}:{id:string;onClose:()=>void}){
 const client=useQueryClient(),detail=useQuery({queryKey:['memory-scene',id],queryFn:()=>readScene(id)}),s=detail.data;
 const [name,setName]=useState(''),[description,setDescription]=useState(''),[aliases,setAliases]=useState(''),[member,setMember]=useState(''),[resourceIds,setResourceIds]=useState(''),[reported,setReported]=useState(''),[next,setNext]=useState(''),[status,setStatus]=useState('active');
 const [error,setError]=useState<unknown>(null),[busy,setBusy]=useState(false);
 const [historyOpen,setHistoryOpen]=useState(false),[historyStream,setHistoryStream]=useState<'scene'|'checkpoint'>('scene'),[historyBefore,setHistoryBefore]=useState<number|undefined>();
 const history=useQuery({queryKey:['memory-scene-history',id,historyStream,historyBefore],queryFn:()=>readSceneHistory(id,historyStream,historyBefore),enabled:historyOpen});
 useEffect(()=>{if(s){setName(s.name);setDescription(s.description);setAliases((s.aliases??[]).join('、'));setStatus(s.status);setResourceIds((s.checkpoint?.resourceRefs??[]).filter(v=>v.startsWith('record:')).map(v=>v.slice(7)).join('\n'));setReported((s.checkpoint?.reported??[]).map(n=>n.text).join('\n'));setNext((s.checkpoint?.next??[]).filter(n=>n.status==='proposed').map(n=>n.text).join('\n'));}},[s]);
 const act=async(work:()=>Promise<unknown>)=>{setBusy(true);setError(null);try{await work();await Promise.all([client.invalidateQueries({queryKey:['memory-scene',id]}),client.invalidateQueries({queryKey:['memory-scenes']}),client.invalidateQueries({queryKey:['memory-scene-history',id]})]);}catch(e){setError(e);}finally{setBusy(false);}};
 const patch=(fields:Parameters<typeof editCheckpoint>[1])=>editCheckpoint(id,fields);
 const base=()=>({expectedStateRevision:s!.stateRevision,expectedCheckpointRevision:s!.checkpoint?.stateRevision??null});
 return <Dialog isOpen onOpenChange={v=>{if(!v&&!busy)onClose();}} purpose="form" width={640} padding={4} aria-label="场景管理">
  <div className="memory-edit"><h2>场景管理</h2>
   {detail.isPending&&<LoadingRows kind="compact"/>}{detail.isError&&<ErrorText error={detail.error}/>}
   {s&&<>
    <TextInput label="名称" value={name} onChange={setName} width="100%"/>
    <TextArea label="描述" value={description} onChange={setDescription} width="100%"/>
   <TextInput label="别名（用顿号或逗号分隔）" value={aliases} onChange={setAliases} width="100%"/>
    <Selector label="生命周期" value={status} onChange={setStatus} options={[{value:'active',label:'活跃'},{value:'dormant',label:'休眠'},{value:'archived',label:'归档'}]}/>
    <Button label="保存属性" variant="primary" isDisabled={busy||!name.trim()} onClick={()=>void act(()=>editScene(id,{expectedStateRevision:s.stateRevision,name,description,aliases:aliases.split(/[\n,，、]/).map(s=>s.trim()).filter(Boolean),status}))}/>
    <h3>成员记忆</h3>
    {(s.members??[]).map(m=><div className="memory-row-head" key={m.id}><span>{m.title} · {TYPE_LABELS[m.type]}</span><Button label="移除" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>editSceneMembers(id,{expectedStateRevision:s.stateRevision,mode:'remove',entryIds:[m.id]}))}/></div>)}
    <TextInput label="添加成员（完整记忆 ID）" value={member} onChange={setMember} width="100%"/>
    <Button label="添加" size="sm" isDisabled={busy||s.status==='archived'||!member.trim()} onClick={()=>void act(async()=>{await editSceneMembers(id,{expectedStateRevision:s.stateRevision,mode:'add',entryIds:[member.trim()]});setMember('');})}/>
    <h3>检查点</h3>
    {s.checkpoint?.approval&&<div className="memory-row-head"><span>既有批准：{s.checkpoint.approval.text}</span><Button label="清除" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),approval:null}))}/></div>}
    {s.checkpoint?.verified.map((v,i)=><div className="memory-row-head" key={'v'+i}><span>已验证：{v.text}</span><Button label="移除" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),verified:s.checkpoint!.verified.filter((_,j)=>j!==i)}))}/></div>)}
    {s.checkpoint?.next.filter(n=>n.status==='confirmed').map((n,i)=><div className="memory-row-head" key={'c'+i}><span>用户确认的下一步：{n.text}</span><Button label="移除" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),next:s.checkpoint!.next.filter(x=>x!==n)}))}/></div>)}
    <TextArea label="Agent 报告的进展（未验证，每行一项）" value={reported} onChange={setReported} width="100%"/>
    <Button label="保存报告进展" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),reported:reported.split('\n').map(t=>t.trim()).filter(Boolean).map(text=>s.checkpoint?.reported?.find(n=>n.text===text)??({text,sourceIds:[]}))}))}/>
    <TextArea label="建议的下一步（每行一项）" value={next} onChange={setNext} width="100%"/>
    <Button label="保存建议" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),next:[...(s.checkpoint?.next??[]).filter(n=>n.status==='confirmed'),...next.split('\n').map(t=>t.trim()).filter(Boolean).map(text=>s.checkpoint?.next.find(n=>n.status==='proposed'&&n.text===text)??({text,sourceIds:[],status:'proposed' as const}))]}))}/>
    {(s.checkpoint?.constraintRefs.length??0)>0&&<Button label="清除约束引用" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),constraintRefs:[]}))}/>}
    <h3>关联知识库记录</h3>
    <TextArea label="完整记录 ID（每行一个）" value={resourceIds} onChange={setResourceIds} width="100%"/>
    <Button label="保存知识库关联" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),resourceRecordIds:resourceIds.split('\n').map(v=>v.trim()).filter(Boolean)}))}/>
    {(s.checkpoint?.resourceRefs??[]).filter(v=>!v.startsWith('record:')).map(v=><p key={v} className="muted small">旧资源引用：{v}</p>)}
    {(s.checkpoint?.resourceRefs.length??0)>0&&<Button label="清除资源引用" size="sm" isDisabled={busy||s.status==='archived'} onClick={()=>void act(()=>patch({...base(),resourceRefs:[]}))}/>}
    <h3>版本审计</h3>
    <Button label={historyOpen?'收起历史':'查看历史'} size="sm" onClick={()=>setHistoryOpen(!historyOpen)}/>
    {historyOpen&&<><Selector label="历史类型" value={historyStream} onChange={v=>{setHistoryStream(v as typeof historyStream);setHistoryBefore(undefined);}} options={[{value:'scene',label:'场景'},{value:'checkpoint',label:'检查点'}]}/><p className="muted small">保留最近 100 个版本的变更摘要，不保存旧正文。</p>{history.isPending&&<LoadingRows kind="compact"/>}{history.isError&&<ErrorText error={history.error}/>}{history.data?.items.map(h=><div key={h.revision}><strong>版本 {h.revision}</strong> · {h.recordedAt}<div className="small muted">{sceneHistorySummary(h.change)}</div></div>)}<div className="memory-actions"><Button label="最新" size="sm" isDisabled={!historyBefore} onClick={()=>setHistoryBefore(undefined)}/><Button label="更早" size="sm" isDisabled={!history.data?.nextBeforeRevision} onClick={()=>setHistoryBefore(history.data?.nextBeforeRevision??undefined)}/></div></>}
   </>}
   {error!==null&&<ErrorText error={error}/>}
   <Button label="关闭" isDisabled={busy} onClick={onClose}/>
  </div>
 </Dialog>;
}

function sceneHistorySummary(change:Record<string,number|string|null>){const names:Record<string,string>={baseline:'历史基线',status:'状态',goalStatus:'目标状态',nameChanged:'名称变更',descriptionChanged:'描述变更',aliasesChanged:'别名变更',externalRefChanged:'外部引用变更',statusChanged:'状态变更',goalStatusChanged:'目标状态变更',memberCount:'成员数',approvalChanged:'批准变更',verifiedChanged:'已验证进展变更',reportedChanged:'报告进展变更',nextChanged:'下一步变更',constraintChanged:'约束变更',resourceChanged:'资源变更',approvalPresent:'存在批准',verifiedCount:'已验证进展数',reportedCount:'报告进展数',nextCount:'下一步数',constraintCount:'约束数',resourceCount:'资源数'};return Object.entries(change).filter(([k,v])=>v!==null&&(!k.endsWith('Changed')||v===1)).map(([k,v])=>names[k]+(k.endsWith('Changed')||k==='baseline'?'':': '+v)).join(' · ');}
