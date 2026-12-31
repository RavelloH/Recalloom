import {useEffect,useId,useRef,useState} from 'react';
import {useNavigate,useSearch} from '@tanstack/react-router';
import {useQuery} from '@tanstack/react-query';
import {Button} from '@astryxdesign/core/Button';
import {TextInput} from '@astryxdesign/core/TextInput';
import {SegmentedControl,SegmentedControlItem} from '@astryxdesign/core/SegmentedControl';
import {Icon} from '../icon';
import {AutoResizer,AutoTransition} from '../motion-primitives';
import {useShortcutHint} from '../use-media';
import {SearchResultCard,SearchLoading} from '../search-result-card';
import {searchModes,searchQuery,type SearchMode,type SearchGranularity} from '../queries';
import {PageTitle,ErrorText,Empty,Swap} from './shared';

export function SearchPage(){
 const params=useSearch({strict:false}) as {q?:unknown;mode?:SearchMode;granularity?:SearchGranularity};
 const submitted=typeof params.q==='string'||typeof params.q==='number'?String(params.q):'',mode=params.mode??'auto';
 const displayMode=mode==='hybrid'?'auto':mode;
 const granularity=params.granularity??'grouped';
 const navigate=useNavigate(),modeDescriptionId=useId(),navigationId=useRef(0);
 const [term,setTerm]=useState(submitted),[selectedMode,setSelectedMode]=useState<SearchMode>(displayMode);
 const [navigating,setNavigating]=useState(false);
 useEffect(()=>setTerm(submitted),[submitted]);
 useEffect(()=>setSelectedMode(displayMode),[displayMode]);
 const q=useQuery(searchQuery(submitted,mode,undefined,granularity));
 const go=(next:{q?:string;mode?:SearchMode;granularity?:SearchGranularity})=>{
  const nq=(next.q??submitted).trim(),nm=next.mode??mode;
  const ng=next.granularity??granularity;
  if(nq===submitted&&nm===mode&&ng===granularity)return;
  const id=++navigationId.current;
  setNavigating(true);
  void navigate({to:'/search',search:{...(nq?{q:nq}:{}),...(nm!=='auto'?{mode:nm}:{}),...(ng!=='grouped'?{granularity:ng}:{})},replace:true})
   .catch(()=>{if(navigationId.current===id)setSelectedMode(displayMode);})
   .finally(()=>{if(navigationId.current===id)setNavigating(false);});
 };
 const shortcut=useShortcutHint();
 const items=q.data?.items??[];
 const state=!submitted?'idle':q.data?(items.length?'ready':'empty'):q.isError?'error':'loading';
 const unavailable=q.data?.unavailableChannels??[];
 const warning=unavailable.length
  ?('暂不可用的检索通道：'+unavailable.map(source=>({bm25:'全文',literal:'关键词',semantic:'语义',rerank:'精排'})[source]).join('、')+'。')
  :q.data?.semanticExpansionUnavailable?'语义搜索未能扩展候选，当前显示已取得的结果。'
  :q.data?.partialResults?'已达到原文读取或片段展示上限，当前显示部分结果。'
  :q.data?.lexicalIndexMayLag?'新内容的全文索引可能略有延迟。'
  :q.data?.indexMayLag?'新内容的语义索引可能略有延迟。':null;

 return <div className="page search-page">
  <PageTitle title="搜索" description={'搜索文稿和任务。'+(shortcut?'按 '+shortcut+' 可在任意页面打开快速搜索。':'')}/>
  <div className="search-surface">
   <form className="search-form" onSubmit={event=>{event.preventDefault();go({q:term});}}>
    <div className="search-query-field"><TextInput label="搜索关键字" isLabelHidden width="100%" hasAutoFocus startIcon={<Icon name="search" size="md"/>} placeholder="输入关键词或自然语言问题…" value={term} onChange={setTerm}/></div>
    <Button label="搜索" variant="primary" type="submit" isDisabled={!term.trim()} isLoading={navigating||Boolean(submitted&&q.isFetching)}/>
   </form>
   <div className="search-modes">
    <SegmentedControl label="搜索方式" size="sm" value={selectedMode} onChange={value=>{const next=value as SearchMode;setSelectedMode(next);go({mode:next});}} className="search-mode-control">
     {searchModes.map(item=><SegmentedControlItem key={item.value} value={item.value} label={item.label} aria-describedby={modeDescriptionId+'-'+item.value}/>)}
    </SegmentedControl>
    <AutoResizer><AutoTransition as="span" transitionKey={mode}><span id={modeDescriptionId+'-'+displayMode} className="muted small">{searchModes.find(item=>item.value===displayMode)?.hint}</span></AutoTransition></AutoResizer>
    {searchModes.filter(item=>item.value!==displayMode).map(item=><span key={item.value} id={modeDescriptionId+'-'+item.value} hidden>{item.hint}</span>)}
   </div>
   <SegmentedControl label="结果视图" size="sm" value={granularity} onChange={value=>go({granularity:value as SearchGranularity})}>
    <SegmentedControlItem value="grouped" label="按文档分组"/>
    <SegmentedControlItem value="passage" label="片段"/>
    <SegmentedControlItem value="document" label="文档"/>
   </SegmentedControl>
  </div>
  {submitted&&q.data?.searchSettingsUnavailable&&<p className="search-status-note muted small" role="status">暂时无法读取搜索设置，本次最多返回 10 条结果。</p>}
  {submitted&&warning&&<p className="search-status-note muted small" role="status">{warning}</p>}
  <Swap state={state+':'+submitted+':'+mode+':'+granularity}>
   {state==='loading'?<SearchLoading/>:state==='error'?<div className="search-error"><ErrorText error={q.error}/><Button label="重试搜索" variant="secondary" size="sm" onClick={()=>void q.refetch()}/></div>:state==='ready'?<>
    <div className="search-note"><AutoTransition as="span" transitionKey={items.length}><strong>{granularity==='passage'?items.length+' 个片段':items.length+' 篇文档'}{granularity==='grouped'&&q.data?.passageCount!==undefined?' · '+q.data.passageCount+' 个片段':''}</strong></AutoTransition></div>
    {q.data?.navigation?.match==='ambiguous'&&<p className="search-status-note muted small" role="status">此查询匹配多篇文档。可使用完整路径或更长的 ID 前缀定位。</p>}
    {q.isError&&<div className="search-error"><ErrorText error={q.error}/><Button label="重试搜索" variant="ghost" size="sm" onClick={()=>void q.refetch()}/></div>}
    <div className="search-results">{items.map((result,index)=>result.passages?
      <section className="search-result-group" aria-label={result.name} key={result.id}>
       {result.passages.map((passage,rank)=><SearchResultCard compact={rank>0} key={passage.passageId??rank} result={passage} index={index*8+rank} query={submitted}/>)}
      </section>:
      <SearchResultCard key={result.passageId??result.id+'-'+index} result={result} index={index} query={submitted}/>)}</div>
   </>:state==='empty'?<Empty page icon="search" title="未找到结果" description="尝试其他关键词，或切换到“语义”按含义查找。"/>:<div className="search-initial-hint"><Icon name="search" size="md"/><p>输入关键词或问题开始搜索。“智能”结合关键词与语义，也可以按名称或含义查找。</p></div>}
  </Swap>
 </div>;
}
