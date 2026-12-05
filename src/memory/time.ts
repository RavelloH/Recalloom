import {z} from 'zod';
export const instantSchema=z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/).refine(s=>{
 try{return new Date(s).toISOString()===s;}catch{return false;}
},'Invalid normalized UTC instant');
export const endpointSchema=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('known'),at:instantSchema}).strict(),
 z.object({kind:z.literal('unknown')}).strict(),
 z.object({kind:z.literal('unbounded')}).strict()
]);
export const intervalSchema=z.object({
 start:endpointSchema,end:endpointSchema,
 precision:z.enum(['day','minute','instant','range','unknown']),
 timeZone:z.string().min(1).max(100).optional(),
 expression:z.string().max(500).optional()
}).strict().refine(v=>v.start.kind!=='known'||v.end.kind!=='known'||v.start.at<v.end.at,'Invalid time interval');
export type Interval=z.infer<typeof intervalSchema>;
export const unknownInterval=():Interval=>({start:{kind:'unknown'},end:{kind:'unknown'},precision:'unknown'});
function dateParts(day:string){
 if(!/^\d{4}-\d\d-\d\d$/.test(day))throw Error('Invalid local date');
 const d=new Date(day+'T00:00:00.000Z');
 if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==day)throw Error('Invalid local date');
 return d;
}
function midnight(day:string,zone:string){
 const target=dateParts(day).getTime();
 const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
 const local=(ms:number)=>{
  const parts=Object.fromEntries(formatter.formatToParts(new Date(ms)).map(p=>[p.type,p.value]));
  return Date.parse(parts.year+'-'+parts.month+'-'+parts.day+'T'+parts.hour+':'+parts.minute+':'+parts.second+'.000Z');
 };
 // Sample offsets on both sides of the civil date, then verify each possible
 // instant. This handles ordinary DST changes without hundreds of Intl calls.
 const offsets=new Set([-36,-12,0,12,36].map(hours=>{
  const sample=target+hours*3600000;
  return local(sample)-sample;
 }));
 const candidates=[...offsets].map(offset=>target-offset).filter(ms=>local(ms)===target);
 if(!candidates.length)throw Error('Local midnight not representable');
 return new Date(Math.min(...candidates)).toISOString();
}
export function normalizeDayRange(start:string,end:string,timeZone:string,endInclusive=true,expression?:string):Interval{
 const last=dateParts(end);
 if(endInclusive)last.setUTCDate(last.getUTCDate()+1);
 return intervalSchema.parse({start:{kind:'known',at:midnight(start,timeZone)},end:{kind:'known',at:midnight(last.toISOString().slice(0,10),timeZone)},precision:'day',timeZone,...(expression===undefined?{}:{expression})});
}
export function coversInstant(interval:Interval,at:string){
 const value=instantSchema.parse(at);
 return interval.start.kind!=='unknown'&&interval.end.kind!=='unknown'&&
  (interval.start.kind==='unbounded'||interval.start.at<=value)&&
  (interval.end.kind==='unbounded'||value<interval.end.at);
}
