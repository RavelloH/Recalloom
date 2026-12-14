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
import {memoryEntry,memoryHistory,memoryEvidence,changeMemory,editMemory,changeTrust,setWithdrawn,forgetMemory,validityText,TYPE_LABELS,FORCE_LABELS,DISPOSITION_LABELS,BASIS_LABELS,FRESHNESS_LABELS,CORE_LABELS,restructureMemory,editIdentity,repairArchive,readLineage,evidenceCandidates,confirmEvidence,requestId,type IdentityInput,type RestructureInput,type MemoryEntry,type CorePolicy,type MemoryType,type NormativeForce,type MemoryRevision} from './data';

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
 const [restructuring,setRestructuring]=useState(false),[identityEditing,setIdentityEditing]=useState(false);
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[reviewNote,setReviewNote]=useState<string|null>(null);
 const [lineageOpen,setLineageOpen]=useState(false),[lineageDirection,setLineageDirection]=useState<'origins'|'derived'>('origins'),[lineageAfter,setLineageAfter]=useState<string|undefined>();
 const [evidenceOpen,setEvidenceOpen]=useState(false);
 const lineage=useQuery({queryKey:['memory-lineage',id,lineageDirection,lineageAfter],queryFn:()=>readLineage(id,lineageDirection,lineageAfter),enabled:lineageOpen,retry:false});
 const candidates=useQuery({queryKey:['memory-evidence-candidates',id],queryFn:()=>evidenceCandidates(id),enabled:evidenceOpen&&!withdrawn,retry:false});
 const refresh=async()=>{await Promise.all([client.invalidateQueries({queryKey:['memory-entry',id]}),client.invalidateQueries({queryKey:['memory-history',id]}),
  client.invalidateQueries({queryKey:['memory-list']}),client.invalidateQueries({queryKey:['memory-diagnostics']}),client.invalidateQueries({queryKey:['memory-lineage']}),client.invalidateQueries({queryKey:['memory-evidence-candidates',id]})]);};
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
     {current.origin==='derived'&&<Badge label="派生记忆"/>}{current.core_policy!=='none'&&<Badge label={CORE_LABELS[current.core_policy]}/>}{current.subject_id&&<Badge label={current.subject_id+(current.attribute_key?' / '+current.attribute_key:'')+(current.qualifier_key?' / '+current.qualifier_key:'')}/>}</div>
    <p className="memory-content">{current.content}</p>
    <p className="muted small">有效期：{validityText(current.time)} · 可信度：{FRESHNESS_LABELS[current.freshness]??current.freshness} · 最近确认：{current.last_verified_at?fmt(current.last_verified_at):'从未确认'} · 版本 {current.semantic_revision}</p>
    {current.freshness==='unverified'&&<p className="muted small">未经确认：这条记忆可能来自 Agent 的观察、报告、推断或外部资料，召回时会标注为未验证。</p>}
   </>}
   {withdrawn&&<Banner status="info" container="section" title="已归档" description={current?.assertionStatus===null?"旧记录的归档前状态未知，暂不可直接恢复。": "正文和历史保留，不参与自动召回；恢复后保留原事实状态。"}/>}
   {error!==null&&<ErrorText error={error}/>}
   {current?.status==='active'&&!withdrawn&&!editing&&reviewNote===null&&!properties&&!restructuring&&!identityEditing&&!identityEditing&&current.normative_force==='none'&&current.core_policy!=='pinned'&&current.type!=='constraint'&&<Button label="编辑身份键" size="sm" variant="secondary" isDisabled={busy} onClick={()=>setIdentityEditing(true)}/>}
   {identityEditing&&current&&<IdentityEditor current={current} onCancel={()=>setIdentityEditing(false)} onComplete={async()=>{await refresh();setIdentityEditing(false);}}/>}
   {current?.status==='active'&&!withdrawn&&!editing&&reviewNote===null&&!properties&&!restructuring&&!identityEditing&&!identityEditing&&current.cardinality!=='single'&&current.normative_force==='none'&&current.core_policy!=='pinned'&&current.type!=='constraint'&&<Button label="合并 / 拆分" size="sm" variant="secondary" isDisabled={busy} onClick={()=>setRestructuring(true)}/>}
   {restructuring&&current&&<RestructureEditor current={current} onCancel={()=>setRestructuring(false)} onComplete={async()=>{await refresh();await client.invalidateQueries({queryKey:['memory-scenes']});onClose();}}/>}
   {current&&!withdrawn&&!editing&&reviewNote===null&&!properties&&!restructuring&&!identityEditing&&<Button label="编辑属性" size="sm" variant="secondary" isDisabled={busy} onClick={()=>{setProperties({type:current.type,normativeForce:current.normative_force,corePolicy:current.core_policy});setPropertyReason('');}}/>}
   {properties&&current&&!withdrawn&&<div className="memory-edit">
    <Selector label="类型" value={properties.type} onChange={v=>setProperties({...properties,type:v as MemoryType})} options={(Object.keys(TYPE_LABELS) as MemoryType[]).map(t=>({value:t,label:TYPE_LABELS[t]}))}/>
    <Selector label="约束力" value={properties.normativeForce} onChange={v=>setProperties({...properties,normativeForce:v as NormativeForce})} options={(Object.keys(FORCE_LABELS) as NormativeForce[]).filter(f=>current.freshness==='verified'||f==='none').map(f=>({value:f,label:FORCE_LABELS[f]}))}/>
    <Selector label="召回策略" value={properties.corePolicy} onChange={v=>setProperties({...properties,corePolicy:v as CorePolicy})} options={(Object.keys(CORE_LABELS) as CorePolicy[]).filter(p=>p!=='pinned'||current.freshness==='verified'&&current.status==='active').map(p=>({value:p,label:CORE_LABELS[p]}))}/>
    <TextInput label="修改原因" value={propertyReason} onChange={setPropertyReason} width="100%"/>
    <div className="memory-actions"><Button label="保存属性" size="sm" variant="primary" isDisabled={busy||!propertyReason.trim()} onClick={()=>void run(async()=>{await editMemory(id,{expectedStateRevision:current.state_revision,reason:propertyReason,changes:{type:properties.type,...(current.freshness==='verified'?{normativeForce:properties.normativeForce}:{}),corePolicy:properties.corePolicy}});setProperties(null);})}/><Button label="取消" size="sm" isDisabled={busy} onClick={()=>setProperties(null)}/></div>
   </div>}
   {current?.status==='active'&&!withdrawn&&!editing&&reviewNote===null&&!properties&&!restructuring&&!identityEditing&&<div className="memory-actions">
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
   <h3>派生关系</h3>
   <Button label={lineageOpen?'收起派生关系':'查询派生关系'} size="sm" onClick={()=>setLineageOpen(!lineageOpen)}/>
   {lineageOpen&&<><Selector label="方向" value={lineageDirection} onChange={v=>{setLineageDirection(v as typeof lineageDirection);setLineageAfter(undefined);}} options={[{value:'origins',label:'原始记忆'},{value:'derived',label:'直接派生记忆'}]}/>{lineage.isPending&&<p className="muted small">正在读取…</p>}{lineage.isError&&<ErrorText error={lineage.error}/>}{lineage.data?.items.map(l=><p key={l.id} className="small">{l.missing?'原条目已不存在':l.title} · {l.status??'missing'} · 来源版本 {l.originalRevision}<br/>{l.id}</p>)}{lineage.data?.items.length===0&&<p className="muted small">无直接关系。</p>}<div className="memory-actions"><Button label="首页" size="sm" isDisabled={!lineageAfter} onClick={()=>setLineageAfter(undefined)}/><Button label="下一页" size="sm" isDisabled={!lineage.data?.nextAfterId} onClick={()=>setLineageAfter(lineage.data?.nextAfterId??undefined)}/></div></>}
   {current?.status==='disputed'&&!withdrawn&&<><h3>争议解决</h3><p className="muted small">只有新入库且与原正文完全匹配的用户证据可恢复为当前有效事实，仍会检查身份与历史冲突。</p><Button label={evidenceOpen?'收起候选证据':'查找匹配证据'} size="sm" onClick={()=>setEvidenceOpen(!evidenceOpen)}/>{evidenceOpen&&<>{candidates.isPending&&<p className="muted small">正在查询…</p>}{candidates.isError&&<ErrorText error={candidates.error}/>}{candidates.data?.items.length===0&&<p className="muted small">暂无新的精确匹配证据。</p>}{candidates.data?.items.map(c=><div className="memory-row-head" key={c.id}><span className="small">{BASIS_LABELS[c.basis]??c.basis} · {fmt(c.observedAt??c.recordedAt)}</span><Button label="确认并解决争议" size="sm" isDisabled={busy} onClick={()=>void run(async()=>{if(await confirm({title:'确认这条记忆并解决争议？',description:'将引用匹配的用户证据，将条目恢复为当前有效事实；发生身份或时间冲突时拒绝。',actionLabel:'确认'})){await confirmEvidence(id,{requestId:requestId(),expectedStateRevision:candidates.data!.expectedStateRevision,sourceId:c.id,reason:'使用匹配用户证据解决争议',resolveDispute:true});setEvidenceOpen(false);}})}/></div>)}</>}</>}
   <h3>版本与证据</h3>
   {history.isError&&<ErrorText error={history.error}/>}
   <ol className="memory-history">{history.data?.revisions.map(r=><li key={r.semanticRevision}>
    <div className="memory-revision-head"><strong>R{r.semanticRevision} · {changeLabel(r)}</strong><span className="memory-badges">
     <Badge label={DISPOSITION_LABELS[r.disposition]??r.disposition}/><Badge variant={r.snapshot?.freshness==='verified'?'neutral':'info'} label={revisionTrust(r)}/></span></div>
    <span className="muted small">{fmt(r.recordedAt)} · {validityText(r.time)}</span>
    <p className="memory-content">{r.content}</p>
    {r.reason&&<p className="muted small">原因：{r.reason}</p>}
    {!!r.snapshot?.derivedFrom?.length&&<p className="muted small">派生来源：{r.snapshot.derivedFrom.map(o=>o.id+'@'+o.semanticRevision).join('、')}</p>}
    <p className="muted small">关联证据（{r.evidence.length}）</p>
    {r.evidence.map(e=><EvidenceItem key={e.id} id={id} revision={r.semanticRevision} evidence={e}/>)}
   </li>)}</ol>
   {!!history.data?.events.length&&<p className="muted small">{history.data.events.map(e=>({withdraw:'归档',restore:'恢复',forget:'遗忘'} as Record<string,string>)[e.kind]+' '+fmt(e.recordedAt)).join(' · ')}</p>}
   <div className="memory-actions memory-danger">
    {withdrawn&&current?.assertionStatus===null&&<Button label="修复并恢复为待复核" size="sm" variant="secondary" isDisabled={busy} onClick={()=>void run(async()=>{if(await confirm({title:'恢复旧归档为有争议状态？',description:'原状态无法可靠确定。保留正文、证据和历史，取消规范力及固定核心，不将其恢复为当前有效事实。',actionLabel:'恢复待复核'}))await repairArchive(id,{requestId:requestId(),expectedStateRevision:current.state_revision,reason:'旧归档原状态不明，恢复待复核'});},true)}/>}
    <Button size="sm" variant="secondary" isDisabled={busy||withdrawn&&current?.assertionStatus===null} label={withdrawn?'恢复':'归档'}
     onClick={()=>void run(()=>setWithdrawn(id,!withdrawn,revision,withdrawn?'所有者恢复':'所有者归档'),true)}/>
    <Button size="sm" variant="destructive" isDisabled={busy} label="永久遗忘" onClick={()=>void run(async()=>{
     const preview=await forgetMemory(id,revision,true);
     const ok=await confirm({title:'永久遗忘这条记忆？',destructive:true,actionLabel:'永久遗忘',
      description:`正文、全部历史和 ${preview.exclusiveSources} 条仅它使用的证据会被永久删除；${preview.sharedSourcesKept} 条被其他记忆引用的证据保留；将清理 ${preview.affectedCheckpoints} 个检查点及 ${preview.sceneMemberships} 个场景关系。保留 ${preview.directDerivedEntriesKept} 条直接派生记忆，需要单独检查。已经发送给模型的上下文和外部备份无法撤回。`});
     if(ok){await forgetMemory(id,revision,false,preview.previewToken);await client.cancelQueries({queryKey:['memory-evidence',id]});client.removeQueries({queryKey:['memory-evidence',id]});}
    },true)}/>
   </div>
  </div>
 </Drawer>;
}

