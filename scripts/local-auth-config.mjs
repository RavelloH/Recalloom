import {readFileSync} from 'node:fs';

/** Normalize the effective key for existing local fixture parsers. */
export function readLocalAuthVars(){
 if(process.env.RECALLOOM_E2E_EPHEMERAL_AUTH==='true'){
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.RECALLOOM_TEST_BASE??'')||!process.env.RECALLOOM_TEST_STATE||!process.env.RECALLOOM_TEST_SECRET)throw Error('Ephemeral authentication requires an isolated loopback test runner');
  return 'MAIN_SECRET='+process.env.RECALLOOM_TEST_SECRET+'\nMCP_AUTH_SECRET='+process.env.RECALLOOM_TEST_SECRET+'\n';
 }
 const source=readFileSync('.dev.vars','utf8');
 const main=/^\s*MAIN_SECRET\s*=(.*)$/m.exec(source);
 if(!main)return source;
 return source.replace(/^\s*MCP_AUTH_SECRET\s*=.*$/gm,'')+'\nMCP_AUTH_SECRET='+main[1]+'\n';
}
