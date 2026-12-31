import type {Env} from './types.js';
import {StorageError} from './types.js';

export type SearchSettings={defaultResultLimit:number;maxResultLimit:number};
export const defaultSearchSettings:Readonly<SearchSettings>={defaultResultLimit:10,maxResultLimit:10};

function valid({defaultResultLimit,maxResultLimit}:SearchSettings){
 return Number.isInteger(defaultResultLimit)&&Number.isInteger(maxResultLimit)&&
  defaultResultLimit>=5&&defaultResultLimit<=maxResultLimit&&maxResultLimit<=30;
}

export async function readSearchSettings(env:Env):Promise<SearchSettings>{
 const row=await env.DB.prepare(`SELECT default_result_limit AS defaultResultLimit,max_result_limit AS maxResultLimit
  FROM search_settings WHERE id=1`).first<SearchSettings>();
 if(!row||!valid(row))throw new Error('Search settings singleton missing or invalid');
 return row;
}

export async function saveSearchSettings(env:Env,settings:SearchSettings):Promise<SearchSettings>{
 if(!valid(settings))throw new StorageError('INVALID_ARGUMENT','Search settings require 5 ≤ defaultResultLimit ≤ maxResultLimit ≤ 30, in integers.');
 const saved=await env.DB.prepare(`UPDATE search_settings SET default_result_limit=?,max_result_limit=? WHERE id=1
  RETURNING default_result_limit AS defaultResultLimit,max_result_limit AS maxResultLimit`)
  .bind(settings.defaultResultLimit,settings.maxResultLimit).first<SearchSettings>();
 if(!saved)throw new Error('Search settings singleton missing');
 return saved;
}