function RestructureEditor({current,onCancel,onComplete}:{current:MemoryEntry;onCancel:()=>void;onComplete:()=>Promise<void>}){
 const {confirm,confirmation}=useConfirmDialog();
 const [mode,setMode]=useState<'merge'|'split'>('merge'),[otherIds,setOtherIds]=useState(''),[reason,setReason]=useState('');
 const [outputs,setOutputs]=useState<RestructureInput['outputs']>([{type:current.type,title:current.title,content:current.content}]);
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 const [pending,setPending]=useState<RestructureInput|null>(null);
 const setKind=(m:'merge'|'split')=>{setMode(m);setOutputs(m==='merge'?[{type:current.type,title:current.title,content:current.content}]:[{type:current.type,title:current.title+' · 1',content:current.content},{type:current.type,title:current.title+' · 2',content:''}]);setPending(null);};
 const change=(i:number,patch:Partial<RestructureInput['outputs'][number]>)=>{setOutputs(v=>v.map((o,j)=>j===i?{...o,...patch}:o));setPending(null);};
 const submit=async()=>{
  setBusy(true);setError(null);
  try{
   let input=pending;
   if(!input){
    const ids=mode==='merge'?[...new Set(otherIds.split(/[\s,，、]+/).filter(Boolean))]:[];
    if(ids.includes(current.id)||ids.length>4||mode==='merge'&&!ids.length)throw new Error('合并需要 1–4 个其他记忆的完整 ID。');
    const others=await Promise.all(ids.map(id=>memoryEntry(id)));
    const draft:RestructureInput={requestId:requestId(),mode,originals:[{id:current.id,expectedStateRevision:current.state_revision},...others.map(o=>({id:o.id,expectedStateRevision:o.state_revision}))],outputs,reason,dryRun:true};
    const preview=await restructureMemory(draft);
    if(!preview.previewToken)throw new Error('未返回整理预览。');
    const ok=await confirm({title:mode==='merge'?'确认合并记忆？':'确认拆分记忆？',actionLabel:'执行整理',description:'将归档 '+draft.originals.length+' 条原记忆（正文、时间轴和历史保留），新建 '+outputs.length+' 条未验证记忆，共享 '+preview.sourceReferences+' 条来源并关联 '+(preview.sceneIds?.length??0)+' 个场景。不会删除旧记忆，也不会自动继承权威、有效期或固定召回策略。'});
    if(!ok)return;
    input={...draft,dryRun:false,previewToken:preview.previewToken};setPending(input);
   }
   const result=await restructureMemory(input);
   if(!result.created?.length)throw new Error('未收到整理完成回执。');
   setPending(null);await onComplete();
  }catch(e){setError(e);}finally{setBusy(false);}
 };
 return <div className="memory-edit">
  {confirmation}
  <h3>合并 / 拆分记忆</h3>
  <p className="muted small">原条目将被归档而不是删除，结果为未验证派生条目。合并前请阅读其他条目的正文，明确填写合并结果；原始证据与有效期不会被改写。</p>
  <Selector label="整理方式" value={mode} onChange={v=>setKind(v as typeof mode)} options={[{value:'merge',label:'合并'},{value:'split',label:'拆分'}]}/>
  {mode==='merge'&&<TextArea label="其他记忆的完整 ID（每行一个）" value={otherIds} onChange={v=>{setOtherIds(v);setPending(null);}} width="100%"/>}
  {outputs.map((o,i)=><div className="memory-edit" key={i}>
   <strong>新记忆 {i+1}</strong>
   <Selector label="类型" value={o.type} onChange={v=>change(i,{type:v as MemoryType})} options={(Object.keys(TYPE_LABELS) as MemoryType[]).filter(t=>t!=='constraint').map(t=>({value:t,label:TYPE_LABELS[t]}))}/>
   <TextInput label="标题" value={o.title} onChange={v=>change(i,{title:v})} width="100%"/>
   <TextArea label="正文" value={o.content} onChange={v=>change(i,{content:v})} width="100%"/>
   {mode==='split'&&outputs.length>2&&<Button label="移除该结果" size="sm" isDisabled={busy} onClick={()=>{setOutputs(v=>v.filter((_,j)=>j!==i));setPending(null);}}/>}
  </div>)}
  {mode==='split'&&outputs.length<5&&<Button label="增加拆分条目" size="sm" isDisabled={busy} onClick={()=>{setOutputs(v=>[...v,{type:current.type,title:'',content:''}]);setPending(null);}}/>}
  <TextInput label="整理原因" value={reason} onChange={v=>{setReason(v);setPending(null);}} width="100%"/>
  {error!==null&&<ErrorText error={error}/>}
  {pending&&<p className="muted small">尚未确认执行结果。重新提交将使用同一请求 ID；若预览已过期，请修改参数重新预览。</p>}
  <div className="memory-actions"><Button label={pending?'重试同一请求':'预览并整理'} variant="primary" size="sm" isDisabled={busy||!reason.trim()||outputs.some(o=>!o.title.trim()||!o.content.trim())||mode==='merge'&&!otherIds.trim()} onClick={()=>void submit()}/><Button label="取消" size="sm" isDisabled={busy} onClick={onCancel}/></div>
 </div>;
}

