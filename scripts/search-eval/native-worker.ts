import {search,type SearchInput} from '../../src/search.js';
import {processLexicalIndex} from '../../src/search-lexical-index.js';
import type {Env} from '../../src/types.js';
import {sha256} from '../../src/version.js';
import {createMcpHandler} from '@modelcontextprotocol/server';
import {handleMcpRequest,MCP_MAX_REQUEST_BODY_SIZE} from '../../src/mcp-http.js';

export const scratchTables=[
 'record_contents','records','folders','search_chunks','search_lexical_jobs',
 'search_lexical_publications','search_lexical_chunks','search_lexical_fts',
 'search_lexical_retired','search_lexical_backfill','web_sessions','search_settings',
] as const;

export function scratchSql(sql:string,prefix:string){
 return sql.replace(/\b(?:search_lexical_[a-z_]+|record_contents|records|folders|search_chunks|web_sessions|search_settings)\b/g,table=>prefix+table);
}

type WorkerBinding=Pick<Env,'DB'|'AI'|'VECTORIZE'> & {BENCH_PREFIX:string;BENCH_KEY_HASH:string;BENCH_NAMESPACE:string};
type BaselineSearch=(env:Env,input:SearchInput)=>Promise<unknown>;
type NativeRoutes={api:(request:Request,env:Env)=>Response|Promise<Response>;
 mcp:(env:Env,scopes:string[],actor:string,onWrite?:()=>void,requestedTool?:string)=>ReturnType<typeof import('../../src/mcp.js').createRecalloomServer>};

