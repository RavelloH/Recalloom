import {search,type SearchInput} from '../../src/search.js';
import {processLexicalIndex} from '../../src/search-lexical-index.js';
import type {Env} from '../../src/types.js';
import {sha256} from '../../src/version.js';

export const scratchTables=[
 'record_contents','records','folders','search_chunks','search_lexical_jobs',
 'search_lexical_publications','search_lexical_chunks','search_lexical_fts',
 'search_lexical_retired','search_lexical_backfill',
] as const;

export function scratchSql(sql:string,prefix:string){
 return sql.replace(/\b(?:search_lexical_[a-z_]+|record_contents|records|folders|search_chunks)\b/g,table=>prefix+table);
}

type WorkerBinding=Pick<Env,'DB'|'AI'|'VECTORIZE'> & {BENCH_PREFIX:string;BENCH_KEY_HASH:string;BENCH_NAMESPACE:string};
type BaselineSearch=(env:Env,input:SearchInput)=>Promise<unknown>;

export function nativeSearchWorker(baseline:BaselineSearch){
 return {
  async fetch(request:Request,binding:WorkerBinding){
   const auth=request.headers.get('authorization');
   if(request.method!=='POST'||!auth?.startsWith('Bearer ')||auth.length>128||
      !/^[a-f\d]{64}$/.test(binding.BENCH_KEY_HASH)||await sha256(auth.slice(7))!==binding.BENCH_KEY_HASH||
      !/^sv2r_[a-f\d]{12}_$/.test(binding.BENCH_PREFIX)||!/^sv2r-[a-f\d]{12}$/.test(binding.BENCH_NAMESPACE))
    return new Response(null,{status:404});
   const url=new URL(request.url);
   const stats={queries:0,rowsRead:0,rowsWritten:0,d1Ms:0,embeddingCalls:0,vectorCalls:0};
   function record(result:D1Result){
    stats.queries++;
    stats.rowsRead+=result.meta.rows_read??0;
    stats.rowsWritten+=result.meta.rows_written??0;
    stats.d1Ms+=result.meta.duration??0;
    return result;
   }
   const db={
    prepare(sql:string){
     let raw=binding.DB.prepare(scratchSql(sql,binding.BENCH_PREFIX));
     return {
      get raw(){return raw;},
      bind(...values:unknown[]){raw=raw.bind(...values);return this;},
      async all(){return record(await raw.all());},
      async first(column?:string){
       const response=await raw.all<Record<string,unknown>>();
       record(response);
       const result=response.results[0];
       return (column?result?.[column]:result)??null;
      },
      async run(){return record(await raw.run());},
     };
    },
    async batch(statements:Array<{raw:D1PreparedStatement}>){
     return (await binding.DB.batch(statements.map(statement=>statement.raw))).map(record);
    },
   };
   const env={
    DB:db,
    AI:{run(model:string,input:unknown){
     stats.embeddingCalls++;
     const ai=binding.AI as unknown as {run(model:string,input:unknown):Promise<unknown>};
     return ai.run(model,input);
    }},
    VECTORIZE:{query(vector:number[],options:VectorizeQueryOptions){
     stats.vectorCalls++;
     return binding.VECTORIZE.query(vector,{...options,namespace:binding.BENCH_NAMESPACE});
    }},
   } as unknown as Env;
   const start=performance.now();
   try{
    const input=await request.json<SearchInput>();
    if(url.pathname==='/index')return Response.json({result:await processLexicalIndex(env,3),stats,wallMs:performance.now()-start});
    if(url.pathname!=='/baseline'&&url.pathname!=='/candidate')return new Response(null,{status:404});
    const implementation=url.pathname==='/baseline'?baseline:search;
    const result=await implementation(env,input);
    return Response.json({result,stats,wallMs:performance.now()-start});
   }catch(error){
    return Response.json({error:error instanceof Error?error.message:'Native query failed',stats,wallMs:performance.now()-start},{status:500});
   }
  }
 };
}
