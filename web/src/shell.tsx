import {Icon} from './icon';
import {BrandMark} from './brand-mark';
import {NavRow} from './nav-row';
import React,{useEffect,useRef,useState} from 'react';
import {Link,useNavigate,useRouterState} from '@tanstack/react-router';
import {useQueryClient} from '@tanstack/react-query';
import {IconButton} from '@astryxdesign/core/IconButton';
import {SideNav} from '@astryxdesign/core/SideNav';
import {MobileNav} from '@astryxdesign/core/MobileNav';
import {Spinner} from '@astryxdesign/core/Spinner';
import {Kbd} from '@astryxdesign/core/Kbd';

import {api} from './api';
import {useAppearance} from './theme';
import {clearAllSessionDrafts,hasSessionDrafts,hasActiveEditorDirty,approveLogoutNavigation} from './session-drafts';
import {useConfirmDialog} from './confirm-dialog';
import {menu} from './navigation';
import {PageTree} from './page-tree';
// Load the sizeable command palette only on first use; retain it after closing
// so its dismissal animation and in-memory search state still behave normally.
const loadQuickSwitcher=()=>import('./command-palette');
const QuickSwitcher=React.lazy(()=>loadQuickSwitcher().then(module=>({default:module.QuickSwitcher})));
import {TopbarSlotProvider} from './topbar-slot';
import {clearRecentPages} from './recent-pages';
import {OverlayScroll} from './scrollbars';
import {PageTransition} from './page-transition';
import {useFullWidth} from './preferences';
import {WorkspacePanels} from './workspace-panels';

const bottomLinks=menu.filter(item=>['/','/library','/tasks','/feed','/search'].includes(item.to));
/** Section name for the compact topbar: the longest menu prefix that owns the path. */
const sectionName=(pathname:string)=>menu.filter(item=>item.to==='/'?pathname==='/':pathname===item.to||pathname.startsWith(item.to+'/'))
 .sort((a,b)=>b.to.length-a.to.length)[0]?.name;
const quickLinks=menu.filter(item=>['/','/tasks','/feed','/memory','/tags','/collections','/activity','/archive','/graph'].includes(item.to));
const appleShortcut=typeof navigator!=='undefined'&&/Mac|iPhone|iPad/.test(navigator.platform);

