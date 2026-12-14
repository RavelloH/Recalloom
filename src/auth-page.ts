import {webHmacHex} from './web-keys.js';

/**
 * The form submits to /authorize on this origin. Browsers also enforce form-action
 * on the redirect chain after an OAuth 302; include the validated client callback
 * origin (from the provider-validated redirect_uri), not an arbitrary URL param.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, ch => '&#' + ch.charCodeAt(0) + ';');
}

export function page(title: string, body: string, status = 200, allowedFormOrigin?: string): Response {
  // Only pass a callback origin obtained from a validated OAuth authorization request.
  const formAction = allowedFormOrigin ? "'self' " + new URL(allowedFormOrigin).origin : "'self'";
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'
    + escapeHtml(title) + '</title><style>body{max-width:660px;margin:8vh auto;padding:0 20px;font:16px/1.6 system-ui;color:#202635}main{padding:28px;border:1px solid #d1d7e0;border-radius:14px}input[type=password]{font:inherit;padding:10px;box-sizing:border-box;width:100%;margin:10px 0}fieldset{border:1px solid #d1d7e0;border-radius:8px;margin:16px 0;padding:12px 16px}fieldset label{display:block;margin:8px 0}fieldset input{margin-right:8px;accent-color:#202635}fieldset small{display:block;margin-left:24px;color:#515b6c}button{font:inherit;padding:10px 20px;margin-right:8px;cursor:pointer}</style><main>'+body+'</main></html>',{
    status,headers:{
      'content-type':'text/html; charset=utf-8',
      'cache-control':'no-store',
      'x-content-type-options':'nosniff',
      'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; form-action " + formAction + "; base-uri 'none'; frame-ancestors 'none'",
      'referrer-policy':'no-referrer'
    }
  });
}

export function consentForm(
  request: Request,
  clientName: string,
  redirectHost: string,
  handle: string,
  scopes: readonly string[],
  error = '',
  clientDomain?: string | null,
  redirectIsLoopback = false
): string {
  const url = new URL(request.url);
  // Native fallback mirrors the Astryx UI; the server validates dependencies on submit.
  const box = (scope: string, label: string, hint: string) => '<label><input type="checkbox" name="scope" value="' + scope + '"'
    + (scopes.includes(scope) ? ' checked' : '') + '>' + label + '<small>' + hint + '</small></label>';
  const scopeInputs = '<fieldset><legend>访问权限</legend>'
    + box('notes:read', '读取知识库', '搜索、读取记录、任务及历史版本。')
    + box('notes:write', '写入知识库', '创建、编辑、移动及管理记录和任务。需要读取知识库。')
    + box('memory:read', '读取记忆', '读取正式记忆条目、有效期及审计历史。')
    + box('memory:write', '管理记忆', '允许客户端主动创建、编辑和管理记忆；完整管理能力包括归档、恢复、永久删除及场景管理。需要读取记忆。')
    + '</fieldset>';
  const publisher = clientDomain
    ? '<p>客户端域名：<strong>' + escapeHtml(clientDomain) + '</strong></p>'
    : '<p>此客户端尚无已验证的域名，显示名称由客户端自行提供。</p>';
  return '<h1>授权 Recalloom</h1>'
    + (error ? '<p role="alert">' + escapeHtml(error) + '</p>' : '')
    + '<p>客户端 <strong>' + escapeHtml(clientName) + '</strong> 正在请求访问你的私人知识库。</p>'
    + publisher
    + '<p>回调域名：' + escapeHtml(redirectHost) + '</p>'
    + (redirectIsLoopback ? '<p>此客户端将在本机接收 OAuth 令牌。</p>' : '')
    + '<form method="post" action="' + escapeHtml(url.pathname + url.search) + '">'
    + '<input type="hidden" name="handle" value="' + escapeHtml(handle) + '">' + scopeInputs
    + '<label>授权密钥<input type="password" name="secret" required autocomplete="current-password"></label>'
    + '<input type="hidden" name="capToken" value=""><input type="hidden" name="decision" value="approve"><input type="hidden" name="navigation" value="browser">'
    + '<button name="decision" value="approve">授权</button><button name="decision" value="deny" formnovalidate>拒绝</button>'
    + '</form>';
}

export type ConsentPageData={
 clientName:string;redirectHost:string;handle:string;scopes:readonly string[];requestedScopes?:readonly string[];
 error?:string;clientDomain?:string|null;redirectIsLoopback?:boolean;signature:string;
};
export async function consentPage(request:Request,assets:Fetcher|undefined,data:ConsentPageData,status:number,callbackOrigin:string){
 const shell=assets?await assets.fetch(new Request(new URL('/oauth-consent',request.url))):null;
 if(!shell?.ok)return page('授权页面暂不可用','<h1>授权页面暂不可用</h1><p>请重新连接客户端。</p>',503);
 const html=await shell.text();
 const marker='<div id="oauth-consent-placeholder"></div>';
 if(!html.includes(marker))return page('授权页面暂不可用','<h1>授权页面暂不可用</h1>',503);
 const form=consentForm(request,data.clientName,data.redirectHost,data.handle,data.scopes,data.error,data.clientDomain,data.redirectIsLoopback).replace('</form>',()=>'<input type="hidden" name="consentSignature" value="'+escapeHtml(data.signature)+'"></form>');
 // HTML attribute encoding is used instead of executable inline JSON.
 const content='<div id="oauth-data" hidden data-consent="'+escapeHtml(JSON.stringify(data))+'">'+form+
  '</div><noscript><p>授权需要启用 JavaScript 以完成人机验证。请启用后重新连接。</p></noscript>';
 const headers=page('Recalloom OAuth','',status,callbackOrigin).headers;
 // Keep a same-origin Origin on native form POST; never send a cross-origin Referer.
 headers.set('referrer-policy','same-origin');
 headers.set('content-security-policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'self' blob:; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
 return new Response(html.replace(marker,()=>content),{status,headers});
}

/** The SDK has already validated the exact redirect URI and created the code.
 * A new document starts a navigation rather than extending the original form's
 * CSP form-action redirect chain. Some clients (including account-linking
 * gateways) subsequently redirect to a different HTTPS origin.
 * Never accept a destination supplied directly by the form.
 */
export function consentRedirect(headers:Headers,browser:boolean):Response{
 const target=headers.get('location');
 if(!browser||!target)return new Response(null,{status:302,headers});
 const url=new URL(target);
 if(url.protocol!=='https:'&&url.protocol!=='http:')return new Response(null,{status:302,headers});
 const escaped=escapeHtml(url.href);
 const out=new Headers(headers);
 out.delete('location');
 out.set('content-type','text/html; charset=utf-8');
 out.set('cache-control','no-store');
 out.set('referrer-policy','no-referrer');
 out.set('x-content-type-options','nosniff');
 out.set('content-security-policy',"default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
 return new Response('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url='+escaped+'"><title>正在返回客户端</title></head><body><p>正在返回客户端。</p><p><a rel="noreferrer" href="'+escaped+'">如果没有自动跳转，请点击继续。</a></p></body></html>',{status:200,headers:out});
}

/** Bind the form to the displayed consent contract, not just its handle and URL.
 * Bump when a scope gains additional privileges or its consent semantics change. */
export const OAUTH_CONSENT_VERSION=2;
export function consentPageSignature(request:Request,masterSecret:string,handle:string){
 const url=new URL(request.url);
 return webHmacHex(masterSecret,'proof',JSON.stringify(['oauth-consent-page',OAUTH_CONSENT_VERSION,handle,url.pathname+url.search]));
}