function IdentityEditor({current,onCancel,onComplete}:{current:MemoryEntry;onCancel:()=>void;onComplete:()=>Promise<void>}){
 const {confirm,confirmation}=useConfirmDialog();
 const [subject,setSubject]=useState(current.subject_id??''),[attribute,setAttribute]=useState(current.attribute_key??''),[qualifier,setQualifier]=useState(current.qualifier_key??'');
 const [cardinality,setCardinality]=useState<IdentityInput['cardinality']>(current.cardinality as IdentityInput['cardinality']),[reason,setReason]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null),[pending,setPending]=useState<IdentityInput|null>(null);
 const [conflicts,setConflicts]=useState<string[]>([]);
 const reset=()=>{setPending(null);setConflicts([]);};
 const submit=async()=>{
  setBusy(true);setError(null);setConflicts([]);
  try{
   let input=pending;
   if(!input){
    const draft:IdentityInput={requestId:requestId(),expectedStateRevision:current.state_revision,subjectId:subject.trim()||null,attributeKey:attribute.trim()||null,qualifierKey:qualifier.trim()||null,cardinality,reason,dryRun:true};
    const p=await editIdentity(current.id,draft);
    const clashes=[...(p.conflicts??[]).map(c=>c.title+' ('+c.id+')'),...(p.historicalConflicts??[]).map(c=>'历史有效期冲突：'+c.id)];
    if(clashes.length){setConflicts(clashes);return;}
    if(!p.previewToken)throw new Error('未返回身份预览');
    const label=[p.subjectId,p.attributeKey,p.qualifierKey].filter(Boolean).join(' / ')||'无身份键';
    if(!await confirm({title:'确认身份重分类？',description:'规范化后：'+label+'，'+cardinality+'。保留正文、证据、时间和可信度，不会覆盖其他身份值。',actionLabel:'保存身份'}))return;
    input={...draft,dryRun:false,previewToken:p.previewToken};setPending(input);
   }
   const result=await editIdentity(current.id,input);
   if(!result.items?.length)throw new Error('未收到身份修改回执');
   setPending(null);await onComplete();
  }catch(e){setError(e);}finally{setBusy(false);}
 };
 return <div className="memory-edit">
  {confirmation}
  <h3>身份键</h3>
  <p className="muted small">主体、属性、限定词会进行规范化及别名解析；清空字段使用空值。具有既往有效时间轴的记忆暂不支持原地重分类。</p>
  <TextInput label="主体" value={subject} onChange={v=>{setSubject(v);reset();}} width="100%"/>
  <TextInput label="属性" value={attribute} onChange={v=>{setAttribute(v);reset();}} width="100%"/>
  <TextInput label="限定词" value={qualifier} onChange={v=>{setQualifier(v);reset();}} width="100%"/>
  <Selector label="基数" value={cardinality} onChange={v=>{setCardinality(v as typeof cardinality);reset();}} options={[{value:'none',label:'不限制身份'},{value:'multi',label:'多值'},...(current.freshness==='verified'?[{value:'single',label:'单值'}]:[])]}/>
  <TextInput label="修改原因" value={reason} onChange={v=>{setReason(v);reset();}} width="100%"/>
  {conflicts.length>0&&<div><strong>存在身份或历史冲突，未修改任何记忆</strong>{conflicts.map((c,i)=><p className="small" key={i}>{c}</p>)}</div>}
  {error!==null&&<ErrorText error={error}/>}
  <div className="memory-actions"><Button label={pending?'重试同一请求':'预览并保存'} size="sm" variant="primary" isDisabled={busy||!reason.trim()||cardinality==='single'&&(!subject.trim()||!attribute.trim())} onClick={()=>void submit()}/><Button label="取消" size="sm" isDisabled={busy} onClick={onCancel}/></div>
 </div>;
}