export function Shell({children}:{children:React.ReactNode}){
 const [collapsed,setCollapsed]=useState(()=>localStorage.getItem('recalloom:sidebar')==='collapsed');
 const [viewportWidth,setViewportWidth]=useState(()=>window.innerWidth);
 const isMobile=viewportWidth<=720;
 const [mobileOpen,setMobileOpen]=useState(false),[commands,setCommands]=useState(false),[paletteActivated,setPaletteActivated]=useState(false),[scrolled,setScrolled]=useState(false);
 const [slotStart,setSlotStart]=useState<HTMLDivElement|null>(null),[slotEnd,setSlotEnd]=useState<HTMLDivElement|null>(null);
 const scroller=useRef<HTMLDivElement|null>(null);
 const pendingSidebarLink=useRef<HTMLAnchorElement|null>(null);
 const replayingSidebarLink=useRef(false);
 const sidebarExitFallback=useRef<number|null>(null);
 const mobileNavigation=useRef<HTMLDialogElement>(null);
 const {confirm:askConfirm,confirmation}=useConfirmDialog();
 const navigate=useNavigate();const qc=useQueryClient();const {mode,setMode}=useAppearance();
 // Key on the rendered leaf match: the outgoing page stays mounted while the next one loads,
 // and the incoming page mounts exactly once (resolvedLocation lags the match swap by a tick).
 const pathname=useRouterState({select:state=>state.matches[state.matches.length-1]?.pathname??state.location.pathname});
 const fullWidth=useFullWidth();
 useEffect(()=>{try{localStorage.setItem('recalloom:sidebar',collapsed?'collapsed':'open');}catch{ /* storage may be unavailable */ }},[collapsed]);
 const cycleTheme=()=>setMode(mode==='system'?'light':mode==='light'?'dark':'system');
 const themeName=mode==='system'?'跟随系统':mode==='light'?'浅色':'深色';
 const closeMobile=()=>setMobileOpen(false);
 useEffect(()=>{
  const resize=()=>{setViewportWidth(window.innerWidth);if(window.innerWidth>720)setMobileOpen(false);};
  window.addEventListener('resize',resize);
  return()=>window.removeEventListener('resize',resize);
 },[]);
 const finishSidebarNavigation=()=>{
  if(sidebarExitFallback.current!==null){
   window.clearTimeout(sidebarExitFallback.current);
   sidebarExitFallback.current=null;
  }
  const anchor=pendingSidebarLink.current;
  pendingSidebarLink.current=null;
  if(!anchor?.isConnected)return;
  // Replay the original TanStack Link click after the drawer has completely
  // left the screen. This preserves params, search, preloading and history
  // semantics without duplicating or re-implementing route navigation.
  replayingSidebarLink.current=true;
  try{anchor.click();}finally{replayingSidebarLink.current=false;}
 };
 useEffect(()=>{
  const dialog=mobileNavigation.current;
  if(!dialog)return;
  dialog.addEventListener('close',finishSidebarNavigation);
  return()=>dialog.removeEventListener('close',finishSidebarNavigation);
 },[isMobile]);
 const onSidebarClickCapture=(event:React.MouseEvent<HTMLElement>)=>{
  if(!mobileOpen||replayingSidebarLink.current||event.defaultPrevented||
   event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
  const target=event.target;
  const anchor=target instanceof Element?target.closest<HTMLAnchorElement>('a[href]'):null;
  if(!anchor||!event.currentTarget.contains(anchor)||anchor.hasAttribute('download')||
   (anchor.target&&anchor.target!=='_self')||anchor.origin!==location.origin)return;
  event.preventDefault();
  event.stopPropagation();
  pendingSidebarLink.current=anchor;
  setMobileOpen(false);
  if(sidebarExitFallback.current!==null)window.clearTimeout(sidebarExitFallback.current);
  // MobileNav owns modal focus, Escape and its exit. Wait for the native
  // close event before taking a route snapshot; reduced motion follows it too.
  sidebarExitFallback.current=window.setTimeout(()=>{
   if(!mobileNavigation.current?.open)finishSidebarNavigation();
  },520);
 };
 useEffect(()=>()=>{if(sidebarExitFallback.current!==null)window.clearTimeout(sidebarExitFallback.current);},[]);
 // Prewarm the sizeable palette after the shell has painted. On first click
 // the Dialog's built-in open animation then runs without a cold chunk delay.
 useEffect(()=>{
  if(typeof window.requestIdleCallback==='function'){
   const handle=window.requestIdleCallback(()=>{void loadQuickSwitcher().catch(()=>{});},{timeout:1800});
   return()=>window.cancelIdleCallback(handle);
  }
  const handle=window.setTimeout(()=>{void loadQuickSwitcher().catch(()=>{});},500);
  return()=>window.clearTimeout(handle);
 },[]);
 useEffect(()=>{const handler=(event:KeyboardEvent)=>{
  const mod=event.ctrlKey||event.metaKey;
  if(mod&&event.key.toLowerCase()==='k'){event.preventDefault();setPaletteActivated(true);setCommands(v=>!v);}
  if(mod&&event.key==='\\'){event.preventDefault();setCollapsed(v=>!v);}
 };window.addEventListener('keydown',handler);return()=>window.removeEventListener('keydown',handler);},[]);
 // The top bar gains its separator only once content scrolls beneath it.
 useEffect(()=>{const el=scroller.current;if(!el)return;const sync=()=>setScrolled(el.scrollTop>2);el.addEventListener('scroll',sync,{passive:true});sync();return()=>el.removeEventListener('scroll',sync);},[]);
 const logout=async()=>{if((hasSessionDrafts()||hasActiveEditorDirty())&&!(await askConfirm({title:'退出并清除草稿？',description:'本标签页仍有未保存草稿。退出登录将删除这些草稿，此操作无法撤销。',actionLabel:'退出并清除',destructive:true})))return;approveLogoutNavigation(true);try{await api('/auth/logout',{method:'POST'});clearAllSessionDrafts();clearRecentPages();qc.clear();await navigate({to:'/login'});}finally{approveLogoutNavigation(false);}};
 const brand=<div className="brand"><BrandMark className="brand-mark"/><span className="brand-name">Recalloom</span>
   <IconButton className="sidebar-collapse" variant="ghost" size="sm" label="折叠侧边栏" icon={<Icon name="chevronsLeft"/>} onClick={()=>setCollapsed(true)}/>
  </div>;
 const sidebar=<SideNav className={'sidebar'+(isMobile?' sidebar-mobile':'')+(mobileOpen?' mobile-open':'')} aria-label="侧边栏"
  onClickCapture={onSidebarClickCapture}
  header={brand}
  footer={<div className="sidebar-footer">
   <NavRow to="/settings" icon="settings" label="设置" onClick={closeMobile}/>
   <NavRow icon="sunMoon" label={'主题：'+themeName} title="切换主题：跟随系统 → 浅色 → 深色" onClick={cycleTheme}/>
   <NavRow icon="logout" label="退出登录" className="is-danger" onClick={()=>void logout()}/>
  </div>}>
  <OverlayScroll className="sidebar-scroll" axis="y">
   <div className="sidebar-quick">
    <NavRow icon="search" label="搜索" className="nav-search" trailing={<Kbd className="nav-kbd" keys="mod+k" style={{gap:appleShortcut?0:'.25em'}}/>} onPointerEnter={()=>{void loadQuickSwitcher().catch(()=>{});}} onFocus={()=>{void loadQuickSwitcher().catch(()=>{});}} onClick={()=>{closeMobile();setPaletteActivated(true);setCommands(true);}}/>
    <nav aria-label="主导航" className="nav-list">{quickLinks.map(({to,name,icon})=><NavRow key={to} to={to} icon={icon} label={name} onClick={closeMobile} exact={to==='/'}/>)}</nav>
   </div>
   <PageTree onNavigate={closeMobile}/>
  </OverlayScroll>
 </SideNav>;
 return <div className={'shell'+(collapsed?' sidebar-collapsed':'')} data-scrolled={scrolled||undefined} data-width={fullWidth?'full':undefined}>
 {isMobile?<MobileNav className="rk-mobile-nav" ref={mobileNavigation} side="start" label="侧边栏"
  width={Math.min(290,viewportWidth*.85)} isOpen={mobileOpen} onOpenChange={setMobileOpen}>{sidebar}</MobileNav>:sidebar}
 <WorkspacePanels><header className="topbar">
  <div className="topbar-left">
   <IconButton className="mobile-menu" variant="ghost" label="打开导航" icon={<Icon name="menu2"/>} onClick={()=>{
    if(sidebarExitFallback.current!==null)window.clearTimeout(sidebarExitFallback.current);
    sidebarExitFallback.current=null;
    pendingSidebarLink.current=null;
    setMobileOpen(true);
   }}/>
   {collapsed&&<IconButton className="desktop-toggle" variant="ghost" size="sm" label="展开侧边栏" icon={<Icon name="layoutSidebarLeftExpand"/>} onClick={()=>setCollapsed(false)}/>}
   <span className="topbar-title">{sectionName(pathname)??'Recalloom'}</span>
   <div className="topbar-slot topbar-slot-start" ref={setSlotStart}/>
  </div>
  <div className="topbar-actions"><div className="topbar-slot topbar-slot-end" ref={setSlotEnd}/></div>
 </header><main className="main-content">
  <OverlayScroll className="main-scroll-host" axis="y" persistent viewportClassName="main-scroll" viewportRef={scroller} viewportProps={{role:'region','aria-label':'页面内容',tabIndex:-1}}>
   <TopbarSlotProvider slots={{start:slotStart,end:slotEnd}}>
    <PageTransition><div key={pathname} className="route-stage">{children}</div></PageTransition>
   </TopbarSlotProvider>
  </OverlayScroll>
 </main></WorkspacePanels>
 <nav className="bottom-nav" aria-label="底部导航">{bottomLinks.map(({to,name,icon})=><Link key={to} to={to} className="bottom-link" activeOptions={{exact:to==='/'}} activeProps={{className:'bottom-link active'}}><Icon name={icon} size="lg"/><span>{name}</span></Link>)}</nav>
 {paletteActivated&&<React.Suspense fallback={commands?<div className="palette-loading" role="status"><Spinner size="sm" label="正在打开搜索…"/></div>:null}><QuickSwitcher isOpen={commands} onOpenChange={setCommands}/></React.Suspense>}
 {confirmation}
 </div>;
}
