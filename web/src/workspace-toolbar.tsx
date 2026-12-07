import type {ReactNode} from 'react';
import {TextInput} from '@astryxdesign/core/TextInput';
import {Icon} from './icon';

/** Shared collection controls. Filters lead on desktop; search leads on narrow
 * screens. Optional actions (such as a create menu) close the row after search
 * and stay beside it on narrow screens instead of claiming a separate line. */
export function WorkspaceToolbar({filters,search,meta,actions}:{filters:ReactNode;search:ReactNode;meta?:ReactNode;actions?:ReactNode}){
 return <div className={'workspace-toolbar'+(actions?' has-actions':'')}>
  <div className="workspace-toolbar-filters">{filters}{meta&&<div className="workspace-toolbar-meta">{meta}</div>}</div>
  <div className="workspace-toolbar-search">{search}</div>
  {actions&&<div className="workspace-toolbar-actions">{actions}</div>}
 </div>;
}

export function WorkspaceSearch({label,placeholder,value,onChange}:{label:string;placeholder:string;value:string;onChange:(value:string)=>void}){
 return <TextInput label={label} isLabelHidden size="sm" placeholder={placeholder} startIcon={<Icon name="search" size="sm"/>} width="100%" value={value} onChange={onChange}/>;
}
