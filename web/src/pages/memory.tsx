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
import {memoryList,createMemory,sceneList,updateScene,forgetScene,diagnostics,importSnapshot,TYPE_LABELS,FORCE_LABELS,FRESHNESS_LABELS,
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
 const [status,setStatus]=useState('active'),[error,setError]=useState<unknown>(null);
 const scenes=useQuery({queryKey:['memory-scenes',status],queryFn:()=>sceneList(status)});
 const act=async(work:()=>Promise<unknown>)=>{setError(null);try{await work();await client.invalidateQueries({queryKey:['memory-scenes']});}catch(e){setError(e);}};
 return <>{confirmation}
  <div className="memory-actions"><Selector label="状态" isLabelHidden size="sm" variant="secondary" value={status} onChange={setStatus}
   options={[{value:'active',label:'活跃'},{value:'dormant',label:'休眠'},{value:'archived',label:'已归档'},{value:'all',label:'全部'}]}/></div>
  {error!==null&&<ErrorText error={error}/>}{scenes.isError&&<ErrorText error={scenes.error}/>}
  {scenes.isPending?<LoadingRows kind="compact"/>:!scenes.data?.items.length?<Empty page icon="bulb" title="没有场景" description="对话中明确提到的项目和目标会自动成为场景。"/>:
   <div className="memory-list">{scenes.data.items.map((s:Scene)=><div key={s.id} className="memory-scene">
    <div className="memory-row-head"><strong>{s.name}</strong><span className="memory-badges"><Badge label={s.kind==='goal'?'目标':'场景'}/>
     {s.goalStatus&&<Badge label={{proposed:'提议',active:'进行中',paused:'暂停',completed:'已完成',cancelled:'已取消'}[s.goalStatus]??s.goalStatus}/>}<span className="muted small">{s.memories??0} 条记忆</span></span></div>
    {s.checkpoint?.approval&&<p className="small">已批准：{s.checkpoint.approval.text}</p>}
    {s.checkpoint?.verified.map((v,i)=><p key={'v'+i} className="small">已验证：{v.text}</p>)}
    {s.checkpoint?.next.map((n,i)=><p key={'n'+i} className="small">{n.status==='confirmed'?'下一步：':'建议：'}{n.text}</p>)}
    <div className="memory-actions">
     {s.kind==='goal'&&s.goalStatus!=='completed'&&<Button size="sm" variant="secondary" label="标记完成" onClick={()=>void act(()=>updateScene(s.id,{expectedStateRevision:s.stateRevision,goalStatus:'completed'}))}/>}
     <Button size="sm" variant="secondary" label={s.status==='archived'?'恢复':'归档'} onClick={()=>void act(()=>updateScene(s.id,{expectedStateRevision:s.stateRevision,status:s.status==='archived'?'active':'archived'}))}/>
     <Button size="sm" variant="destructive" label="永久删除" onClick={()=>void act(async()=>{
      if(await confirm({title:'永久删除这个场景？',destructive:true,actionLabel:'永久删除',description:'场景和它的检查点（可能引用对话内容）会被删除；其中的记忆保留。'}))
       await forgetScene(s.id,s.stateRevision);})}/>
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
