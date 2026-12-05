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
import {BrandMark} from './brand-mark';
import {Icon} from './icon';
import {recalloomTheme} from './icon-theme';
import {ThemeProvider,useAppearance} from './theme';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import './styles/index.css';

type ConsentData={clientName:string;redirectHost:string;handle:string;scopes:string[];error?:string;clientDomain?:string;redirectIsLoopback?:boolean};
const transport=document.getElementById('oauth-data');
const data:ConsentData|null=transport?.dataset.consent?JSON.parse(transport.dataset.consent):null;
window.CAP_CUSTOM_WASM_URL='/cap-wasm/cap_wasm_bg.wasm';
window.CAP_CUSTOM_HASHWX_URL='/cap-wasm/hashwx.wasm';
function Consent(){
 const [secret,setSecret]=useState(''),[write,setWrite]=useState(data?.scopes.includes('notes:write')??false);
 const [busy,setBusy]=useState(false),[progress,setProgress]=useState(0),[error,setError]=useState(data?.error??'');
 function submitNative(decision:'approve'|'deny',token=''){
  const form=transport?.querySelector('form');
  if(!form)throw Error('授权已失效，请重新连接。');
  const field=(name:string)=>form.querySelector<HTMLInputElement>('input[name="'+name+'"]')!;
  field('secret').value=decision==='approve'?secret:'';
  field('capToken').value=token;
  field('decision').value=decision;
  form.querySelector<HTMLInputElement>('input[value="notes:write"]')!.checked=write;
  HTMLFormElement.prototype.submit.call(form);
 }
 async function approve(e:React.FormEvent){
  e.preventDefault();if(!secret||busy||!data)return;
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
    <div><strong>访问权限</strong><CheckboxInput label="读取知识库（必需）" value={true} isDisabled/><p className="muted small">搜索、读取文档、任务及历史版本。</p>
     <CheckboxInput label="写入知识库" value={write} isDisabled={busy} onChange={setWrite}/><p className="muted small">创建、编辑、移动和管理文档及任务。取消选中即可只读。</p></div>
    <TextInput label="授权密钥" type="password" value={secret} onChange={setSecret} isRequired autoComplete="off" placeholder="输入授权密钥"/>
    {error&&<Banner status="error" container="section" title="授权失败" description={error}/>}
    <Button label={busy?'验证中…':'授权访问'} variant="primary" type="submit" width="100%" isDisabled={!secret||busy} isLoading={busy}/>
    <Button label="拒绝" type="button" width="100%" isDisabled={busy} onClick={()=>submitNative('deny')}/>
    {busy&&<p className="muted small">人机验证 {progress?progress+'%':'进行中'}，请勿关闭页面。</p>}
   </form>
   <p className="login-foot"><Icon name="shield" size="sm"/>密钥不会提供给客户端。授权范围以当前选择为准。</p>
  </>}
 </Card></div>;
}
function App(){const {mode}=useAppearance();return <InternationalizationProvider locale="zh-CN" messages={{'zh-CN':zhCN}}><Theme theme={recalloomTheme} mode={mode}><Consent/></Theme></InternationalizationProvider>;}
createRoot(document.getElementById('root')!).render(<React.StrictMode><ThemeProvider><App/></ThemeProvider></React.StrictMode>);
