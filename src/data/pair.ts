/**
 * One foreground phone (the only GitHub client) and one temporary PC.
 * Piping Server is an untrusted rendezvous. No credentials or plaintext
 * books go there. The URL fragment is a short-lived bearer invitation.
 */
import type { Transport } from './cloud';
import { validate } from './reconcile';

const encoder = new TextEncoder(), decoder = new TextDecoder();
const text = (v:string) => encoder.encode(v);
type Bytes = Uint8Array<ArrayBuffer>;
const concat = (...parts:Bytes[]) => {
  const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));
  let pos=0;
  for(const p of parts){out.set(p,pos);pos+=p.length}
  return out;
};
function base64(bytes:Bytes){
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}
function bytes(v:string) {
  return Uint8Array.from(atob(v.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
}
const random = (n:number) => crypto.getRandomValues(new Uint8Array(n));
const gen = () => crypto.subtle.generateKey({name:'ECDH',namedCurve:'P-256'},false,['deriveBits']);
const raw = async (pair:CryptoKeyPair) => new Uint8Array(await crypto.subtle.exportKey('raw',pair.publicKey));
const validSize = 13*1024*1024;
const ttl = 120_000;
export const sessionDuration = 30*60_000;
export type Mode='qr'|'link';
export type Ticket={value:string; mode:Mode; expires:number; point:Bytes; id:string; digits:string};
export type Offer={ticket:Ticket; pair:CryptoKeyPair};

export async function parseTicket(value:string, mode:Mode):Promise<Ticket>{
  const fields=/^(qr|link)\.(\d{13})\.([\w-]{32})\.([\w-]{87})$/.exec(value);
  if(!fields||fields[1]!==mode)throw Error('ticket');
  const expires=Number(fields[2]);
  if(expires<=Date.now()||expires>Date.now()+ttl+30_000)throw Error('expired');
  const point=bytes(fields[4]);
  if(point[0]!==4 || point.byteLength!==65)throw Error('ticket');
  const hash=await crypto.subtle.digest('SHA-256',text('namgim-invite-1/'+value));
  const digits=(new DataView(hash).getUint32(0)%1000000).toString().padStart(6,'0');
  return {mode,value,expires,point,id:base64(new Uint8Array(hash)),digits};
}
export async function offer(mode:Mode):Promise<Offer>{
  const pair=await gen();
  const value=[mode,Date.now()+ttl,base64(random(24)),base64(await raw(pair))].join('.');
  return {ticket:await parseTicket(value,mode),pair};
}
export function ticketUrl(ticket:Ticket, href=location.href){
  return new URL('./'+(ticket.mode==='link'?'?shared=1#/join/':'#/pair/')+ticket.value,href).href;
}

export interface Exchange {
  (slot:string, signal:AbortSignal, payload?:Bytes, timeout?:number):Promise<Bytes>;
}
// GET and POST meet on an opaque, single-session URL. No cookies, redirects,
// query strings, page referrer, cache, or third-party script.
export const exchange:Exchange=async(slot,signal,payload,timeout=26000)=>{
  if(signal.aborted)throw Error('closed');
  const stop=new AbortController();
  const cancel=()=>stop.abort();
  signal.addEventListener('abort',cancel,{once:true});
  const timer=setTimeout(cancel,Math.max(1,timeout));
  try {
    const r=await fetch('https://ppng.io/'+slot,{
      method:payload?'POST':'GET',body:payload,credentials:'omit',redirect:'error',
      cache:'no-store',referrerPolicy:'no-referrer',signal:stop.signal
    });
    if(!r.ok||!r.body||Number(r.headers.get('content-length'))>validSize)throw Error('network');
    const reader=r.body.getReader(), chunks:Bytes[]=[];
    let size=0;
    for(;;) {
      const next=await reader.read();
      if(next.done)break;
      size+=next.value.byteLength;
      if(size>validSize){cancel();throw Error('size')}
      chunks.push(new Uint8Array(next.value));
    }
    if(!size)throw Error('network');
    return concat(...chunks);
  } finally {clearTimeout(timer);signal.removeEventListener('abort',cancel)}
};
const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
type Packet={meta:Record<string,unknown>; body:Bytes};
type Session={
  send:(slot:string,meta:Packet['meta'],body?:Bytes,timeout?:number)=>Promise<void>;
  receive:(slot:string,timeout?:number)=>Promise<Packet>;
  signal:AbortSignal;
  ends:number;
};
async function establish(t:Ticket,pair:CryptoKeyPair,other:Bytes){
  const publicKey=await crypto.subtle.importKey('raw',other,{name:'ECDH',namedCurve:'P-256'},false,[]);
  const bits=await crypto.subtle.deriveBits({name:'ECDH',public:publicKey},pair.privateKey,256);
  const material=await crypto.subtle.importKey('raw',bits,'HKDF',false,['deriveKey']);
  // The relay only sees a hash of the invitation. Bind the full invitation
  // (including its random secret) to the ephemeral key agreement.
  const key=await crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:text(t.value),info:text('namgim-pc-1')},
    material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const seal=async(slot:string,meta:Packet['meta'],body=new Uint8Array())=>{
    const iv=random(12);
    const plain=concat(text(JSON.stringify(meta)+'\n'),body);
    const result=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:text(slot)},key,plain);
    return concat(iv,new Uint8Array(result));
  };
  const open=async(slot:string,value:Bytes):Promise<Packet>=>{
    if(value.length<30||value.length>validSize)throw Error('data');
    const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:value.slice(0,12),additionalData:text(slot)},key,value.slice(12));
    const plain=new Uint8Array(data),i=plain.indexOf(10);
    if(i<=0||i>2048)throw Error('data');
    return {meta:JSON.parse(decoder.decode(plain.slice(0,i))),body:plain.slice(i+1)};
  };
  return {seal,open};
}

