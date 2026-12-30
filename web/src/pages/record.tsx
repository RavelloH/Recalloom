import '../styles/features/records.css';
import {Icon} from '../icon';
import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {useNavigate,useParams,useSearch} from '@tanstack/react-router';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Button} from '@astryxdesign/core/Button';
import {Banner} from '@astryxdesign/core/Banner';
import {Skeleton} from '@astryxdesign/core/Skeleton';
import {IconButton} from '@astryxdesign/core/IconButton';
import {MoreMenu} from '@astryxdesign/core/MoreMenu';
import {ApiError,api,mutate,queryString} from '../api';
import {ContextPanel} from '../context-panel';
import {DocumentWorkbenchActions,DocumentWorkbenchHeader,DocumentWorkbenchPanel,type DocumentPanel,type DocumentPresentation} from '../record-workbench';
import type {DocumentOutline} from '../document-outline';
import {markdownCharacterCount} from '../document-heading';
import {filenameFromDocumentTitle} from '../document-filename';
import {useConfirmDialog} from '../confirm-dialog';
import {TopbarPortal} from '../topbar-slot';
import {Breadcrumbs,TagEditor} from '../page-chrome';
import {rememberPage,forgetPage} from '../recent-pages';
import {revealFolder} from '../page-tree';
import {consumeTitleFocus} from '../create-page';
import {AutoResizer} from '../motion-primitives';
import {RecordEditorChunk} from '../editor-chunks';
import {setFullWidth,useFullWidth,setOutlineOpen,useOutlineOpen} from '../preferences';
import {useWorkspaceDocked} from '../workspace-panels';
import {recordQuery} from '../queries';
import {useMediaQuery} from '../use-media';
import {ErrorText,ago,statusNames} from './shared';
import {TasksPage} from './tasks';
import {TaskListWorkbenchHeader} from '../tasks/toolbar';

