import {useState} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {Button} from '@astryxdesign/core/Button';
import {Card} from '@astryxdesign/core/Card';
import {TextInput} from '@astryxdesign/core/TextInput';
import {api} from './api';
import {ErrorText,Loading} from './pages/shared';

type Limits={defaultResultLimit:number;maxResultLimit:number};
const settingsKey=['search-settings'] as const;
const endpoint='/search/settings';

export function SearchSettingsCard(){
 const client=useQueryClient();
 const settings=useQuery({queryKey:settingsKey,queryFn:()=>api<Limits>(endpoint)});
 const [draft,setDraft]=useState<{defaultLimit:string;maxLimit:string}|null>(null);
 const [saved,setSaved]=useState(false);
 const update=useMutation({
  mutationFn:(limits:Limits)=>api<Limits>(endpoint,{method:'PUT',body:JSON.stringify(limits)}),
  onSuccess:limits=>{
   client.setQueryData(settingsKey,limits);
   setDraft(null);
   setSaved(true);
   void client.invalidateQueries({queryKey:['search']});
  },
 });
 const current=settings.data;
 const fields=draft??{defaultLimit:String(current?.defaultResultLimit??''),maxLimit:String(current?.maxResultLimit??'')};
 const defaults=Number(fields.defaultLimit),maximum=Number(fields.maxLimit);
 const valid=/^\d+$/.test(fields.defaultLimit)&&/^\d+$/.test(fields.maxLimit)&&defaults>=5&&defaults<=maximum&&maximum<=30;
 const dirty=Boolean(current&&(defaults!==current.defaultResultLimit||maximum!==current.maxResultLimit));
 const change=(field:keyof typeof fields,value:string)=>{
  setSaved(false);
  update.reset();
  setDraft({...fields,[field]:value});
 };

 return <Card padding={4} className="search-settings-card">
  <h3>搜索</h3>
  <p className="muted small">保留 10 条有助于控制搜索开销。需要提高到 30 条时，建议使用 Workers Paid。</p>
  {settings.isError&&<ErrorText error={settings.error}/>}
  {settings.isPending&&<Loading/>}
  {current&&<form className="search-settings-form" onSubmit={event=>{
   event.preventDefault();
   if(valid&&dirty&&!update.isPending)update.mutate({defaultResultLimit:defaults,maxResultLimit:maximum});
  }}>
   <div className="search-settings-fields">
    <TextInput label="默认结果数量" inputMode="numeric" width="100%" value={fields.defaultLimit}
     isDisabled={update.isPending} onChange={value=>change('defaultLimit',value)}/>
    <TextInput label="单次最大结果数量" inputMode="numeric" width="100%" value={fields.maxLimit}
     isDisabled={update.isPending} onChange={value=>change('maxLimit',value)}/>
   </div>
   <p className="muted small">填写 5 至 30 的整数，默认值须小于或等于最大值。</p>
   {update.isError&&<ErrorText error={update.error}/>}
   <div className="search-settings-actions">
    {saved&&<span className="muted small" role="status">已保存。默认 {current.defaultResultLimit} 条，最多 {current.maxResultLimit} 条。</span>}
    <Button label="保存搜索设置" type="submit" size="sm" variant="primary" isDisabled={!dirty||!valid||update.isPending} isLoading={update.isPending}/>
   </div>
  </form>}
 </Card>;
}
