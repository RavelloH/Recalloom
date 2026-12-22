import type { Env } from './types.js';
import { tagGuard } from './tags/catalog.js';

const read = (env: Env) => env.DB.prepare('SELECT auto_tagging,index_paused FROM background_controls WHERE id=1')
  .first<{ auto_tagging: number; index_paused: number }>();

export const autoTaggingEnabled = async (env: Env) => (await read(env))?.auto_tagging !== 0;
export const indexQueuePaused = async (env: Env) => (await read(env))?.index_paused === 1;

export async function setAutoTagging(env: Env, enabled: boolean) {
  await env.DB.prepare('UPDATE background_controls SET auto_tagging=? WHERE id=1').bind(Number(enabled)).run();
  return { enabled };
}

export async function setIndexQueuePaused(env: Env, paused: boolean) {
  await env.DB.prepare('UPDATE background_controls SET index_paused=? WHERE id=1').bind(Number(paused)).run();
  return { paused };
}

/** Discards classifications that were still running when the owner paused tagging. */
export const autoTaggingGuard = (env: Env) =>
  tagGuard(env, 'EXISTS(SELECT 1 FROM background_controls WHERE id=1 AND auto_tagging=1)', []);
