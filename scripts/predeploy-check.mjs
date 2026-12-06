import { readFileSync, writeFileSync } from 'node:fs';

const kvId = process.env.RECALLOOM_KV_ID?.trim();
const d1Id = process.env.RECALLOOM_D1_ID?.trim();

if (!kvId || !/^[a-f0-9]{32}$/i.test(kvId)) {
  console.error('RECALLOOM_KV_ID must be set to the 32-character Cloudflare KV namespace ID.');
  process.exit(1);
}
if (!d1Id || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(d1Id)) {
  console.error('RECALLOOM_D1_ID must be set to the Cloudflare D1 database UUID.');
  process.exit(1);
}
const queueName=process.env.RECALLOOM_INDEX_QUEUE?.trim();
if(queueName&&!/^[a-zA-Z0-9_-]{1,63}$/.test(queueName)){
  console.error('RECALLOOM_INDEX_QUEUE must be an existing Cloudflare queue name.');
  process.exit(1);
}
// Optional dedicated Memory index (512d cosine, metadata indexes scope/gen). Unset keeps
// Memory working with D1-only recall; existing instances are unaffected.
const memoryIndex=process.env.RECALLOOM_MEMORY_INDEX?.trim();
if(memoryIndex&&!/^[a-z0-9][a-z0-9-]{0,62}$/.test(memoryIndex)){
  console.error('RECALLOOM_MEMORY_INDEX must be an existing Vectorize index name.');
  process.exit(1);
}
const config=JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
if (config.name!=='recalloom') {
  console.error('Unexpected Worker name; refusing to generate deployment configuration.');
  process.exit(1);
}
// Optional separate Worker for an isolated staging deployment. Only names that clearly
// are not production are accepted, so the production Worker cannot be overwritten by it.
const workerName=process.env.RECALLOOM_WORKER_NAME?.trim();
if(workerName){
  if(!/^recalloom-[a-z0-9-]{1,40}$/.test(workerName)){
    console.error('RECALLOOM_WORKER_NAME must look like recalloom-<suffix>.');
    process.exit(1);
  }
  config.name=workerName;
  const knowledgeIndex=process.env.RECALLOOM_KNOWLEDGE_INDEX?.trim();
  if(!knowledgeIndex||!/^[a-z0-9][a-z0-9-]{0,62}$/.test(knowledgeIndex)||knowledgeIndex==='recalloom'){
    console.error('A separate Worker needs its own RECALLOOM_KNOWLEDGE_INDEX (not the production index).');
    process.exit(1);
  }
  config.vectorize[0].index_name=knowledgeIndex;
}
config.kv_namespaces[0].id=kvId;
config.d1_databases[0].database_id=d1Id;
if(queueName){
  config.queues={
    producers:[{binding:'INDEX_QUEUE',queue:queueName}],
    consumers:[{queue:queueName,max_batch_size:1,max_batch_timeout:1,max_concurrency:2,max_retries:3}]
  };
}
if(memoryIndex){
  if(memoryIndex===config.vectorize[0].index_name){console.error('The Memory index must be separate from the Knowledge index.');process.exit(1);}
  config.vectorize=[...config.vectorize.filter(v=>v.binding!=='MEMORY_VECTORIZE'),{binding:'MEMORY_VECTORIZE',index_name:memoryIndex}];
}
writeFileSync('wrangler.deploy.jsonc', JSON.stringify(config,null,2)+'\n');
console.log('Deployment config ready for recalloom (IDs kept out of Git).');
