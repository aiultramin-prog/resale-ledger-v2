import { gzipSync,gunzipSync } from 'fflate';
import type { Repo } from './repo';

export type Settings={owner:string;repo:string;token:string};
type File={sha:string;content:string;encoding:string;size:number};
type Header={revision:number;owner:string;digest:string;updated:number;records:number};
const utf=new TextEncoder(), dec=new TextDecoder();
const hex=(a:ArrayBuffer)=>Array.from(new Uint8Array(a),x=>x.toString(16).padStart(2,'0')).join('');
const digest=async(a:Uint8Array)=>hex(await crypto.subtle.digest('SHA-256',new Uint8Array(a)));
function encode(bytes:Uint8Array){
  let data='';
  for(let i=0;i<bytes.length;i+=16384)data+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(data);
}
const decode=(s:string)=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const result=(value:unknown)=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
const goodHash=/^[0-9a-f]{64}$/;
const recordPath='namgim-v2/state.json';
export const defaultRepo='namgim-data';
export const defaultOwner='aiultramin-prog';
export function githubTransport(cfg:Settings){
  const {owner,repo,token}=cfg;
  if(!/^[\w-]{1,39}$/.test(owner)||!/^[\w-][\w.-]{0,99}$/.test(repo)||!token.startsWith('github_pat_'))throw Error('auth');
  const name=owner+'/'+repo;
  const root='https://api.github.com/repos/'+name;
  let key='',hash='',last:Header|undefined,loaded:Uint8Array|undefined;
  async function api(path:string,method='GET',payload?:object,optional=false){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),30000);
    try{
      const resp=await fetch(root+path,{method,headers:{'Accept':'application/vnd.github+json','Authorization':'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28',...(payload?{'Content-Type':'application/json'}:{})},credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',redirect:'error',signal:controller.signal,body:payload?JSON.stringify(payload):undefined});
      if(resp.status===404&&optional)return null;
      if(resp.status===409||resp.status===422)throw Error('retry');
      if(resp.status===401||resp.status===403||resp.status===404)throw Error('auth');
      if(!resp.ok)throw Error('network');
      return resp.json();
    }finally{clearTimeout(timer)}
  }
  async function checkPrivate(){
    const info=await api('');
    if(info.private!==true||info.visibility!=='private'||info.full_name?.toLowerCase()!==name.toLowerCase()||info.fork||info.archived||!Number.isSafeInteger(info.id))throw Error('private');
    const id=await digest(utf.encode('namgim-github-repo:'+info.id));
    if(key&&id!==key) throw Error('account');
    key=id;
  }
  async function readBytes(file:File){
    if(!file || !/^[0-9a-f]{40,64}$/.test(file.sha)||!file.size||file.size>18*1024*1024)throw Error('data');
    const data=file.encoding==='base64'?file:await api('/git/blobs/'+file.sha);
    if(data.sha!==file.sha||data.encoding!=='base64'||!data.content)throw Error('data');
    const v=decode(data.content);
    if(v.byteLength!==file.size)throw Error('data');
    return v;
  }
  async function getHead(){
    await checkPrivate();
    const file=await api('/contents/'+recordPath,'GET',undefined,true) as File|null;
    if(!file){
      // A missing file can also mean insufficient contents access. Confirm root is readable.
      const entries=await api('/contents');
      if(!Array.isArray(entries)||entries.some(x=>x.name==='namgim-v2'&&x.type!=='dir'))throw Error('data');
      hash='';loaded=undefined;
      last={revision:0,digest:'',updated:0,owner:key,records:0};
    }else if(file.sha!==hash || !last){
      const envelope=JSON.parse(dec.decode(await readBytes(file)));
      const {format,head,payload}=envelope;
      if(head?.owner!==key)throw Error('account');
      if(format!=='namgim-github-v1'||!goodHash.test(head.digest)||!Number.isSafeInteger(head.revision)||head.revision<=0||typeof payload!=='string')throw Error('data');
      const bytes=gunzipSync(decode(payload));
      if(bytes.length>12*1024*1024 || await digest(bytes)!==head.digest)throw Error('checksum');
      loaded=bytes;last=head;hash=file.sha;
    }
    return result(last);
  }
  return async(path:string,init:RequestInit={})=>{
    if(path==='/api/sync')return getHead();
    const m=path.match(/^\/api\/(book|photo)\/([a-f0-9]{64})$/);
    if(!last||!m||!key)throw Error('data');
    const id=m[2], isBook=m[1]==='book', photoPath='/contents/namgim-photos/'+id+'.bin';
    if(init.method!=='PUT'){
      if(isBook){
        if(id!==last.digest||!loaded)throw Error('retry');
        return new Response(new Uint8Array(loaded));
      }
      const bytes=await readBytes(await api(photoPath));
      if(await digest(bytes)!==id)throw Error('checksum');
      return new Response(bytes);
    }
    const headers=new Headers(init.headers);
    if(headers.get('x-ledger-owner')!==key)throw Error('account');
    const bytes=new Uint8Array(await new Response(init.body).arrayBuffer());
    if(bytes.length>12*1024*1024)throw Error('size');
    if(await digest(bytes)!==id)throw Error('checksum');
    await checkPrivate();
    if(!isBook){
      const found=await api(photoPath,'GET',undefined,true);
      if(found){
        if(await digest(await readBytes(found))!==id)throw Error('checksum');
      }else await api(photoPath,'PUT',{message:'남김 사진 보관',content:encode(bytes)});
      return result({ok:true});
    }
    if(!headers.has('x-revision')||Number(headers.get('x-revision'))!==last.revision)throw Error('retry');
    const book=JSON.parse(dec.decode(bytes));
    if(book.format!=='namgim-sync-1'||book.ledger!=='main')throw Error('data');
    const records=book.items.length+book.lots.length+book.expenses.length;
    if(last.records&&!records)throw Error('empty-write');
    const head:Header={owner:key,digest:id,revision:last.revision+1,records,updated:Date.now()};
    const content=encode(utf.encode(JSON.stringify({format:'namgim-github-v1',head,payload:encode(gzipSync(bytes,{level:4}))})));
    const out=await api('/contents/'+recordPath,'PUT',{message:'남김 장부 동기화',content,...(hash?{sha:hash}:{})});
    if(!out?.content?.sha)throw Error('data');
    hash=out.content.sha;last=head;loaded=bytes;
    return result(head);
  };
}

// Device-only connection. Never serialized by export, sync, clipboard or URL.
type Vault={secret:CryptoKey;iv:Uint8Array<ArrayBuffer>;bytes:ArrayBuffer};
export async function remember(repo:Repo,cfg:Settings|null){
  if(repo.opts.temporary||repo.opts.kind!=='main')return;
  if(!cfg){await repo.db.cloud.delete('github');return}
  const secret=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const bytes=await crypto.subtle.encrypt({name:'AES-GCM',iv},secret,utf.encode(JSON.stringify(cfg)));
  await repo.db.cloud.put({key:'github',value:{secret,iv,bytes}});
}
export async function recall(repo:Repo):Promise<Settings|null>{
  if(repo.opts.temporary||repo.opts.kind!=='main')return null;
  const vault=(await repo.db.cloud.get('github'))?.value as Vault|undefined;
  if(!vault)return null;
  const decoded=await crypto.subtle.decrypt({name:'AES-GCM',iv:vault.iv},vault.secret,vault.bytes);
  return JSON.parse(dec.decode(decoded));
}
