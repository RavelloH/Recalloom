import type {Env} from '../types.js';
import {MemoryError,q,requireScope,type MemoryAccess} from './access.js';

/** Owner diagnostics: counts and states only, never memory text, prompts or tokens. */
export async function memoryDiagnostics(env:Env,a:MemoryAccess){
 await requireScope(env,a);
 if(a.grantId)throw new MemoryError('OWNER_REQUIRED');
 const S=a.scopeId;
 const [entries,forces,jobs,garbage,deferred,sessions,grants,scenes,lastCommit,failures]=await env.DB.batch([
  q(env,'SELECT status,count(*) n FROM memory_entries WHERE scope_id=? GROUP BY status',S),
  q(env,"SELECT normative_force f,count(*) n FROM memory_entries WHERE scope_id=? AND status='active' AND normative_force<>'none' GROUP BY normative_force",S),
  q(env,'SELECT state,count(*) n FROM memory_index_jobs WHERE scope_id=? GROUP BY state',S),
  q(env,'SELECT count(*) n FROM memory_vector_garbage WHERE scope_id=?',S),
  q(env,'SELECT state,count(*) n FROM memory_deferred WHERE scope_id=? GROUP BY state',S),
  q(env,'SELECT count(*) sessions,COALESCE(sum(captured_seq-processed_seq),0) backlog,max(updated_at) last FROM memory_sessions WHERE scope_id=?',S),
  q(env,'SELECT count(*) n FROM memory_grants WHERE scope_id=? AND revoked_at IS NULL',S),
  q(env,"SELECT kind,status,count(*) n FROM memory_scenes WHERE scope_id=? GROUP BY kind,status",S),
  q(env,'SELECT max(committed_at) at,count(*) n FROM memory_mutations WHERE scope_id=?',S),
  q(env,"SELECT attempts,last_error,updated_at FROM memory_index_jobs WHERE scope_id=? AND state IN ('retry','failed') ORDER BY updated_at DESC LIMIT 5",S)
 ]);
 const by=(r:D1Result,key:string)=>Object.fromEntries((r.results as Record<string,unknown>[]).map(x=>[String(x[key]),Number(x.n)]));
 const s=(sessions.results[0]??{}) as {sessions?:number;backlog?:number;last?:string|null};
 const c=(lastCommit.results[0]??{}) as {at?:string|null;n?:number};
 return {
  entries:by(entries,'status'),constraints:by(forces,'f'),
  index:{bound:Boolean(env.MEMORY_VECTORIZE),jobs:by(jobs,'state'),garbage:Number((garbage.results[0] as {n:number}).n),
   recentFailures:(failures.results as {attempts:number;last_error:string|null;updated_at:string}[]).map(f=>({attempts:f.attempts,error:(f.last_error??'').slice(0,160),at:f.updated_at}))},
  curation:{deferred:by(deferred,'state'),sessions:s.sessions??0,unprocessedMessages:s.backlog??0,lastActivity:s.last??null,commits:c.n??0,lastCommit:c.at??null},
  scenes:(scenes.results as {kind:string;status:string;n:number}[]).map(x=>({kind:x.kind,status:x.status,count:x.n})),
  grants:Number((grants.results[0] as {n:number}).n)
 };
}
