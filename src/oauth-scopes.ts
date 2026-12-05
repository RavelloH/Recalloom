/** OAuth scope policy shared by the Worker (/authorize) and the consent page.
 * The URL `scope` parameter is only a request and an initial preset; the owner's final
 * selection on the consent page is the grant. The server still enforces this whitelist
 * and the read/write dependencies, and refresh never widens a grant. */
export const OAUTH_SCOPES=['notes:read','notes:write','memory:read','memory:write'] as const;
export type OAuthScope=typeof OAUTH_SCOPES[number];

export const SCOPE_PRESETS={
 notes:['notes:read','notes:write'],
 readonly:['notes:read'],
 provider:['notes:read','memory:read','memory:write'],
 full:['notes:read','notes:write','memory:read','memory:write']
} as const satisfies Record<string,readonly OAuthScope[]>;
export type ScopePreset=keyof typeof SCOPE_PRESETS|'custom';

const isScope=(value:string):value is OAuthScope=>(OAUTH_SCOPES as readonly string[]).includes(value);
const order=(scopes:Iterable<OAuthScope>)=>OAUTH_SCOPES.filter(s=>new Set(scopes).has(s));

/** Returns the canonical granted scope list, or null when the selection is invalid:
 * unknown scope, no read scope at all, or a write scope without its matching read. */
export function validateScopeSelection(selected:readonly string[]):OAuthScope[]|null{
 if(selected.some(s=>!isScope(s)))return null;
 const set=new Set(selected as OAuthScope[]);
 if(!set.has('notes:read')&&!set.has('memory:read'))return null;
 if(set.has('notes:write')&&!set.has('notes:read'))return null;
 if(set.has('memory:write')&&!set.has('memory:read'))return null;
 return order(set);
}

/** Initial checkbox state. Clients that know nothing about Memory keep the historical
 * default (knowledge read and write offered). Memory is never preselected unless the
 * client asked for it; a Memory-aware client's knowledge request is then taken literally,
 * so a Provider asking for notes:read does not silently receive notes:write. */
export function initialScopeSelection(requested:readonly string[]):OAuthScope[]{
 const asked=new Set(requested.filter(isScope));
 const memory=order([...asked].filter(s=>s.startsWith('memory:')));
 if(!memory.length)return [...SCOPE_PRESETS.notes];
 const notes=order([...asked].filter(s=>s.startsWith('notes:')));
 return validateScopeSelection([...notes,...memory])??validateScopeSelection([...notes,'memory:read',...memory])??[...SCOPE_PRESETS.notes];
}

export function presetOf(scopes:readonly string[]):ScopePreset{
 const key=order(scopes.filter(isScope)).join(' ');
 for(const [name,preset] of Object.entries(SCOPE_PRESETS))if(preset.join(' ')===key)return name as ScopePreset;
 return 'custom';
}

/** Apply one checkbox change while keeping dependencies valid: enabling write enables its
 * read, disabling read disables its write. The caller still validates on submit. */
export function toggleScope(current:readonly OAuthScope[],scope:OAuthScope,enabled:boolean):OAuthScope[]{
 const set=new Set(current);
 const [area,kind]=scope.split(':') as ['notes'|'memory','read'|'write'];
 if(enabled){set.add(scope);if(kind==='write')set.add(`${area}:read`);}
 else{set.delete(scope);if(kind==='read')set.delete(`${area}:write`);}
 return order(set);
}
