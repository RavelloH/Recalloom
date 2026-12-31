import type {Env} from './types.js';

export const recordPathChain=(seed:string)=>`chain(record_id,folder_id,path,depth) AS (
   ${seed}
   UNION ALL SELECT c.record_id,f.parent_id,f.name||'/'||c.path,c.depth+1 FROM chain c
   JOIN folders f ON f.id=c.folder_id WHERE c.depth<64)`;

/** Full virtual paths ("/Folder/Sub/name.md") for several records in one D1 query. */
export function recordPathsQuery(env:Env,ids:string[]){
 return env.DB.prepare(`WITH RECURSIVE ${recordPathChain(
   'SELECT r.id,r.folder_id,r.name,0 FROM records r WHERE r.id IN (SELECT value FROM json_each(?))')}
  SELECT record_id AS id,'/'||path AS path FROM chain WHERE folder_id IS NULL`).bind(JSON.stringify(ids));
}
export async function recordPaths(env:Env,ids:string[]){
 if(!ids.length)return new Map<string,string>();
 const rows=(await recordPathsQuery(env,[...new Set(ids)]).all<{id:string;path:string}>()).results;
 return new Map(rows.map(r=>[r.id,r.path]));
}
