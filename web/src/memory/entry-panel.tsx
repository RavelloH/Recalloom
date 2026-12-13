import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Drawer} from '@astryxdesign/core/Drawer';
import {Button} from '@astryxdesign/core/Button';
import {Badge} from '@astryxdesign/core/Badge';
import {Banner} from '@astryxdesign/core/Banner';
import {TextArea} from '@astryxdesign/core/TextArea';
import {TextInput} from '@astryxdesign/core/TextInput';
import {Selector} from '@astryxdesign/core/Selector';
import {SegmentedControl,SegmentedControlItem} from '@astryxdesign/core/SegmentedControl';
import {ErrorText,fmt} from '../pages/shared';
import {useConfirmDialog} from '../confirm-dialog';
import {memoryEntry,memoryHistory,memoryEvidence,changeMemory,editMemory,changeTrust,setWithdrawn,forgetMemory,validityText,TYPE_LABELS,FORCE_LABELS,DISPOSITION_LABELS,BASIS_LABELS,FRESHNESS_LABELS,CORE_LABELS,type CorePolicy,type MemoryType,type NormativeForce,type MemoryRevision} from './data';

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
 const entry=useQuery({queryKey:['memory-entry',id],queryFn:()=>memoryEntry(id),retry:false});
 const history=useQuery({queryKey:['memory-history',id],queryFn:()=>memoryHistory(id),retry:false});
 const [editing,setEditing]=useState<ChangeKind|null>(null),[content,setContent]=useState(''),[reason,setReason]=useState('');
 const [properties,setProperties]=useState<{type:MemoryType;normativeForce:NormativeForce;corePolicy:CorePolicy}|null>(null);
 const [propertyReason,setPropertyReason]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[reviewNote,setReviewNote]=useState<string|null>(null);
 const refresh=async()=>{await Promise.all([client.invalidateQueries({queryKey:['memory-entry',id]}),client.invalidateQueries({queryKey:['memory-history',id]}),
  client.invalidateQueries({queryKey:['memory-list']}),client.invalidateQueries({queryKey:['memory-diagnostics']})]);};
 const run=async(work:()=>Promise<unknown>,close=false)=>{setBusy(true);setError(null);try{await work();await refresh();if(close)onClose();}catch(e){setError(e);}finally{setBusy(false);}};
 const current=entry.data;
 const revision=current?.state_revision??listRevision;
 return <Drawer isOpen onOpenChange={open=>{if(!open)onClose();}} label="记忆详情" side="end" width={560} padding={4} hasScrim>
  {confirmation}
  <div className="memory-panel">
   {current&&<>
    <h2>{current.title}</h2>
    <div className="memory-badges"><Badge label={TYPE_LABELS[current.type]}/>
     {current.freshness!=='verified'&&<Badge variant={current.freshness==='needs_review'?'error':'info'} label={FRESHNESS_LABELS[current.freshness]??current.freshness}/>}{current.normative_force!=='none'&&<Badge variant="warning" label={FORCE_LABELS[current.normative_force]}/>}
     {current.core_policy!=='none'&&<Badge label={CORE_LABELS[current.core_policy]}/>}{current.subject_id&&<Badge label={current.subject_id+(current.attribute_key?' / '+current.attribute_key:'')}/>}</div>
    <p className="memory-content">{current.content}</p>
    <p className="muted small">有效期：{validityText(current.time)} · 可信度：{FRESHNESS_LABELS[current.freshness]??current.freshness} · 最近确认：{current.last_verified_at?fmt(current.last_verified_at):'从未确认'} · 版本 {current.semantic_revision}</p>
    {current.freshness==='unverified'&&<p className="muted small">未经确认：这条记忆可能来自 Agent 的观察、报告、推断或外部资料，召回时会标注为未验证。</p>}
   </>}
   {withdrawn&&<Banner status="info" container="section" title="已归档" description={current?.assertionStatus===null?"旧记录的归档前状态未知，暂不可直接恢复。": "正文和历史保留，不参与自动召回；恢复后保留原事实状态。"}/>}
   {error!==null&&<ErrorText error={error}/>}
   {current&&!withdrawn&&!editing&&reviewNote===null&&!properties&&<Button label="编辑属性" size="sm" variant="secondary" isDisabled={busy} onClick={()=>{setProperties({type:current.type,normativeForce:current.normative_force,corePolicy:current.core_policy});setPropertyReason('');}}/>}
   {properties&&current&&!withdrawn&&<div className="memory-edit">
    <Selector label="类型" value={properties.type} onChange={v=>setProperties({...properties,type:v as MemoryType})} options={(Object.keys(TYPE_LABELS) as MemoryType[]).map(t=>({value:t,label:TYPE_LABELS[t]}))}/>
    <Selector label="约束力" value={properties.normativeForce} onChange={v=>setProperties({...properties,normativeForce:v as NormativeForce})} options={(Object.keys(FORCE_LABELS) as NormativeForce[]).filter(f=>current.freshness==='verified'||f==='none').map(f=>({value:f,label:FORCE_LABELS[f]}))}/>
    <Selector label="召回策略" value={properties.corePolicy} onChange={v=>setProperties({...properties,corePolicy:v as CorePolicy})} options={(Object.keys(CORE_LABELS) as CorePolicy[]).filter(p=>p!=='pinned'||current.freshness==='verified'&&current.status==='active').map(p=>({value:p,label:CORE_LABELS[p]}))}/>
    <TextInput label="修改原因" value={propertyReason} onChange={setPropertyReason} width="100%"/>
    <div className="memory-actions"><Button label="保存属性" size="sm" variant="primary" isDisabled={busy||!propertyReason.trim()} onClick={()=>void run(async()=>{await editMemory(id,{expectedStateRevision:current.state_revision,reason:propertyReason,changes:{type:properties.type,...(current.freshness==='verified'?{normativeForce:properties.normativeForce}:{}),corePolicy:properties.corePolicy}});setProperties(null);})}/><Button label="取消" size="sm" isDisabled={busy} onClick={()=>setProperties(null)}/></div>
   </div>}
   {current?.status==='active'&&!withdrawn&&!editing&&reviewNote===null&&!properties&&<div className="memory-actions">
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
   {!!history.data?.events.length&&<p className="muted small">{history.data.events.map(e=>({withdraw:'归档',restore:'恢复',forget:'遗忘'} as Record<string,string>)[e.kind]+' '+fmt(e.recordedAt)).join(' · ')}</p>}
   <div className="memory-actions memory-danger">
    <Button size="sm" variant="secondary" isDisabled={busy||withdrawn&&current?.assertionStatus===null} label={withdrawn?'恢复':'归档'}
     onClick={()=>void run(()=>setWithdrawn(id,!withdrawn,revision,withdrawn?'所有者恢复':'所有者归档'),true)}/>
    <Button size="sm" variant="destructive" isDisabled={busy} label="永久遗忘" onClick={()=>void run(async()=>{
     const preview=await forgetMemory(id,revision,true);
     const ok=await confirm({title:'永久遗忘这条记忆？',destructive:true,actionLabel:'永久遗忘',
      description:`正文、全部历史和 ${preview.exclusiveSources} 条仅它使用的证据会被永久删除；${preview.sharedSourcesKept} 条被其他记忆引用的证据保留；将清理 ${preview.affectedCheckpoints} 个检查点及 ${preview.sceneMemberships} 个场景关系。已经发送给模型的上下文和外部备份无法撤回。`});
     if(ok){await forgetMemory(id,revision,false,preview.previewToken);await client.cancelQueries({queryKey:['memory-evidence',id]});client.removeQueries({queryKey:['memory-evidence',id]});}
    },true)}/>
   </div>
  </div>
 </Drawer>;
}
