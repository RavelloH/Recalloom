import {readRequestBody,type McpHttpHandler} from '@modelcontextprotocol/server';

// Preserve the SDK's existing 4 MiB limit for both serving paths.
export const MCP_MAX_REQUEST_BODY_SIZE=4*1024*1024;

function parseError(message:string,status=400,code=-32700){
 return Response.json({jsonrpc:'2.0',error:{code,message},id:null},{status});
}

/** Resolve one stateless request's tool from the bounded parsed body. The SDK
 * still validates protocol/header consistency and the JSON-RPC envelope. */
type HandlerFactory=(requestedTool?:string)=>McpHttpHandler;
export async function handleMcpRequest(handler:McpHttpHandler|HandlerFactory,request:Request){
 const resolve=(name?:string)=>typeof handler==='function'?handler(name):handler;
 const contentType=request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
 if(request.method!=='POST'||contentType!=='application/json'||typeof handler!=='function'&&request.headers.get('MCP-Protocol-Version')!=='2026-07-28')return resolve().fetch(request);
 let body;
 try{body=await readRequestBody(request,MCP_MAX_REQUEST_BODY_SIZE);}
 catch{return parseError('Parse error: the request body could not be read');}
 if(body.tooLarge)return parseError(`Payload Too Large: Request body must not exceed ${MCP_MAX_REQUEST_BODY_SIZE} bytes`,413,-32000);
 let parsedBody:unknown;
 try{parsedBody=JSON.parse(body.text);}
 catch{return parseError('Parse error: the request body is not valid JSON');}
 const message=parsedBody&&typeof parsedBody==='object'&&!Array.isArray(parsedBody)?parsedBody as {method?:unknown;params?:{name?:unknown}}:null;
 const name=message?.method==='tools/call'&&typeof message.params?.name==='string'?message.params.name:undefined;
 return resolve(name).fetch(request,{parsedBody});
}
