import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Drawer} from '@astryxdesign/core/Drawer';
import {Button} from '@astryxdesign/core/Button';
import {Badge} from '@astryxdesign/core/Badge';
import {Banner} from '@astryxdesign/core/Banner';
import {TextArea} from '@astryxdesign/core/TextArea';
import {TextInput} from '@astryxdesign/core/TextInput';
import {SegmentedControl,SegmentedControlItem} from '@astryxdesign/core/SegmentedControl';
import {ErrorText,fmt} from '../pages/shared';
import {useConfirmDialog} from '../confirm-dialog';
import {memoryEntry,memoryHistory,memoryEvidence,changeMemory,changeTrust,setWithdrawn,forgetMemory,validityText,TYPE_LABELS,FORCE_LABELS,DISPOSITION_LABELS,BASIS_LABELS,FRESHNESS_LABELS,type MemoryRevision} from './data';

type ChangeKind='correct'|'supersede'|'refine';
const CHANGE_HELP:Record<ChangeKind,string>={correct:'原内容一直是错的；旧版本保留为审计，不再作为历史事实。',supersede:'现实发生了变化；旧内容保留为曾经有效的历史。',refine:'说法更准确，现实没有变化。'};

const CHANGE_LABELS:Record<string,string>={create:'首次创建',correct:'纠错',supersede:'现实变化',refine:'认知细化',invalidate:'失效'};
const changeLabel=(r:MemoryRevision)=>r.snapshot?.trust==='confirm'?'所有者确认':r.snapshot?.trust==='review'?'标记复核':CHANGE_LABELS[r.changeKind]??r.changeKind;
// Revisions written before trust was recorded have no freshness: say so instead of guessing.
const revisionTrust=(r:MemoryRevision)=>r.snapshot?.freshness?FRESHNESS_LABELS[r.snapshot.freshness]??r.snapshot.freshness:'旧格式（未记录可信度）';
function EvidenceText({id,revision,sourceId}:{id:string;revision:number;sourceId:string}){
 const source=useQuery({queryKey:['memory-evidence',id,revision,sourceId],queryFn:({signal})=>memoryEvidence(id,revision,sourceId,signal),
  gcTime:0,staleTime:0,retry:false});
 if(source.isError)return <ErrorText error={source.error}/>;
 if(!source.data)return <p className="muted small" role="status">正在读取证据…</p>;
 const e=source.data;
 return <div className="memory-evidence-body">
  <p className="memory-evidence-text">{e.content}</p>
  <p className="muted small">{e.sourceKind==='manual'?'手动记录':e.sourceKind==='observation'?'观测来源':'对话来源'} · {fmt(e.observedAt??e.recordedAt)}{e.sequence!==null?' · 消息 '+e.sequence:''}{e.timeZone?' · '+e.timeZone:''}</p>
 </div>;
}
function EvidenceItem({id,revision,evidence}:{id:string;revision:number;evidence:MemoryRevision['evidence'][number]}){
 const [open,setOpen]=useState(false);
 return <div className="memory-evidence">
  <Button label={(open?'收起原始证据':'展开原始证据')+' · '+(BASIS_LABELS[evidence.basis]??evidence.basis)} size="sm" variant="secondary" width="100%"
   aria-expanded={open} onClick={()=>setOpen(!open)}/>
  {open&&<EvidenceText id={id} revision={revision} sourceId={evidence.id}/>}
 </div>;
}

