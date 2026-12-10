import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {watchFile,unwatchFile} from 'node:fs';
import path from 'node:path';

const scope='OURS Codex auth backup v1';
const keyFor=key=>createHash('sha256').update(scope+'\0'+key).digest();
function validate(raw){
  if(typeof raw!=='string'||Buffer.byteLength(raw)>40000)throw new Error('invalid_auth_file');
  const data=JSON.parse(raw);
  if((data?.auth_mode && data.auth_mode!=='chatgpt')||data.OPENAI_API_KEY||!data.tokens?.access_token||!data.tokens?.refresh_token)throw new Error('invalid_auth_file');
  return raw;
}
export function encryptAuth(raw,key){
  validate(raw);
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',keyFor(key),iv);
  cipher.setAAD(Buffer.from(scope));
  const ciphertext=Buffer.concat([cipher.update(raw,'utf8'),cipher.final()]);
  return {v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64'),updatedAt:Date.now()};
}
export function decryptAuth(data,key){
  if(data?.v!==1)throw new Error('invalid_auth_backup');
  const decipher=createDecipheriv('aes-256-gcm',keyFor(key),Buffer.from(data.iv,'base64'));
  decipher.setAAD(Buffer.from(scope));
  decipher.setAuthTag(Buffer.from(data.tag,'base64'));
  return validate(Buffer.concat([decipher.update(Buffer.from(data.ciphertext,'base64')),decipher.final()]).toString('utf8'));
}

export function createAuthStore({home,key,url,fetchImpl=fetch,log=console.log}){
  const file=path.join(home,'auth.json');
  let savedHash='',inflight=null,restorePromise=null,retryTimer=null;
  const fingerprint=raw=>createHash('sha256').update(raw).digest('hex');
  const call=(method,body)=>fetchImpl(url,{method,redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
  async function restore(){
    if(restorePromise)return restorePromise;
    restorePromise=(async()=>{
      try{validate(await readFile(file,'utf8'));return true;}catch{}
      try{
        const res=await call('GET');
        if(res.status===404)return false;
        if(!res.ok)throw new Error('backup_unavailable');
        const raw=decryptAuth(await res.json(),key);
        await mkdir(home,{recursive:true,mode:0o700});
        // Do not overwrite a new login that completed during the fetch.
        try{validate(await readFile(file,'utf8'));return true;}catch{}
        await writeFile(file+'.restore',raw,{mode:0o600});
        await rename(file+'.restore',file);
        savedHash=fingerprint(raw);
        log('[auth-store] encrypted login restored');
        return true;
      }catch{log('[auth-store] restore unavailable; login may be required');return false;}
    })();
    try{return await restorePromise;}finally{restorePromise=null;}
  }
  async function backup(){
    if(inflight)return inflight;
    inflight=(async()=>{
      try{
        const raw=validate(await readFile(file,'utf8')),hash=fingerprint(raw);
        if(hash===savedHash)return true;
        const res=await call('PUT',encryptAuth(raw,key));
        if(!res.ok)throw new Error('backup_unavailable');
        savedHash=hash;
        log('[auth-store] encrypted login saved');
        return true;
      }catch{log('[auth-store] backup unavailable; will retry');return false;}
    })();
    try{return await inflight;}finally{inflight=null;}
  }
  function start(){
    watchFile(file,{interval:3000,persistent:false},()=>{void backup();});
    // Retry failed writes and capture token refreshes without retaining plaintext.
    retryTimer=setInterval(async()=>{try{await readFile(file);void backup();}catch{}},60000);
    retryTimer.unref();
  }
  function stop(){unwatchFile(file);clearInterval(retryTimer);}
  return {restore,backup,start,stop};
}