const used=new WeakSet<Offer>();
export async function pairSession(invite:Offer|Ticket,signal:AbortSignal,pipe:Exchange=exchange):Promise<Session>{
  const t='pair' in invite?invite.ticket:invite;
  const left=()=>t.expires-Date.now();
  if(left()<=0||signal.aborted)throw Error('expired');
  const slot=t.id+'-start';
  let channel:Awaited<ReturnType<typeof establish>>;
  if('pair' in invite){
    if(used.has(invite)) throw Error('used');
    used.add(invite);
    let hello:Bytes|undefined;
    while(!signal.aborted&&left()>0){
      try {hello=await pipe(slot,signal,undefined,Math.min(26000,left()));break}
      catch{if(!signal.aborted)await delay(1100)}
    }
    if(!hello||left()<=0||signal.aborted)throw Error('expired');
    channel=await establish(t,invite.pair,hello.slice(0,65));
    if((await channel.open(slot,hello.slice(65))).meta.join!==t.mode)throw Error('ticket');
  } else {
    const pair=await gen();
    channel=await establish(t,pair,t.point);
    const data=concat(await raw(pair),await channel.seal(slot,{join:t.mode}));
    await pipe(slot,signal,data,Math.min(16000,left()));
  }
  if(left()<=0||signal.aborted)throw Error('expired');
  const ends=Date.now()+sessionDuration;
  const check=()=>{if(signal.aborted||Date.now()>=ends)throw Error('closed')};
  return {
    signal,ends,
    async send(slot,meta,body,timeout){
      check();
      await pipe(t.id+'-'+slot,signal,await channel.seal(slot,meta,body),timeout);
    },
    async receive(slot,timeout){
      check();
      const packet=await channel.open(slot,await pipe(t.id+'-'+slot,signal,undefined,timeout));
      check();
      return packet;
    },
  };
}

const allowedError=['account','auth','private','retry','size','checksum','data','rollback','empty-write'];
// The PC has exactly the same narrow read/write vocabulary as syncLedger.
// It can neither build a GitHub URL nor select a repository, token or headers.
async function serveOne(req:Packet,transport:Transport){
  const {path,method,revision,owner}=req.meta;
  if(typeof path!=='string'||(method!=='GET'&&method!=='PUT'))throw Error('data');
  if(path==='/api/sync'&&method==='GET')return transport(path);
  if(!/^\/api\/(photo|book)\/[0-9a-f]{64}$/.test(path))throw Error('data');
  if(method==='GET')return transport(path);
  if(!req.body.length||req.body.length>12*1024*1024||typeof owner!=='string'||!/^[a-f0-9]{64}$/.test(owner))throw Error('data');
  const headers=new Headers({'x-ledger-owner':owner});
  if(path.startsWith('/api/book/')){
    if(typeof revision!=='string'|| !/^\d{1,12}$/.test(revision))throw Error('data');
    validate(JSON.parse(decoder.decode(req.body)));
    headers.set('x-revision',revision);
  } else {
    const b=req.body;
    if(!((b[0]===255&&b[1]===216&&b[2]===255)||(b[0]===137&&b[1]===80&&b[2]===78&&b[3]===71)||
      (decoder.decode(b.slice(0,4))==='RIFF'&&decoder.decode(b.slice(8,12))==='WEBP')))throw Error('data');
  }
  return transport(path,{method,headers,body:req.body});
}
export async function hostPhone(session:Session,transport:Transport,onRequest:()=>void){
  let high=0;
  while(!session.signal.aborted && Date.now()<session.ends){
    let req:Packet;
    try{req=await session.receive('requests')}
    catch{if(!session.signal.aborted)await delay(650);continue}
    const {seq,id}=req.meta;
    if(typeof seq!=='number'||!Number.isSafeInteger(seq)||seq<=high||typeof id!=='string'||!/^[\w-]{22}$/.test(id))continue;
    high=seq;
    if(session.signal.aborted)return;
    onRequest();
    let error='',body=new Uint8Array();
    try {
      const resp=await serveOne(req,transport);
      body=new Uint8Array(await resp.arrayBuffer());
    }catch(e){
      const reason=e instanceof Error?e.message:'';
      error=allowedError.includes(reason)?reason:'network';
    }
    if(session.signal.aborted)return;
    // Start listening again immediately, even if a previous receiver went away.
    void session.send('reply-'+id,{seq,error},body,14000).catch(()=>{});
  }
}
export function pcTransport(session:Session,onReply:()=>void):Transport{
  let seq=0;
  return async (path,init={})=>{
    const headers=new Headers(init.headers),id=base64(random(16)),current=++seq;
    const body=init.body?new Uint8Array(await new Response(init.body).arrayBuffer()):undefined;
    const request={id,seq:current,path,method:init.method??'GET',owner:headers.get('x-ledger-owner'),revision:headers.get('x-revision')};
    await session.send('requests',request,body,12000);
    const answer=await session.receive('reply-'+id,40000);
    if(answer.meta.seq!==current)throw Error('data');
    onReply();
    if(answer.meta.error)throw Error(String(answer.meta.error));
    return new Response(answer.body);
  };
}
export async function watchEnd(session:Session,slot:'phone'|'pc',end:()=>void){
  while(!session.signal.aborted&&Date.now()<session.ends){
    try{
      const msg=await session.receive('end-'+slot);
      if(msg.meta.stop===true){end();return}
    }catch{if(!session.signal.aborted)await delay(950)}
  }
}
export function sayEnd(session:Session,slot:'phone'|'pc'){
  return session.send('end-'+slot,{stop:true},undefined,2400).catch(()=>{});
}
