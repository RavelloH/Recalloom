import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Theme} from '@astryxdesign/core/theme';
import {InternationalizationProvider} from '@astryxdesign/core/i18n';
import zhCN from '@astryxdesign/core/locales/zh-CN.generated.js';
import {Card} from '@astryxdesign/core/Card';
import {Button} from '@astryxdesign/core/Button';
import {Banner} from '@astryxdesign/core/Banner';
import {TextInput} from '@astryxdesign/core/TextInput';
import {CheckboxInput} from '@astryxdesign/core/CheckboxInput';
import {OAUTH_SCOPES,SCOPE_PRESETS,presetOf,toggleScope,validateScopeSelection,type OAuthScope,type ScopePreset} from '../../src/oauth-scopes';
import {BrandMark} from './brand-mark';
import {Icon} from './icon';
import {recalloomTheme} from './icon-theme';
import {ThemeProvider,useAppearance} from './theme';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import './styles/index.css';

type ConsentData={clientName:string;redirectHost:string;handle:string;scopes:OAuthScope[];requestedScopes?:string[];error?:string;clientDomain?:string;redirectIsLoopback?:boolean};
const PRESET_LABELS:Record<ScopePreset,string>={notes:'知识库读写',readonly:'知识库只读',provider:'记忆 Provider',full:'完整访问',custom:'自定义'};
const SCOPE_TEXT:Record<OAuthScope,[string,string]>={
 'notes:read':['读取知识库','搜索、读取文档、任务及历史版本。'],
 'notes:write':['写入知识库','创建、编辑、移动和管理文档及任务。'],
 'memory:read':['读取记忆','读取正式记忆条目、有效期及审计历史。'],
 'memory:write':['写入记忆','提交受证据约束的记忆更新，不能永久删除。']
};
const transport=document.getElementById('oauth-data');
const data:ConsentData|null=transport?.dataset.consent?JSON.parse(transport.dataset.consent):null;
window.CAP_CUSTOM_WASM_URL='/cap-wasm/cap_wasm_bg.wasm';
window.CAP_CUSTOM_HASHWX_URL='/cap-wasm/hashwx.wasm';
function Consent(){
 const [secret,setSecret]=useState(''),[scopes,setScopes]=useState<OAuthScope[]>(data?.scopes??[...SCOPE_PRESETS.notes]);
 const valid=validateScopeSelection(scopes)!==null,preset=presetOf(scopes);
 const memoryRequested=(data?.requestedScopes??[]).some(s=>s.startsWith('memory:'));
 const [busy,setBusy]=useState(false),[progress,setProgress]=useState(0),[error,setError]=useState(data?.error??'');
 function submitNative(decision:'approve'|'deny',token=''){
  const form=transport?.querySelector('form');
  if(!form)throw Error('授权已失效，请重新连接。');
  const field=(name:string)=>form.querySelector<HTMLInputElement>('input[name="'+name+'"]')!;
  field('secret').value=decision==='approve'?secret:'';
  field('capToken').value=token;
  field('decision').value=decision;
  // The native form is the transport; the server re-validates the final selection.
  for(const scope of OAUTH_SCOPES)form.querySelector<HTMLInputElement>('input[name="scope"][value="'+scope+'"]')!.checked=scopes.includes(scope);
  HTMLFormElement.prototype.submit.call(form);
 }
 async function approve(e:React.FormEvent){
  e.preventDefault();if(!secret||busy||!data||!valid)return;
  setBusy(true);setError('');setProgress(0);
  try{
   const {default:Cap}=await import('cap-widget');
   const widget=new Cap({apiEndpoint:'/api/auth/oauth-cap/'+encodeURIComponent(data.handle)+'/'});
   widget.addEventListener('progress',e=>setProgress(Math.round(e.detail.progress)));
   const proof=await widget.solve();
   if(!proof.success||!proof.token)throw Error('无法完成人机验证，请重试。');
   submitNative('approve',proof.token);
  }catch(e){setError(e instanceof Error?e.message:'授权失败');setBusy(false);}
 }
 return <div className="login-page"><Card className="login-panel" padding={6}>
  <BrandMark className="login-logo"/><h1>授权 Recalloom</h1>
  {!data?<Banner status="error" container="section" title="授权已失效" description="请从客户端重新开始连接。"/>:<>
   <p className="muted"><strong>{data.clientName}</strong> 正在请求访问你的私人知识库。</p>
   <p className="muted small">{data.clientDomain?'客户端域名：'+data.clientDomain:'客户端名称由其自行提供，尚无已验证域名。'}<br/>回调域名：{data.redirectHost}{data.redirectIsLoopback?'（本机）':''}</p>
   <form className="login-form" onSubmit={approve}>
    <div><strong>访问权限</strong>
     <div role="group" aria-label="权限预设">{(Object.keys(SCOPE_PRESETS) as Exclude<ScopePreset,'custom'>[]).map(value=>
      <Button key={value} size="sm" type="button" label={PRESET_LABELS[value]} variant={preset===value?'primary':'secondary'} isDisabled={busy}
       aria-pressed={preset===value} onClick={()=>setScopes([...SCOPE_PRESETS[value]])}/>)}</div>
     {memoryRequested&&<Banner status="info" container="section" title="客户端请求访问记忆" description="记忆包含关于你的长期信息。只有确认需要时才授予；写入记忆不能永久删除。"/>}
     {OAUTH_SCOPES.map(scope=><React.Fragment key={scope}>
      <CheckboxInput label={SCOPE_TEXT[scope][0]} value={scopes.includes(scope)} isDisabled={busy} onChange={checked=>setScopes(toggleScope(scopes,scope,checked))}/>
      <p className="muted small">{SCOPE_TEXT[scope][1]}</p>
     </React.Fragment>)}
     {!valid&&<Banner status="warning" container="section" title="至少选择一项读取权限"/>}
    </div>
    <TextInput label="授权密钥" type="password" value={secret} onChange={setSecret} isRequired autoComplete="off" placeholder="输入授权密钥"/>
    {error&&<Banner status="error" container="section" title="授权失败" description={error}/>}
    <Button label={busy?'验证中…':'授权访问'} variant="primary" type="submit" width="100%" isDisabled={!secret||busy||!valid} isLoading={busy}/>
    <Button label="拒绝" type="button" width="100%" isDisabled={busy} onClick={()=>submitNative('deny')}/>
    {busy&&<p className="muted small">人机验证 {progress?progress+'%':'进行中'}，请勿关闭页面。</p>}
   </form>
   <p className="login-foot"><Icon name="shield" size="sm"/>密钥不会提供给客户端。授权范围以当前选择为准。</p>
  </>}
 </Card></div>;
}
function App(){const {mode}=useAppearance();return <InternationalizationProvider locale="zh-CN" messages={{'zh-CN':zhCN}}><Theme theme={recalloomTheme} mode={mode}><Consent/></Theme></InternationalizationProvider>;}
createRoot(document.getElementById('root')!).render(<React.StrictMode><ThemeProvider><App/></ThemeProvider></React.StrictMode>);
