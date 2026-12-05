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
import {memoryEntry,memoryHistory,changeMemory,setWithdrawn,forgetMemory,validityText,TYPE_LABELS,FORCE_LABELS,DISPOSITION_LABELS,BASIS_LABELS} from './data';

type ChangeKind='correct'|'supersede'|'refine';
const CHANGE_HELP:Record<ChangeKind,string>={correct:'原内容一直是错的；旧版本保留为审计，不再作为历史事实。',supersede:'现实发生了变化；旧内容保留为曾经有效的历史。',refine:'说法更准确，现实没有变化。'};

/** One memory: current statement, validity, full audit history and owner actions. */
export function MemoryEntryPanel({id,withdrawn,listRevision,onClose}:{id:string;withdrawn:boolean;listRevision:number;onClose:()=>void}){
 const client=useQueryClient(),{confirm,confirmation}=useConfirmDialog();
 const entry=useQuery({queryKey:['memory-entry',id],queryFn:()=>memoryEntry(id),enabled:!withdrawn,retry:false});
 const history=useQuery({queryKey:['memory-history',id],queryFn:()=>memoryHistory(id),retry:false});
 const [editing,setEditing]=useState<ChangeKind|null>(null),[content,setContent]=useState(''),[reason,setReason]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null);
 const refresh=async()=>{await Promise.all([client.invalidateQueries({queryKey:['memory-entry',id]}),client.invalidateQueries({queryKey:['memory-history',id]}),
  client.invalidateQueries({queryKey:['memory-list']}),client.invalidateQueries({queryKey:['memory-diagnostics']})]);};
 const run=async(work:()=>Promise<unknown>,close=false)=>{setBusy(true);setError(null);try{await work();await refresh();if(close)onClose();}catch(e){setError(e);}finally{setBusy(false);}};
 // A withdrawn memory is not readable through the entry endpoint and any cached copy predates
 // the withdrawal: show only its history and take the revision from the list row.
 const current=withdrawn?undefined:entry.data;
 // The entry endpoint hides withdrawn memories, so their revision comes from the list row.
 const revision=current?.state_revision??listRevision;
 return <Drawer isOpen onOpenChange={open=>{if(!open)onClose();}} label="记忆详情" side="end" width={480} padding={4} hasScrim>
  {confirmation}
  <div className="memory-panel">
   {current&&<>
    <h2>{current.title}</h2>
    <div className="memory-badges"><Badge label={TYPE_LABELS[current.type]}/>{current.normative_force!=='none'&&<Badge variant="warning" label={FORCE_LABELS[current.normative_force]}/>}
     {current.subject_id&&<Badge label={current.subject_id+(current.attribute_key?' / '+current.attribute_key:'')}/>}</div>
    <p className="memory-content">{current.content}</p>
    <p className="muted small">有效期：{validityText(current.time)} · 最近确认：{fmt(current.last_verified_at??undefined)} · 版本 {current.semantic_revision}</p>
   </>}
   {withdrawn&&<Banner status="info" container="section" title="已撤回" description="不会出现在任何召回中，可以恢复。"/>}
   {error!==null&&<ErrorText error={error}/>}
   {current&&!editing&&<div className="memory-actions">
    {(['correct','supersede','refine'] as ChangeKind[]).map(kind=><Button key={kind} size="sm" variant="secondary" isDisabled={busy}
     label={{correct:'纠正',supersede:'已变化',refine:'细化'}[kind]} onClick={()=>{setEditing(kind);setContent(current.content);setReason('');}}/>)}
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
   <h3>历史</h3>
   {history.isError&&<ErrorText error={history.error}/>}
   <ol className="memory-history">{history.data?.revisions.map(r=><li key={r.semanticRevision}>
    <div><Badge label={DISPOSITION_LABELS[r.disposition]??r.disposition}/> <span className="muted small">{fmt(r.recordedAt)} · {validityText(r.time)}</span></div>
    <p>{r.content}</p>
    {r.reason&&<p className="muted small">原因：{r.reason}</p>}
    <p className="muted small">证据：{r.evidence.map(e=>BASIS_LABELS[e.basis]??e.basis).join('、')||'—'}</p>
   </li>)}</ol>
   {!!history.data?.events.length&&<p className="muted small">{history.data.events.map(e=>({withdraw:'撤回',restore:'恢复',forget:'遗忘'} as Record<string,string>)[e.kind]+' '+fmt(e.recordedAt)).join(' · ')}</p>}
   <div className="memory-actions memory-danger">
    <Button size="sm" variant="secondary" isDisabled={busy} label={withdrawn?'恢复':'撤回'}
     onClick={()=>void run(()=>setWithdrawn(id,!withdrawn,revision,withdrawn?'所有者恢复':'所有者撤回'),true)}/>
    <Button size="sm" variant="destructive" isDisabled={busy} label="永久遗忘" onClick={()=>void run(async()=>{
     const preview=await forgetMemory(id,revision,true);
     const ok=await confirm({title:'永久遗忘这条记忆？',destructive:true,actionLabel:'永久遗忘',
      description:`正文、全部历史和 ${preview.exclusiveSources} 条仅它使用的证据会被永久删除；${preview.sharedSourcesKept} 条被其他记忆引用的证据保留。已经发送给模型的上下文和外部备份无法撤回。`});
     if(ok)await forgetMemory(id,revision,false);
    },true)}/>
   </div>
  </div>
 </Drawer>;
}
