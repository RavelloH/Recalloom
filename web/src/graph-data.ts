import {useMemo} from 'react';
import {useQuery} from '@tanstack/react-query';
import {graphQuery} from './queries';
import {mergeGraphNodes,visibleGraphEdges} from './graph-layout';

export function useGraphData(focus:string|undefined,semantic:boolean){
 const overview=useQuery(graphQuery());
 const focused=useQuery({...graphQuery(focus),enabled:Boolean(focus)});
 const local=focus?focused.data:undefined;
 const nodes=useMemo(()=>mergeGraphNodes([],overview.data?.nodes,local?.nodes),[overview.data,local]);
 const edges=useMemo(()=>visibleGraphEdges([
  ...(overview.data?.edges??[]),...(local?.edges??[])
 ],semantic,focus),[overview.data,local,semantic,focus]);
 const error=overview.error??(focus?focused.error:null);
 const loading=overview.isFetching||Boolean(focus&&focused.isFetching);
 const data=focus?local:overview.data;
 const semanticStatus=!semantic?'disabled' as const:error?'unavailable' as const:data?.semanticStatus??'indexing';
 const refresh=()=>Promise.allSettled([overview.refetch(),...(focus?[focused.refetch()]:[])]);
 return {nodes,edges,error,loading,semanticStatus,semanticPending:data?.semanticPending??0,truncated:overview.data?.truncated??false,refresh};
}