/** One memory: current statement, validity, full audit history and owner actions. */
export function MemoryEntryPanel({id,withdrawn,listRevision,onClose}:{id:string;withdrawn:boolean;listRevision:number;onClose:()=>void}){
 const client=useQueryClient(),{confirm,confirmation}=useConfirmDialog();
 const entry=useQuery({queryKey:['memory-entry',id],queryFn:()=>memoryEntry(id),enabled:!withdrawn,retry:false});
 const history=useQuery({queryKey:['memory-history',id],queryFn:()=>memoryHistory(id),retry:false});
 const [editing,setEditing]=useState<ChangeKind|null>(null),[content,setContent]=useState(''),[reason,setReason]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[reviewNote,setReviewNote]=useState<string|null>(null);
 const refresh=async()=>{await Promise.all([client.invalidateQueries({queryKey:['memory-entry',id]}),client.invalidateQueries({queryKey:['memory-history',id]}),
  client.invalidateQueries({queryKey:['memory-list']}),client.invalidateQueries({queryKey:['memory-diagnostics']})]);};
 const run=async(work:()=>Promise<unknown>,close=false)=>{setBusy(true);setError(null);try{await work();await refresh();if(close)onClose();}catch(e){setError(e);}finally{setBusy(false);}};
 // A withdrawn memory is not readable through the entry endpoint and any cached copy predates
 // the withdrawal: show only its history and take the revision from the list row.
 const current=withdrawn?undefined:entry.data;
 // The entry endpoint hides withdrawn memories, so their revision comes from the list row.
 const revision=current?.state_revision??listRevision;
 return <Drawer isOpen onOpenChange={open=>{if(!open)onClose();}} label="记忆详情" side="end" width={560} padding={4} hasScrim>
  {confirmation}
  <div className="memory-panel">
   {current&&<>
    <h2>{current.title}</h2>
    <div className="memory-badges"><Badge label={TYPE_LABELS[current.type]}/>
     {current.freshness!=='verified'&&<Badge variant={current.freshness==='needs_review'?'error':'info'} label={FRESHNESS_LABELS[current.freshness]??current.freshness}/>}{current.normative_force!=='none'&&<Badge variant="warning" label={FORCE_LABELS[current.normative_force]}/>}
     {current.subject_id&&<Badge label={current.subject_id+(current.attribute_key?' / '+current.attribute_key:'')}/>}</div>
    <p className="memory-content">{current.content}</p>
    <p className="muted small">有效期：{validityText(current.time)} · 可信度：{FRESHNESS_LABELS[current.freshness]??current.freshness} · 最近确认：{current.last_verified_at?fmt(current.last_verified_at):'从未确认'} · 版本 {current.semantic_revision}</p>
    {current.freshness==='unverified'&&<Banner status="info" container="section" title="Agent 报告，未经确认"
     description="这条记忆来自 Agent 对工作的报告，没有用户或观测证据。召回时会标注为未验证。"/>}
   </>}
   {withdrawn&&<Banner status="info" container="section" title="已撤回" description="不会出现在任何召回中，可以恢复。"/>}
   {error!==null&&<ErrorText error={error}/>}
   {current&&!editing&&reviewNote===null&&<div className="memory-actions">
    {(['correct','supersede','refine'] as ChangeKind[]).map(kind=><Button key={kind} size="sm" variant="secondary" isDisabled={busy}
     label={{correct:'纠正',supersede:'已变化',refine:'细化'}[kind]} onClick={()=>{setEditing(kind);setContent(current.content);setReason('');}}/>)}
    {current.status==='active'&&current.freshness!=='verified'&&<Button size="sm" variant="secondary" isDisabled={busy} label="确认属实" onClick={()=>void run(async()=>{
     const ok=await confirm({title:'确认这条记忆？',actionLabel:'确认',
      description:'确认的是这条记忆当前的写法。如果内容是“Agent 报告……”，确认的是这份报告确实发生过；若要确认结果本身属实，请先用“细化”改写成事实陈述，再确认。'});
     if(ok)await changeTrust(id,{action:'confirm',expectedStateRevision:current.state_revision});
    })}/>}
    {current.status==='active'&&current.freshness!=='needs_review'&&<Button size="sm" variant="secondary" isDisabled={busy} label="标记复核" onClick={()=>setReviewNote('')}/>}
   </div>}
   {reviewNote!==null&&current&&<div className="memory-edit">
    <p className="muted small">标记后召回时会显示“待复核”，直到你再次确认或修改。</p>
    <TextInput label="复核原因" value={reviewNote} onChange={setReviewNote} width="100%"/>
    <div className="memory-actions"><Button label="标记" variant="primary" size="sm" isDisabled={busy||!reviewNote.trim()}
     onClick={()=>void run(async()=>{await changeTrust(id,{action:'review',expectedStateRevision:current.state_revision,note:reviewNote.trim()});setReviewNote(null);})}/>
     <Button label="取消" size="sm" isDisabled={busy} onClick={()=>setReviewNote(null)}/></div>
   </div>}
   {editing&&current&&<div className="memory-edit">
    <SegmentedControl label="修改方式" size="sm" value={editing} onChange={value=>setEditing(value as ChangeKind)}>
     <SegmentedControlItem value="correct" label="纠正"/><SegmentedControlItem value="supersede" label="已变化"/><SegmentedControlItem value="refine" label="细化"/>
    </SegmentedControl>
    <p className="muted small">{CHANGE_HELP[editing]}</p>
    <TextArea label="新的内容" value={content} onChange={setContent} width="100%"/>
    <TextInput label="原因" value={reason} onChange={setReason} width="100%"/>
    <div className="memory-actions"><Button label="保存" variant="primary" size="sm" isDisabled={busy||!content.trim()||!reason.trim()||content===current.content&&editing!=='refine'}
     onClick={()=>void run(async()=>{await changeMemory(id,{kind:editing,expectedStateRevision:current.state_revision,content,reason});setEditing(null);})}/>
     <Button label="取消" size="sm" isDisabled={busy} onClick={()=>setEditing(null)}/></div>
   </div>}
   <section className="memory-provenance" aria-label="形成依据">
    <h3>形成依据</h3>
    {history.isPending?<p className="muted small">正在读取形成依据…</p>:history.data&&(()=>{
     const initial=history.data.revisions.find(r=>r.changeKind==='create');
     return initial?<><p className="memory-reason">{initial.reason||'首次归纳时未记录形成原因。'}</p>
      <p className="muted small">首次记录 · {fmt(initial.recordedAt)} · {initial.evidence.length} 条来源</p></>:
      <p className="muted small">首次创建版本不在本次历史返回范围内。</p>;
    })()}
   </section>
   <h3>版本与证据</h3>
   {history.isError&&<ErrorText error={history.error}/>}
   <ol className="memory-history">{history.data?.revisions.map(r=><li key={r.semanticRevision}>
    <div className="memory-revision-head"><strong>R{r.semanticRevision} · {changeLabel(r)}</strong><span className="memory-badges">
     <Badge label={DISPOSITION_LABELS[r.disposition]??r.disposition}/><Badge variant={r.snapshot?.freshness==='verified'?'neutral':'info'} label={revisionTrust(r)}/></span></div>
    <span className="muted small">{fmt(r.recordedAt)} · {validityText(r.time)}</span>
    <p className="memory-content">{r.content}</p>
    {r.reason&&<p className="muted small">原因：{r.reason}</p>}
    <p className="muted small">关联证据（{r.evidence.length}）</p>
    {r.evidence.map(e=><EvidenceItem key={e.id} id={id} revision={r.semanticRevision} evidence={e}/>)}
   </li>)}</ol>
   {!!history.data?.events.length&&<p className="muted small">{history.data.events.map(e=>({withdraw:'撤回',restore:'恢复',forget:'遗忘'} as Record<string,string>)[e.kind]+' '+fmt(e.recordedAt)).join(' · ')}</p>}
   <div className="memory-actions memory-danger">
    <Button size="sm" variant="secondary" isDisabled={busy} label={withdrawn?'恢复':'撤回'}
     onClick={()=>void run(()=>setWithdrawn(id,!withdrawn,revision,withdrawn?'所有者恢复':'所有者撤回'),true)}/>
    <Button size="sm" variant="destructive" isDisabled={busy} label="永久遗忘" onClick={()=>void run(async()=>{
     const preview=await forgetMemory(id,revision,true);
     const ok=await confirm({title:'永久遗忘这条记忆？',destructive:true,actionLabel:'永久遗忘',
      description:`正文、全部历史和 ${preview.exclusiveSources} 条仅它使用的证据会被永久删除；${preview.sharedSourcesKept} 条被其他记忆引用的证据保留。已经发送给模型的上下文和外部备份无法撤回。`});
     if(ok){await forgetMemory(id,revision,false);await client.cancelQueries({queryKey:['memory-evidence',id]});client.removeQueries({queryKey:['memory-evidence',id]});}
    },true)}/>
   </div>
  </div>
 </Drawer>;
}
