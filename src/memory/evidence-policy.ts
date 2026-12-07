import {effectiveNormativeForce,type MemoryOperation,type NormativeForce} from './model.js';

/* Evidence policy (Memory V1.2). One pure decision shared by the Curator pre-check and
 * the domain store, so a model reply can never get further than a direct domain call.
 * Inputs are server facts only: source basis and actor from D1, target type/freshness
 * and existing evidence from D1. Model-declared labels are never consulted.
 *
 * - strong: the user's own words or a trusted observation. Establishes authority.
 * - report: an assistant's account of work it did. Enough for an unverified, non-normative
 *   episode/experience; never for facts, decisions, preferences, constraints or intentions,
 *   and never to change an authoritative memory. Mixing in a user message does not
 *   upgrade a report: "continue"/"great" is not a confirmation of the reported result.
 * - unusable: inferred or external content. Data, never evidence. */

export type EvidenceClass='strong'|'report'|'unusable';
export function evidenceClass(basis:string):EvidenceClass{
 if(basis==='user-stated'||basis==='user-corrected'||basis==='observed')return 'strong';
 if(basis==='assistant-reported')return 'report';
 return 'unusable';
}
/** Types an assistant report may establish: what happened, and reusable lessons. */
export const REPORT_TYPES:ReadonlySet<string>=new Set(['episode','experience']);

export type PolicySource={id:string;basis:string;actorId:string};
export type PolicyTarget={type:string;freshness:string;title?:string;normativeForce?:NormativeForce;
 /** Source IDs already cited by any revision of the target. */
 evidence:ReadonlySet<string>;
 /** Client that created the entry (its first revision). Only it may reword a report;
  * other clients may corroborate (reinforce) but their report may be another event. */
 creator:string|null};
/** verified: set verified (and the verification time); unverified: stays/becomes unverified
 * without a verification time; keep: leave freshness and verification time unchanged. */
export type Freshness='verified'|'unverified'|'keep';
export type PolicyDecision=
 {ok:true;route:'authoritative'|'report';freshness:Freshness;novel:string[];novelStrong:string[]}|
 {ok:false;code:'INVALID_EVIDENCE'|'NO_NEW_EVIDENCE'|'NO_NEW_AUTHORITATIVE_EVIDENCE'|'CORRECTION_REQUIRES_EVIDENCE';reason:string};

/** A memory that only reports carry: an unverified episode or experience. */
export const isReportEntry=(t:{type:string;freshness:string})=>t.freshness==='unverified'&&REPORT_TYPES.has(t.type);

/** Persist a report attribution even if a model omits it. The body stays readable
 * on older clients/Workers without structured trust labels. */
export function attributedReport(content:string){
 const text=content.trim();
 if(/^(?:此前 Agent 报告[：:]|The agent reported(?: that\b|[：:]))\s*/iu.test(text))return text;
 return (/\p{Script=Han}/u.test(text)?'此前 Agent 报告：':'The agent reported: ')+text;
}
const USER_AUTHORITY=new Set(['decision','preference','constraint','intention']);
const userBasis=(basis:string)=>basis==='user-stated'||basis==='user-corrected';
const deny=(code:Extract<PolicyDecision,{ok:false}>['code'],reason:string):PolicyDecision=>({ok:false,code,reason});

