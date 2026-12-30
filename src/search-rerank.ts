import type {Env} from './types.js';

export const RERANK_MODEL='@cf/baai/bge-reranker-base';
export const RERANK_CANDIDATES=20;
export const RERANK_CONTEXT_CHARS=760;
export const RERANK_TOTAL_CHARS=12_000;
const RERANK_QUERY_CHARS=800;
const RERANK_TIMEOUT_MS=1800;
export type PassageReranker=(query:string,contexts:string[])=>Promise<number[]>;
type RerankInput={query:string;top_k:number;contexts:Array<{text:string}>};

/** Workers AI returns an input index, followed by an uncalibrated model score. */
export function workersAiReranker(env:Env):PassageReranker{
  return async(query,contexts)=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Search reranking timed out')),RERANK_TIMEOUT_MS);});
      // The generated Workers types still describe an older request schema.
      const binding=env.AI as unknown as {run(model:typeof RERANK_MODEL,input:RerankInput):Promise<unknown>};
      const response=await Promise.race([
        binding.run(RERANK_MODEL,{
          query:query.slice(0,RERANK_QUERY_CHARS).replace(/[\uD800-\uDBFF]$/,''),
          top_k:contexts.length,contexts:contexts.map(text=>({text})),
        }),
        timeout,
      ]) as {response?:Array<{id?:unknown;score?:unknown}>};
      if(!Array.isArray(response?.response)||response.response.length!==contexts.length)throw Error('Invalid reranker response length');
      const scores=new Map<number,number>();
      for(const entry of response.response){
        if(!entry || typeof entry.id!=='number' || !Number.isInteger(entry.id) || entry.id<0 || entry.id>=contexts.length ||
           typeof entry.score!=='number' || !Number.isFinite(entry.score) || scores.has(entry.id))throw Error('Invalid reranker entry');
        scores.set(entry.id,entry.score);
      }
      return contexts.map((_,index)=>scores.get(index)!);
    }finally{
      clearTimeout(timer);
    }
  };
}
