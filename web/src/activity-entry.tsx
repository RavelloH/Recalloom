import {Icon} from './icon';
import React from 'react';
import {Link} from '@tanstack/react-router';

import type {Event} from './types';
import {sharedSourceAttributes,markSharedNavigationSource} from './shared-view-transition';
import {documentDisplayName} from './document-filename';
const verbs:Record<string,string>={create:'创建',update:'更新',tag_auto_update:'更新智能标签',tag_accept_all:'采纳智能标签',tag_restore_suggestion:'恢复标签推荐',tag_create:'创建标签',tag_update:'修改标签',tag_merge:'合并标签',tag_delete:'删除标签',metadata:'修改信息',folder_update:'修改文件夹',tag_add:'添加标签',tag_remove:'移除标签',task_add:'新增任务',task_update:'更新任务',task_remove:'移除任务',restore:'恢复版本',link_add:'添加关联',link_remove:'移除关联',link_restore:'恢复关联',kind_migrate:'转换为文档',memory_create:'新增记忆',memory_correct:'纠正记忆',memory_supersede:'更新记忆',memory_refine:'细化记忆',memory_invalidate:'使记忆失效',memory_confirm:'确认记忆',memory_review:'标记复核',memory_forget:'遗忘记忆',memory_scene_create:'创建场景'};
export function ActivityEntry({item,compact=false,description,revisionLabel}:{item:Event;compact?:boolean;description?:string;revisionLabel?:string}){
 const name=item.resourceName||'已移除的资源';
 const who=item.actorName||(item.actor?.startsWith('web:')?'本人（Web）':item.actor?.startsWith('grant:')?'未识别 Agent':item.actor?.startsWith('system:')?'系统':'未识别的历史操作方');
 const verb=verbs[item.operation||'']||item.operation||'修改';
 const time=item.createdAt?new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(item.createdAt)):'—';
 const entity=item.entityId||item.recordId;
 const memory=item.entityType==='memory'||item.entityType==='memory_scene';
 const kind=item.entityType==='folder'?'folder':'record';
 const sourceKey='activity:'+(item.seq??item.id??'unknown');
 const label=kind==='record'&&!memory?documentDisplayName(name):name;
 const contents=item.entityType==='tag'||memory?name:entity&&item.resourceName
  ?<><span className="rk-shared-text" {...sharedSourceAttributes(kind,entity,sourceKey)}>{label}</span>{kind==='record'&&/\.md$/i.test(name)&&<span className="rk-shared-extension">{name.slice(-3)}</span>}</>
  :name;
 return <div className={compact?'recent-entry':'activity-row'} data-activity-seq={item.seq}>
   <span className="activity-icon"><Icon name={item.operation==='create'||item.operation==='task_add'||item.operation==='memory_create'||item.operation==='memory_scene_create'?'created':item.operation==='restore'||item.operation==='link_restore'?'restore':item.operation==='task_remove'||item.operation==='tag_remove'||item.operation==='memory_forget'?'trash':item.operation==='link_add'?'link':item.operation==='link_remove'?'unlink':'updated'} size="md"/></span>
   <div className="activity-main"><div className="activity-summary"><span className="activity-actor">{who}</span> <span className="muted activity-verb">{verb}</span> {entity&&item.resourceExists!==false&&item.resourceName&&item.resourceName!=='已移除的资源'?(memory?<Link to="/memory" className="activity-resource">{name}</Link>:item.entityType==='tag'?<Link to="/tags/$tagId" params={{tagId:entity}} className="activity-resource">{name}</Link>:item.entityType==='folder'?<Link to="/library/$folderId" params={{folderId:entity}} className="activity-resource" onClick={()=>markSharedNavigationSource(sourceKey)}>{contents}</Link>:<Link to="/records/$recordId" params={{recordId:entity}} className="activity-resource" onClick={()=>markSharedNavigationSource(sourceKey)}>{contents}</Link>):<span className="activity-resource">{name}</span>}</div>
   {!compact&&<div className="muted tiny activity-description">{[description,item.actorKind==='system'?'系统操作':item.entityType==='folder'?'文件夹':item.entityType==='tag'?'标签':item.entityType==='memory'?'记忆':item.entityType==='memory_scene'?'场景':'记录',revisionLabel??(item.revision!=null?'R'+item.revision:null),item.clientName&&item.actorName!==item.clientName?item.clientName:null].filter(Boolean).join(' · ')}</div>}</div>
   <time className="muted tiny" title={item.createdAt||''}>{time}</time>
 </div>;
}