export function evaluateOperation(op:MemoryOperation,sources:readonly (PolicySource|undefined)[],target?:PolicyTarget):PolicyDecision{
 if(!sources.length||sources.some(s=>!s))return deny('INVALID_EVIDENCE','cites unknown evidence');
 const all=sources as PolicySource[];
 const classes=all.map(s=>evidenceClass(s.basis));
 if(classes.includes('unusable'))return deny('INVALID_EVIDENCE','inferred or external content is data, not evidence');
 const reported=classes.includes('report'),strong=classes.includes('strong');
 if(op.op==='create'){
  if(!reported){
   if((USER_AUTHORITY.has(op.type)||effectiveNormativeForce(op.type,op.normativeForce,op.title,op.content)!=='none')&&!all.every(s=>userBasis(s.basis)))return deny('INVALID_EVIDENCE','user authority requires the user\'s words');
   return {ok:true,route:'authoritative',freshness:'verified',novel:[],novelStrong:[]};
  }
  if(!REPORT_TYPES.has(op.type))return deny('INVALID_EVIDENCE',strong?'an assistant report cannot support an authoritative memory, even next to a user message':'no user or observed evidence');
  if(op.cardinality==='single')return deny('INVALID_EVIDENCE','a reported experience cannot claim a single-valued identity');
  if(op.normativeForce!=='none')return deny('INVALID_EVIDENCE','a reported experience cannot be a rule');
  if(new TextEncoder().encode(attributedReport(op.content)).length>16384)return deny('INVALID_EVIDENCE','reported body too large');
  return {ok:true,route:'report',freshness:'unverified',novel:[],novelStrong:[]};
 }
 if(!target)return deny('INVALID_EVIDENCE','unknown target');
 const novel=all.filter(s=>!target.evidence.has(s.id));
 const novelIds=novel.map(s=>s.id),novelStrong=novel.filter(s=>evidenceClass(s.basis)==='strong').map(s=>s.id);
 const weakTarget=isReportEntry(target);
 if(reported){
  if(!weakTarget)return deny('INVALID_EVIDENCE','an assistant report cannot change an authoritative memory');
  if(op.op!=='reinforce'&&op.op!=='refine')return deny('INVALID_EVIDENCE','an assistant report cannot '+op.op+' a memory');
  if(op.op==='refine'){
   if(op.normativeForce&&op.normativeForce!=='none')return deny('INVALID_EVIDENCE','a reported experience cannot be a rule');
   if(new TextEncoder().encode(attributedReport(op.content)).length>16384)return deny('INVALID_EVIDENCE','reported body too large');
   // Rewording a report needs new evidence; another client's report of a similar
   // event may be a different event and must not overwrite this one.
   if(!novel.length)return deny('NO_NEW_EVIDENCE','no new evidence');
   if(novel.some(s=>evidenceClass(s.basis)==='report'&&target.creator!==null&&s.actorId!==target.creator))
    return deny('INVALID_EVIDENCE','another client\'s report cannot rewrite this experience');
  }
  return {ok:true,route:'report',freshness:'unverified',novel:novelIds,novelStrong};
 }
 // Only strong evidence below. An observation can establish an outcome, never a user rule.
 const inferredForce='content'in op&&!(weakTarget&&op.op==='refine')?effectiveNormativeForce(target.type as Extract<MemoryOperation,{op:'create'}>['type'],op.normativeForce??target.normativeForce??'none',op.title??target.title??'',op.content):'none';
 if((USER_AUTHORITY.has(target.type)||(target.normativeForce??'none')!=='none'||inferredForce!=='none')&&!all.every(s=>userBasis(s.basis)))return deny('INVALID_EVIDENCE','user authority requires the user\'s words');
 if(op.op==='correct'&&!all.some(s=>s.basis==='user-stated'||s.basis==='user-corrected'||s.basis==='observed'))
  return deny('CORRECTION_REQUIRES_EVIDENCE','correction needs the user\'s words');
 if(op.op==='reinforce'){
  if(novel.length&&!novelStrong.length)return deny('NO_NEW_AUTHORITATIVE_EVIDENCE','no new authoritative evidence');
  // A user message next to a report confirms nothing by itself: reinforcing a report
  // never verifies it. Explicit owner confirmation is a separate, deliberate action.
  return {ok:true,route:weakTarget?'report':'authoritative',freshness:'keep',novel:novelIds,novelStrong};
 }
 if(!novelStrong.length)return deny('NO_NEW_EVIDENCE','no new evidence');
 if(op.op==='correct'&&!novel.some(s=>s.basis==='user-stated'||s.basis==='user-corrected'||s.basis==='observed'))
  return deny('CORRECTION_REQUIRES_EVIDENCE','correction needs the user\'s words');
 if(weakTarget){
  if(op.op==='refine'){
   if(op.normativeForce&&op.normativeForce!=='none')return deny('INVALID_EVIDENCE','a reported experience cannot be a rule');
   if(new TextEncoder().encode(attributedReport(op.content)).length>16384)return deny('INVALID_EVIDENCE','reported body too large');
   return {ok:true,route:'report',freshness:'keep',novel:novelIds,novelStrong};
  }
  // The user states what actually happened (correct/supersede): the new text is theirs.
  if(op.op==='invalidate')return {ok:true,route:'report',freshness:'keep',novel:novelIds,novelStrong};
 }
 return {ok:true,route:'authoritative',freshness:'verified',novel:novelIds,novelStrong};
}

/** Deterministic safety net for the Curator: proposals carrying credentials are deferred
 * (the reason never echoes the secret). The prompt asks the model not to copy them; this
 * catches common formats when it does anyway. Not a general DLP filter. */
const CREDENTIAL=new RegExp([
 String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`,
 String.raw`\b(?:sk|rk|pk)-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{20,}`,
 String.raw`\bgh[pousr]_[A-Za-z0-9]{30,}`,String.raw`\bgithub_pat_[A-Za-z0-9_]{30,}`,
 String.raw`\bAKIA[0-9A-Z]{16}\b`,String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`,String.raw`\bAIza[0-9A-Za-z_-]{35}\b`,
 String.raw`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
 String.raw`(?:password|passwd|pwd|secret|token|api[_-]?key|密码|口令|令牌|密钥)\s*[:=：]\s*\S{6,}`
].join('|'),'i');
export const containsCredential=(text:string)=>CREDENTIAL.test(text);