export function RecordPage(){
 const {task:focusTaskId,evidence}=useSearch({strict:false}) as {task?:string;evidence?:string};const {recordId}=useParams({strict:false}) as {recordId:string};const nav=useNavigate();const qc=useQueryClient();const q=useQuery({...recordQuery(recordId),refetchOnWindowFocus:'always',refetchInterval:60_000});const [metaOpen,setMetaOpen]=useState(false),[localPanels,setLocalPanels]=useState<DocumentPanel[]>([]),[historyTarget,setHistoryTarget]=useState<HTMLDivElement|null>(null),[outlineTarget,setOutlineTarget]=useState<{key:string;token:number}|null>(null),[outline,setOutline]=useState<DocumentOutline|null>(null),[error,setError]=useState<unknown>(null);
 const docked=useWorkspaceDocked(),outlinePinned=useOutlineOpen();
 const documentPanels:DocumentPanel[]=docked
  ?[...localPanels.filter(panel=>panel!=='outline'),...(outlinePinned?['outline' as const]:[])]
  :localPanels.slice(-1);
 const closeDocumentPanel=(panel:DocumentPanel)=>{
  if(panel==='outline'&&docked)setOutlineOpen(false);
  setLocalPanels(current=>current.filter(value=>value!==panel));
 };
 const [documentPresentation,setDocumentPresentation]=useState<DocumentPresentation|null>(null);
 const updatePresentation=useCallback((next:DocumentPresentation)=>setDocumentPresentation(prev=>
  prev&&prev.id===next.id&&prev.revision===next.revision&&prev.characters===next.characters?prev:next),[]);
 const toggleDocumentPanel=(panel:DocumentPanel)=>{
  if(documentPanels.includes(panel)){closeDocumentPanel(panel);return;}
  if(panel==='outline'){
   setOutline(null);
   if(docked){setOutlineOpen(true);return;}
  }
  setLocalPanels(current=>docked?[...current,panel]:[panel]);
 };
 const [focusTitle]=useState(()=>consumeTitleFocus(recordId));
 const fullWidth=useFullWidth();
 const tabletPanelActions=useMediaQuery('(min-width: 721px) and (max-width: 1200px)');
 useEffect(()=>{setMetaOpen(false);setLocalPanels([]);setOutlineTarget(null);setOutline(null);setError(null);},[recordId]);
 const [archiving,setArchiving]=useState(false);
 const {confirm:askConfirm,confirmation}=useConfirmDialog();
 const item=q.data;
 const originalPresentation=useMemo(()=>item?.kind==='document'?{
  id:item.id,revision:item.revision,characters:markdownCharacterCount(item.content)
 }:null,[item?.id,item?.kind,item?.revision,item?.content]);
 const currentPresentation=item?.kind==='document'&&documentPresentation?.id===item.id
  ?documentPresentation:originalPresentation;
 const editorsQuery=useQuery({queryKey:['record-editors',recordId,item?.revision],
  queryFn:()=>api<{items:string[]}>('/records/'+recordId+'/editors'),enabled:item?.kind==='document'});
 const editorNames=editorsQuery.data?.items??[];
 const lastReveal=useRef<string|null>(null);
 useEffect(()=>{if(!item)return;if(item.status==='archived'){forgetPage(item.id);return;}rememberPage({id:item.id,name:item.name,kind:item.kind,path:item.path});},[item?.id,item?.name,item?.kind,item?.path,item?.status]);
 useEffect(()=>{
  if(!item||item.status==='archived')return;
  // Auto-reveal only on entering a new record/location, not whenever record
  // metadata or a background query refreshes. Respect manual tree collapse.
  const key=item.id+':'+(item.folderId??'');
  if(lastReveal.current===key)return;
  lastReveal.current=key;
  revealFolder(item.folderId);
 },[item?.id,item?.folderId,item?.status]);
 useEffect(()=>{if(q.error instanceof ApiError&&q.error.status===404)forgetPage(recordId);},[q.error,recordId]);
 const refresh=()=>Promise.all([qc.invalidateQueries({queryKey:['record',recordId]}),qc.invalidateQueries({queryKey:['browse']}),qc.invalidateQueries({queryKey:['browse-pages']}),qc.invalidateQueries({queryKey:['archived-records']}),qc.invalidateQueries({queryKey:['recent-updates']})]);
 const saveMeta=async(fields:Record<string,unknown>)=>{if(!q.data)return;await mutate('/records/'+recordId+'/meta',{...fields,expectedMetadataRevision:q.data.metadataRevision},'PATCH');await refresh();};
 const updateMeta=async(fields:Record<string,unknown>)=>{setError(null);try{await saveMeta(fields);setMetaOpen(false);}catch(e){setError(e);}};
 const changeTag=async(tag:string,action:'add'|'remove')=>{
  if(!q.data)return;
  try{await mutate('/records/'+recordId+'/tags',{tag,action,expectedMetadataRevision:q.data.metadataRevision});}
  finally{await Promise.all([refresh(),qc.invalidateQueries({queryKey:['tags']})]);}
 };
 const archive=async()=>{if(!(await askConfirm({title:'归档此记录？',description:'归档后记录将不再显示在活动文件夹中，但内容和历史版本仍会保留。',actionLabel:'归档记录',destructive:true})))return;setArchiving(true);try{await updateMeta({status:'archived'});}finally{setArchiving(false);}};
 const deleteArchived=async()=>{
  if(!item||item.status!=='archived'||archiving)return;
  setArchiving(true);setError(null);
  try{
   const preview=await api<{revisions:number;incomingWikiReferences:number}>('/records/'+item.id+'/deletion-preview?'+queryString({
    expectedMetadataRevision:item.metadataRevision,expectedRevision:item.revision
   }));
   if(!(await askConfirm({title:'永久删除已归档记录？',
    description:'将永久清除「'+item.name+'」以及全部 '+preview.revisions+
      ' 个正文版本。'+preview.incomingWikiReferences+' 个引用将失去目标，此操作不可撤销。',
    actionLabel:'永久删除',destructive:true})))return;
   await mutate('/records/'+item.id,{expectedMetadataRevision:item.metadataRevision,expectedRevision:item.revision},'DELETE');
   forgetPage(item.id);
   qc.invalidateQueries({queryKey:['archived-records']});
   await nav({to:'/archive'});
  }catch(e){setError(e);}finally{setArchiving(false);}
 };
 if(q.isPending)return <div className="page record-page"><div className="doc-header"><Skeleton width={56} height={56} radius={3}/><div className="doc-skeleton-title"><Skeleton width="55%" height={40} radius={2}/></div><Skeleton width="38%" height={14} radius={1}/></div></div>;
 if(q.isError||!item)return <div className="page"><ErrorText error={q.error}/></div>;
 const moreItems:React.ComponentProps<typeof MoreMenu>['items']=[
   {label:'复制页面链接',icon:<Icon name="copy" size="sm"/>,onClick:()=>void navigator.clipboard?.writeText(location.origin+'/records/'+item.id)},
   {label:fullWidth?'恢复标准宽度':'全宽显示',icon:<Icon name="arrowsHorizontal" size="sm"/>,onClick:()=>setFullWidth(!fullWidth)},
   {label:'查看关系网',icon:<Icon name="relationGraph" size="sm"/>,onClick:()=>void nav({to:'/graph',search:{focus:item.id}})},
   {type:'divider'},
   {label:'归档记录',icon:<Icon name="archive" size="sm"/>,variant:'destructive',isDisabled:archiving||item.status==='archived',onClick:()=>void archive()},
   ...(item.status==='archived'?[{label:'永久删除归档记录',icon:<Icon name="trash" size="sm"/>,variant:'destructive' as const,isDisabled:archiving,onClick:()=>void deleteArchived()}]:[])
 ];
 const pageActions=item.kind==='document'
  ?<DocumentWorkbenchActions panels={documentPanels} onToggle={toggleDocumentPanel} moreItems={moreItems}/>
  :<MoreMenu size="sm" variant="ghost" label="更多操作" items={moreItems}/>;
 const archiveNotice=item.status==='archived'
  ?<Banner data-rk-record-notice="archive" status="warning" container="section"
    title="此记录已归档" description="已从知识库列表中隐藏，内容及历史版本仍完整保留。"
    endContent={<Button label="恢复为正常" size="sm" variant="secondary" onClick={()=>void updateMeta({status:'active'})}/>}/>
  :null;
 return <div className={'page record-page'+(item.kind==='document'?' workbench-document':item.kind==='task_list'?' workbench-tasks':'')}>{confirmation}
 <TopbarPortal slot="start"><Breadcrumbs folderId={item.folderId} current={item.name}/></TopbarPortal>
 {item.kind==='document'&&tabletPanelActions&&<TopbarPortal slot="end"><div className="editor-view-actions">{pageActions}</div></TopbarPortal>}
 {item.kind==='document'
  ?<DocumentWorkbenchHeader item={item} focusTitle={focusTitle}
    characters={currentPresentation?.characters??0} editors={editorsQuery.isSuccess?editorNames:null}
    onDetails={()=>toggleDocumentPanel('info')} detailsOpen={documentPanels.includes('info')}
    onRename={next=>saveMeta({name:filenameFromDocumentTitle(item.name,next)})}/>
  :<TaskListWorkbenchHeader item={item} focusTitle={focusTitle} onRename={next=>saveMeta({name:next})}
    onDetails={()=>setMetaOpen(value=>!value)} detailsOpen={metaOpen}/>}
 <AutoResizer>{Boolean(error)&&<div className="doc-notice"><ErrorText error={error}/></div>}</AutoResizer>
 {evidence&&<RecordEvidence key={recordId+':'+evidence} recordId={recordId} evidence={evidence}/>}
 <div className="record-layout"><div className="record-main">{item.kind==='task_list'?<><AutoResizer>{archiveNotice&&<div className="doc-notice">{archiveNotice}</div>}</AutoResizer><TasksPage key={recordId} recordId={recordId} focusTaskId={focusTaskId} recordActions={pageActions}/></>:<React.Suspense fallback={<div className="editor-pending" aria-busy="true"/>}><RecordEditorChunk key={recordId} item={item} jumpToHeading={outlineTarget}
  pageActions={tabletPanelActions?undefined:pageActions} archiveNotice={archiveNotice} onSaved={()=>{void refresh();}} historyTarget={historyTarget} historyOpen={documentPanels.includes('history')}
  outlineOpen={documentPanels.includes('outline')} onOutlineChange={setOutline}
  onDocumentPresentation={updatePresentation}/></React.Suspense>}</div>
 {item.kind==='task_list'&&<ContextPanel id="task-list-panel-info" open={metaOpen} onOpenChange={setMetaOpen} label="详细信息"><div className="record-inspector"><div className="panel-heading"><h2>详细信息</h2><IconButton variant="ghost" label="关闭" icon={<span aria-hidden="true">×</span>} onClick={()=>setMetaOpen(false)}/></div>
  <dl><dt>记录类型</dt><dd>任务列表</dd><dt>标签</dt><dd><TagEditor recordId={item.id} revision={item.revision} metadataRevision={item.metadataRevision} tagDetails={item.tagDetails} tags={item.tags??[]} onChange={changeTag}/></dd><dt>更新时间</dt><dd><time dateTime={item.updatedAt} title={item.updatedAt}>{ago(item.updatedAt)||'刚刚'}</time></dd><dt>内容版本</dt><dd>R{item.revision}</dd><dt>状态</dt><dd>{statusNames[item.status??'']??item.status}</dd><dt>路径</dt><dd className="break-word">{item.path}</dd><dt>行数</dt><dd>{item.totalLines}</dd></dl>
 </div></ContextPanel>}
 {item.kind==='document'&&(['info','outline','history'] as const).map(panel=><DocumentWorkbenchPanel key={panel} open={documentPanels.includes(panel)} panel={panel}
  onClose={()=>closeDocumentPanel(panel)} item={item} outline={outline}
  onJump={key=>{setOutlineTarget(prev=>({key,token:(prev?.token??0)+1}));if(!docked)closeDocumentPanel('outline');}}
  onChangeTag={changeTag}
  characters={currentPresentation?.characters??0} editors={editorNames}
  onHistoryTarget={setHistoryTarget}/>)}
 </div></div>;
}

function RecordEvidence({recordId,evidence}:{recordId:string;evidence:string}){
 const [revision,lineStart,lineEnd]=evidence.split('.').map(Number) as [number,number,number];
 const target=useRef<HTMLElement>(null);
 const q=useQuery({
  queryKey:['record-evidence',recordId,revision,lineStart,lineEnd],
  queryFn:({signal})=>api<{content:string;revision:number;lineStart:number;returnedLines:number}>(
   '/records/'+recordId+'?'+queryString({revision,lineStart,maxLines:Math.min(2000,Math.max(1,lineEnd-lineStart+1))}),{signal}),
 });
 useEffect(()=>{
  if(!q.data)return;
  target.current?.focus({preventScroll:true});
  target.current?.scrollIntoView({block:'nearest'});
 },[q.data]);
 return <section className="record-evidence" ref={target} tabIndex={-1} aria-label="搜索命中的原文">
  <h2>修订 {revision} · 第 {lineStart}{lineEnd>lineStart?'–'+lineEnd:''} 行</h2>
  {q.isPending?<Skeleton width="65%" height={16}/>:q.isError?<ErrorText error={q.error}/>:<pre>{q.data.content}</pre>}
 </section>;
}
