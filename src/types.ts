import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  VECTORIZE: VectorizeIndex;
  /** Optional dedicated Memory index (512d cosine). Missing: Memory recall degrades to D1-only. */
  MEMORY_VECTORIZE?: VectorizeIndex;
  AI: Ai;
  ASSETS?: Fetcher;
  INDEX_QUEUE?: Queue<{token:string}>;
  MAIN_SECRET?: string;
  MCP_AUTH_SECRET?: string;
  MCP_BASE_URL?: string;
  /** Local E2E only: literal "false" disables Web login rate limiting on loopback. Defaults on. */
  WEB_AUTH_RATE_LIMIT_ENABLED?: string;
  /** Local fixture only: never call paid embedding services from browser regressions. */
  INDEX_BACKGROUND_ENABLED?: string;
  SEARCH_V2_HYBRID?: 'true'|'false';
  SEARCH_V2_LEXICAL_BACKGROUND?: 'true'|'false';
}
export type RecordKind = 'document' | 'task_list';
export type RecordStatus = 'draft' | 'active' | 'completed' | 'superseded' | 'archived';
export type TaskStatus = 'todo' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
export interface StoredRecord {
  id: string;
  folder_id: string | null;
  name: string;
  kind: RecordKind;
  status: RecordStatus;
  description: string;
  created_at: string;
  updated_at: string;
  metadata_revision: number;
  archived_from_path: string | null;
  archived_from_folder_id: string | null;
  archived_at: string | null;
  content: string;
  history_metadata: string;
  revision: number;
  content_sha256: string;
}
export interface Task {
  id: string;
  title: string;
  details: string;
  status: TaskStatus;
  priority: number;
}
export type TaskCounts = Record<TaskStatus,number>;
export interface TaskListSummary {
  id:string;
  name:string;
  path:string;
  folderId:string|null;
  status:RecordStatus;
  revision:number;
  order:'priority'|'manual';
  counts:TaskCounts;
  total:number;
}
export interface TaskViewItem extends Task {
  recordId:string;
  position:number;
  boardPosition:number;
  updatedAt:string;
  list:TaskListSummary;
}
export type EditInput =
  | { mode: 'replace'; oldText: string; newText: string; expectedReplacements?: number }
  | { mode: 'replace_many'; replacements: Array<{oldText: string;newText: string;expectedReplacements?: number}> }
  | { mode: 'patch'; patch: string }
  | { mode: 'lines'; operations: Array<{action: 'insert' | 'replace' | 'delete'; start: number; end?: number; content?: string}> };

export class StorageError extends Error {
  constructor(public code:string,message=code,public details?:unknown){super(message);this.name='StorageError';}
}
