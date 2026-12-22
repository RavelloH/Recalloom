import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Card} from '@astryxdesign/core/Card';
import {Switch} from '@astryxdesign/core/Switch';
import {api} from './api';
import {ErrorText} from './pages/shared';

export function SettingsAutoTags(){
 const qc=useQueryClient();
 const [error,setError]=useState<unknown>(null);
 const setting=useQuery({queryKey:['tag-automation'],queryFn:()=>api<{enabled:boolean}>('/tag-automation')});
 const save=async(enabled:boolean)=>{
  setError(null);
  try{qc.setQueryData(['tag-automation'],await api<{enabled:boolean}>('/tag-automation',{method:'PUT',body:JSON.stringify({enabled})}));}
  catch(error){setError(error);}
 };
 const failure=error??setting.error;
 return <Card className="settings-panel" padding={5}>
  <h2>自动标签</h2>
  {failure!=null&&<ErrorText error={failure}/>}
  <Switch label="启用自动标签" description="关闭后不调用分类模型，手动标签操作照常，已有的自动标签保留。批量整理时可以暂时关闭；重新开启后，文稿在下次修改时更新。"
   value={setting.data?.enabled??false} isDisabled={!setting.data} isLoading={setting.isPending} width="100%" changeAction={save}/>
 </Card>;
}
