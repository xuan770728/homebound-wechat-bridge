import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {encryptAuth,decryptAuth,createAuthStore} from './auth-store.mjs';
const key='test-only-bridge-secret-at-least-24';
const raw=JSON.stringify({tokens:{access_token:'test-access',refresh_token:'test-refresh'},OPENAI_API_KEY:null});

test('credentials are encrypted, authenticated and bound to the bridge key',()=>{
  const a=encryptAuth(raw,key),b=encryptAuth(raw,key);
  assert.notEqual(a.ciphertext,b.ciphertext);
  assert.ok(!JSON.stringify(a).includes('test-access'));
  assert.equal(decryptAuth(a,key),raw);
  assert.throws(()=>decryptAuth(a,'different-key'));
  assert.throws(()=>decryptAuth({...a,ciphertext:Buffer.from('tamper').toString('base64')},key));
  assert.throws(()=>encryptAuth(JSON.stringify({OPENAI_API_KEY:'test-api-key'}),key));
});

test('a fresh instance restores encrypted login; refresh writes persist, local login is never overwritten',async()=>{
  const home=await mkdtemp(path.join(tmpdir(),'ours-auth-test-'));let saved=encryptAuth(raw,key),writes=0;
  const log=[];
  const fetchImpl=async(url,opts)=>{
    assert.equal(opts.redirect,'error');
    if(opts.method==='PUT'){saved=JSON.parse(opts.body);writes++;return Response.json({ok:true});}
    return Response.json(saved);
  };
  try{
    const store=createAuthStore({home,key,url:'https://fixture.test/auth-state',fetchImpl,log:s=>log.push(s)});
    assert.equal(await store.restore(),true);
    assert.equal(await readFile(path.join(home,'auth.json'),'utf8'),raw);
    assert.equal((await stat(path.join(home,'auth.json'))).mode&0o777,0o600);
    await store.backup();assert.equal(writes,0);
    const refreshed=raw.replace('test-access','refreshed-access');
    await writeFile(path.join(home,'auth.json'),refreshed);
    await store.backup();assert.equal(writes,1);assert.equal(decryptAuth(saved,key),refreshed);
    saved=encryptAuth(raw,key);await store.restore();
    assert.equal(await readFile(path.join(home,'auth.json'),'utf8'),refreshed);
    assert.ok(log.every(s=>!s.includes('test-access')&&!s.includes('refreshed-access')));
  }finally{await rm(home,{recursive:true,force:true});}
});