function sqlStage(sql:string){
 if(sql.includes('FROM search_settings'))return 'settings';
 if(sql.includes('AS matchPosition'))return 'literal';
 if(sql.includes('search_lexical_fts MATCH'))return 'fts';
 if(sql.includes('FROM search_chunks s'))return 'annHydration';
 if(/AS embeddedNul|positions\(ordinal|options\(needle|r\.status,c\.revision,c\.content/.test(sql))return 'source';
 if(/LIMIT 31|FROM folders WHERE/.test(sql))return 'navigation';
 return 'other';
}

export function nativeSearchWorker(baseline:BaselineSearch,control?:BaselineSearch,routes?:Record<string,NativeRoutes>){
 let instance:string|undefined,sequence=0;
 return {
  async fetch(request:Request,binding:WorkerBinding){
   const auth=request.headers.get('authorization');
   if(request.method!=='POST'||!auth?.startsWith('Bearer ')||auth.length>128||
      !/^[a-f\d]{64}$/.test(binding.BENCH_KEY_HASH)||await sha256(auth.slice(7))!==binding.BENCH_KEY_HASH||
      !/^sv2r_[a-f\d]{12}_$/.test(binding.BENCH_PREFIX)||!/^sv2r-[a-f\d]{12}$/.test(binding.BENCH_NAMESPACE))
    return new Response(null,{status:404});
   const url=new URL(request.url);
   const route=url.pathname.split('/')[1]!;
   const protocol=url.pathname.split('/')[2];
   const lean=url.searchParams.get('measure')==='lean';
   const isolation={instance:instance??=crypto.randomUUID(),sequence:++sequence};
   const fault=url.searchParams.get('fault');
   const stages:Record<string,number>={};
   const add=(stage:string,value:number)=>{stages[stage]=(stages[stage]??0)+value;};
   const stats={queries:0,rowsRead:0,rowsWritten:0,d1Ms:0,embeddingCalls:0,embeddingInputs:0,vectorCalls:0,
    sourceBytes:0,vectorTopK:[] as number[],stages};
   const encoder=new TextEncoder();
   async function timed<T>(stage:string,operation:()=>Promise<T>){
    const start=performance.now();
    try{return await operation();}finally{add(stage,performance.now()-start);}
   }
   function record(result:D1Result,stage='other'){
    stats.queries++;
    stats.rowsRead+=result.meta.rows_read??0;
    stats.rowsWritten+=result.meta.rows_written??0;
    stats.d1Ms+=result.meta.duration??0;
    if(lean)return result;
    add(stage+'D1Server',result.meta.duration??0);
    add(stage+'RowsRead',result.meta.rows_read??0);
    if(stage==='source'||stage==='literal'||stage==='navigation'||stage==='other'){
     for(const row of result.results as Array<{content?:string}>){
      if(typeof row.content==='string')stats.sourceBytes+=encoder.encode(row.content).byteLength;
     }
    }
    return result;
   }
   const db={
    prepare(sql:string){
     const stage=lean?'other':sqlStage(sql);
     if(fault==='both'&&(stage==='literal'||stage==='fts')||fault===stage&&(stage==='literal'||stage==='fts'))
      throw new Error('Isolated search channel fault');
     let raw=binding.DB.prepare(scratchSql(sql,binding.BENCH_PREFIX));
     return {
      get raw(){return raw;},
      bind(...values:unknown[]){raw=raw.bind(...values);return this;},
      async all(){return record(await (lean?raw.all():timed(stage+'D1Binding',()=>raw.all())),stage);},
      async first(column?:string){
       const response=await (lean?raw.all<Record<string,unknown>>():timed(stage+'D1Binding',()=>raw.all<Record<string,unknown>>()));
       record(response,stage);
       const result=response.results[0];
       return (column?result?.[column]:result)??null;
      },
      async run(){return record(await timed(stage+'D1Binding',()=>raw.run()),stage);},
     };
    },
    async batch(statements:Array<{raw:D1PreparedStatement}>){
     return (await timed('batchD1Binding',()=>binding.DB.batch(statements.map(statement=>statement.raw)))).map(result=>record(result));
    },
   };
   const env={
    DB:db,MAIN_SECRET:binding.BENCH_KEY_HASH,SEARCH_V2_HYBRID:route==='fallback'?'false':undefined,
    AI:{run(model:string,input:unknown){
     stats.embeddingCalls++;
     stats.embeddingInputs+=Array.isArray((input as {text?:unknown}).text)?(input as {text:unknown[]}).text.length:1;
     const ai=binding.AI as unknown as {run(model:string,input:unknown):Promise<unknown>};
     return lean?ai.run(model,input):timed('embedding',()=>ai.run(model,input));
    }},
    VECTORIZE:{query(vector:number[],options:VectorizeQueryOptions){
     stats.vectorCalls++;
     stats.vectorTopK.push(options.topK??5);
     const invoke=()=>binding.VECTORIZE.query(vector,{...options,namespace:binding.BENCH_NAMESPACE});
     return lean?invoke():timed(stats.vectorCalls===1?'vectorize':'annExpansion',invoke);
    }},
   } as unknown as Env;
   const start=performance.now();
   try{
    const handlers=routes?.[route==='fallback'?'candidate':route];
    if(protocol&&handlers&&(protocol==='api'||protocol==='mcp')){
     let response:Response;
     if(protocol==='api'){
      const input=await request.json<Record<string,string|number|boolean>>();
      const target=new URL('/api/search',url);
      for(const [key,value] of Object.entries(input))target.searchParams.set(key,String(value));
      response=await handlers.api(new Request(target,{headers:{cookie:'__Host-recalloom_session='+auth.slice(7)}}),env);
     }else{
      const target=new URL('/mcp',url);
      const inner=new Request(target,{method:'POST',body:request.body,headers:{'content-type':'application/json',
       accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-06-18'}});
      response=await handleMcpRequest(name=>createMcpHandler(()=>handlers.mcp(env,['notes:read'],'isolated-native-benchmark',undefined,name),
       {legacy:'stateless',maxRequestBodySize:MCP_MAX_REQUEST_BODY_SIZE}),inner);
     }
     const body=await response.arrayBuffer();
     const headers=new Headers(response.headers);
     headers.set('x-bench-meta',JSON.stringify({stats,isolation,wallMs:performance.now()-start}));
     return new Response(body,{status:response.status,headers});
    }
    const input=await request.json<SearchInput>();
    if(url.pathname==='/index')return Response.json({result:await processLexicalIndex(env,3),stats,isolation,wallMs:performance.now()-start});
    let result:unknown;
    if(url.pathname==='/baseline')result=await baseline(env,input);
    else if(url.pathname==='/control'&&control)result=await control(env,input);
    else if(url.pathname==='/candidate'||url.pathname==='/fallback')result=await search(env,input,lean?undefined:add);
    else return new Response(null,{status:404});
    return Response.json({result,stats,isolation,wallMs:performance.now()-start});
   }catch(error){
    return Response.json({error:error instanceof Error?error.message:'Native query failed',stats,isolation,wallMs:performance.now()-start},{status:500});
   }
  }
 };
}
