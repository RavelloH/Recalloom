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
import './styles/features/oauth-consent.css';

type ConsentData={clientName:string;redirectHost:string;handle:string;scopes:OAuthScope[];requestedScopes?:string[];error?:string;clientDomain?:string;redirectIsLoopback?:boolean};
const PRESET_LABELS:Record<ScopePreset,string>={notes:'知识库读写',readonly:'知识库只读',provider:'记忆 Provider',full:'完整访问',custom:'自定义'};
const SCOPE_TEXT:Record<OAuthScope,[string,string]>={
 'notes:read':['读取知识库','搜索、读取文档、任务及历史版本。'],
 'notes:write':['写入知识库','创建、编辑、移动和管理文档及任务。'],
 'memory:read':['读取记忆','读取正式记忆条目、有效期及审计历史。'],
 'memory:write':['管理记忆','允许主动创建、编辑和管理记忆；完整管理能力包括归档、恢复、永久删除及场景管理。']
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
 return <main className="consent-page"><Card className="consent-panel" padding={5}>
  <header className="consent-header"><BrandMark className="consent-logo"/><div><h1>授权 Recalloom</h1><p className="muted small">安全连接外部客户端</p></div></header>
  {!data?<Banner status="error" container="section" title="授权已失效" description="请从客户端重新开始连接。"/>:<>
   <section className="consent-client" aria-label="客户端信息">
    <p><strong>{data.clientName}</strong> 正在请求访问你的私人知识库。</p>
    <dl><dt>客户端域名</dt><dd>{data.clientDomain??'尚无已验证域名（名称由客户端自行提供）'}</dd>
    <dt>回调域名</dt><dd>{data.redirectHost}{data.redirectIsLoopback?'（本机）':''}</dd></dl>
   </section>
   <form className="consent-form" onSubmit={approve}>
    <section className="consent-permissions" aria-labelledby="consent-permissions-title">
     <div className="consent-section-heading"><h2 id="consent-permissions-title">访问权限</h2><p className="muted small">选择预设或逐项调整授权范围。</p></div>
     <div className="consent-presets" role="group" aria-label="权限预设">{(Object.keys(SCOPE_PRESETS) as Exclude<ScopePreset,'custom'>[]).map(value=>
      <Button key={value} size="sm" type="button" width="100%" label={PRESET_LABELS[value]} variant={preset===value?'primary':'secondary'} isDisabled={busy}
       aria-pressed={preset===value} onClick={()=>setScopes([...SCOPE_PRESETS[value]])}/>)}</div>
     {memoryRequested&&<Banner status="info" container="section" title="客户端请求访问记忆" description="记忆包含关于你的长期信息。管理权限允许客户端改变或永久删除记忆；请仅授权信任的客户端。"/>}
     <div className="consent-scope-groups">{(['notes','memory'] as const).map(domain=><section className="consent-scope-group" key={domain} aria-label={domain==='notes'?'知识库权限':'记忆权限'}>
      <h3>{domain==='notes'?'知识库':'长期记忆'}</h3>
      {OAUTH_SCOPES.filter(scope=>scope.startsWith(domain+':')).map(scope=><div className="consent-scope" key={scope}>
       <CheckboxInput label={SCOPE_TEXT[scope][0]} value={scopes.includes(scope)} isDisabled={busy} onChange={checked=>setScopes(toggleScope(scopes,scope,checked))}/>
       <p className="muted small">{SCOPE_TEXT[scope][1]}</p>
      </div>)}
     </section>)}</div>
     {!valid&&<Banner status="warning" container="section" title="至少选择一项读取权限"/>}
    </section>
    <TextInput label="授权密钥" type="password" value={secret} onChange={setSecret} isRequired autoComplete="off" placeholder="输入授权密钥" width="100%"/>
    {error&&<Banner status="error" container="section" title="授权失败" description={error}/>}
    <div className="consent-actions">
     <Button label="拒绝" type="button" width="100%" variant="secondary" isDisabled={busy} onClick={()=>submitNative('deny')}/>
     <Button label={busy?'验证中…':'授权访问'} variant="primary" type="submit" width="100%" isDisabled={!secret||busy||!valid} isLoading={busy}/>
    </div>
    {busy&&<p className="muted small" role="status">人机验证 {progress?progress+'%':'进行中'}，请勿关闭页面。</p>}
   </form>
   <p className="consent-foot"><Icon name="shield" size="sm"/><span>密钥不会提供给客户端。授权范围以当前选择为准。</span></p>
  </>}
 </Card></main>;
}
function App(){const {mode}=useAppearance();return <InternationalizationProvider locale="zh-CN" messages={{'zh-CN':zhCN}}><Theme theme={recalloomTheme} mode={mode}><Consent/></Theme></InternationalizationProvider>;}
createRoot(document.getElementById('root')!).render(<React.StrictMode><ThemeProvider><App/></ThemeProvider></React.StrictMode>);
