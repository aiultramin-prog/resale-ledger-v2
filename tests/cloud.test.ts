/// <reference types="node" />
import {expect,test} from 'vitest';

import {readFileSync} from 'node:fs';
import {IDBFactory,IDBKeyRange} from 'fake-indexeddb';
import {LedgerDB} from '../src/data/db';
import {Repo} from '../src/data/repo';
import {syncLedger} from '../src/data/cloud';
import {parseV1,planV1Import,applyV1Import} from '../src/data/importV1';
let n=0;
async function open(temp=false){
 const db=new LedgerDB('isolated'+ ++n,temp?{indexedDB:new IDBFactory(),IDBKeyRange}:undefined);
 await db.open();
 const repo=new Repo(db,{kind:'main',deviceId:db.name,temporary:temp});
 await repo.ensureInitialized();
 return repo;
}
import {vi,afterEach} from 'vitest';
import {githubTransport,recall,remember} from '../src/data/github';
import {exportBackup} from '../src/data/backup';
afterEach(()=>vi.unstubAllGlobals());
function cloud(){
 const files=new Map<string,{sha:string;content:string;size:number;encoding:string}>();
 let writes=0;
 let id=1504197893;
 let visible=false;
 const name='fixture/fixtures';
 const root='https://api.github.com/repos/'+name;
 vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
  if(!url.startsWith(root))throw Error('blocked');
  const path=url.slice(root.length);
  if(!path)return Response.json({id,private:!visible,visibility:visible?'public':'private',full_name:name});
  if(path==='/contents')return Response.json([{name:'README.md'}]);
  const file=files.get(path);
  if(init.method==='PUT'){
    const {sha,content}=JSON.parse(String(init.body));
    if(file?.sha!==sha)return Response.json({},{status:409});
    const entry={sha:(++writes).toString(16).padStart(40,'a'),size:atob(content).length,encoding:'base64',content};
    files.set(path,entry);
    return Response.json({content:entry});
  }
  return file?Response.json(file):Response.json({},{status:404});
 });
 const connect=()=>githubTransport({owner:'fixture',repo:'fixtures',token:'github_pat_'+'test'});
 const sync=(repo:Repo)=>syncLedger(repo,undefined,connect());
 return {files,sync,connect,calls:()=>writes,change:()=>{id++},expose:()=>{visible=true}};
}
const day='2026-11-02';
async function add(repo:Repo,name='A',price=300){
 return (await repo.createItem({name,categoryId:'other',usage:'resale',buy:{date:day,price}})).result[0];
}
test('a new empty phone never seeds an empty cloud; two phones, shared PC and photo changes converge',async()=>{
 const c=cloud(), a=await open(), b=await open(), pc=await open(true);
 expect((await c.sync(b)).phase).toBe('empty');
 expect(c.calls()).toBe(0);
 const it=await add(a);
 await a.setPhoto(it.id,it.rev,{blob:new Blob(['abc']),thumb:new Blob(['b']),width:3,height:2,bytes:4});
 await c.sync(a);await c.sync(b);
 expect(await (await b.db.photos.toArray())[0].blob.text()).toBe('abc');
 await b.sell(it.id,2,{date:day,price:450});
 await c.sync(b);await c.sync(pc);await c.sync(a);
 expect((await a.computeNow()).totals.netProfit).toBe(150);
 expect((await pc.computeNow()).totals.netProfit).toBe(150);
 expect(c.calls()).toBe(4);
 await pc.createExpense({name:'taxi',amount:50,date:day});await c.sync(pc);
 await c.sync(b);expect((await b.computeNow()).totals.netProfit).toBe(100);
 await b.removePhoto(it.id,3);await c.sync(b);await c.sync(a);
 expect(await a.db.photos.count()).toBe(0);
 await a.deleteItem(it.id,4);await c.sync(a);await c.sync(b);
 expect((await b.computeNow()).active.length).toBe(0);
});
test('both offline devices allocate the same number and reconcile distinct additions',async()=>{
 const c=cloud(),a=await open(),b=await open();
 await add(a);await c.sync(a);await c.sync(b);
 await add(a,'B');await add(b,'C');
 await Promise.all([c.sync(b),c.sync(a)]);
 await c.sync(a);await c.sync(b);
 expect(await a.db.items.toArray()).toEqual(await b.db.items.toArray());
 expect(new Set((await b.db.items.toArray()).map(x=>x.code)).size).toBe(3);
 expect((await add(b,'D')).code).toBe('N-0004');
});
test('edit vs deletion blocks until a choice and retains the pre-merge snapshot',async()=>{
 const c=cloud(),a=await open(),b=await open();
 const it=await add(a);await c.sync(a);await c.sync(b);
 await a.deleteItem(it.id,1);await c.sync(a);
 await b.updateItem(it.id,1,{memo:'keep this'});
 const s=await c.sync(b);
 expect(s.phase).toBe('conflict');
 expect((await b.db.items.get(it.id))!.memo).toBe('keep this');
 expect(c.calls()).toBe(2);
 await syncLedger(b,{...s,choices:{[s.conflicts![0].key]:'remote'}},c.connect());
 expect((await b.computeNow()).active.length).toBe(0);
 expect((await b.db.snapshots.toArray()).some(x=>x.json.includes('keep this'))).toBe(true);
});
test('writes during upload are not lost; failed network and corrupt cloud never clear local',async()=>{
 const c=cloud(),a=await open(),b=await open();
 await add(a);await add(b,'local');
 let extra=true; const transport=c.connect();
 await syncLedger(a,undefined,async(path,init)=>{
    const res=await transport(path,init);
    if(init?.method==='PUT'&&extra){extra=false;await add(a,'late')}
    return res;
 });
 expect(c.calls()).toBe(2);
 await expect(syncLedger(b,undefined,async()=>{throw Error('offline')})).rejects.toThrow();
 expect(await b.db.cloud.get('dirty')).toBeTruthy();
 for(const file of c.files.values()){
   const envelope=JSON.parse(atob(file.content));
   envelope.head.digest='0'.repeat(64);
   file.content=btoa(JSON.stringify(envelope));
 }
 await expect(c.sync(b)).rejects.toThrow('checksum');
 expect(await b.db.items.count()).toBe(1);
});
test('refuse public repositories, identity changes, sample and credential export',async()=>{
 const c=cloud(),a=await open(),pc=await open(true);
 await add(a);await c.sync(a);c.change();
 await expect(c.sync(a)).rejects.toThrow('account');
 c.expose();await expect(c.sync(pc)).rejects.toThrow('private');
 await expect(c.sync(new Repo(a.db,{kind:'sample',deviceId:'mock'}))).rejects.toThrow('sample');
 const cfg={owner:'test',repo:'ab',token:'not-a-real-key'};
 await remember(pc,cfg);expect(await recall(pc)).toBeNull();
 await remember(a,cfg);expect(await recall(a)).toEqual(cfg);
 expect(await (await exportBackup(a,'json')).blob.text()).not.toContain(cfg.token);
 await remember(a,null);expect(await recall(a)).toBeNull();
});
test('independent imports of the same v1 file do not duplicate and subsequent offline edits survive',async()=>{
 const c=cloud(),a=await open(),b=await open(),pc=await open(true);
 const raw=process.env.LEDGER_AUDIT_PATH?readFileSync(process.env.LEDGER_AUDIT_PATH,'utf8'):JSON.stringify({items:[{id:'1',name:'X',buyPrice:100,buyDate:day,status:'stock',buyExtra:30}],deleted:[],expenses:[]});
 const copy=parseV1(raw);
 for(const repo of [a,b])await applyV1Import(repo,await planV1Import(repo,copy));
 await c.sync(a);await c.sync(b);await c.sync(a);await c.sync(pc);
 expect(await a.db.items.count()).toBe(copy.items.length);
 expect(await a.db.legacyTombstones.count()).toBe(copy.deleted.length);
 expect((await a.computeNow()).totals).toEqual((await pc.computeNow()).totals);
 const before=c.calls();
 await c.sync(a);await c.sync(b);await c.sync(pc);
 expect(c.calls()).toBe(before);
 expect(await b.db.items.toArray()).toEqual(await a.db.items.toArray());
 if(process.env.LEDGER_AUDIT_PATH) console.log('3 devices',copy.items.length,(await pc.computeNow()).totals.netProfit,c.calls());
},20000);

test('an existing v2 offline ledger upgrades in place and is the first writer after the update',async()=>{
 const a=await open(),c=cloud();
 await add(a,'original');
 await a.db.cloud.clear(); // version before sync didn't track dirty marks
 const tableNames=a.db.tables.filter(t=>t.name!=='cloud').map(t=>t.name);
 const initial=await Promise.all(tableNames.map(name=>a.db.table(name).toArray()));
 const {default:Dexie}=await import('dexie');
 const name='old-device';
 const old=new Dexie(name);
 old.version(1).stores(Object.fromEntries(tableNames.map(t=>[t,[a.db.table(t).schema.primKey.src,...a.db.table(t).schema.indexes.map(ii=>ii.src)].join(',')])));
 await old.open();
 for(const [i,table] of tableNames.entries())if(initial[i].length)await old.table(table).bulkAdd(initial[i]);
 old.close();
 const db=new LedgerDB(name);await db.open();
 const upgraded=new Repo(db,{kind:'main',deviceId:name});
 expect(await upgraded.ensureInitialized()).toBe(false);
 expect((await c.sync(upgraded)).phase).toBe('ok');
 const other=await open(true);await c.sync(other);
 expect((await other.db.items.toArray())[0].name).toBe('original');
 expect(await upgraded.db.items.count()).toBe(1);
});

import { pairSession, hostPhone, offer, parseTicket, pcTransport, type Exchange, type Mode, ticketUrl, watchEnd, sayEnd } from '../src/data/pair';
async function pairing(mode:Mode,link:Exchange){
 const ctrl=new AbortController();
 const item=await offer(mode);
 const url=ticketUrl(item.ticket,'https://example.com/ledger/?shared=1');
 expect(url).not.toContain('github_pat_');
 expect(url).not.toContain('fixture');
 const parsed=new URL(url);
 expect(parsed.search).toBe(mode==='qr'?'':'?shared=1');
 const join=await parseTicket(parsed.hash.split('/').at(-1)!,mode);
 const [first,second]=await Promise.all([pairSession(item,ctrl.signal,link),pairSession(join,ctrl.signal,link)]);
 await expect(pairSession(item,ctrl.signal,link)).rejects.toThrow('used');
 const [phone,pc]=mode==='qr'?[second,first]:[first,second];
 return {phone,pc,ctrl};
}
const pairingTest=async(mode:Mode,link:Exchange)=>{
 const {phone,pc,ctrl}=await pairing(mode,link);
 try{
  const store=cloud(), mobile=await open(), shared=await open(true);
  const it=await add(mobile,'SYNTHETIC_TRIAL_789');
  await store.sync(mobile);
  void hostPhone(phone,store.connect(),()=>{});
  const client=pcTransport(pc,()=>{});
  expect((await syncLedger(shared,undefined,client)).phase).toBe('ok');
  expect((await shared.db.items.get(it.id))?.name).toBe('SYNTHETIC_TRIAL_789');
  await shared.sell(it.id,it.rev,{price:400,date:day});
  expect((await syncLedger(shared,undefined,client)).phase).toBe('ok');
  await store.sync(mobile);
  expect((await mobile.computeNow()).totals.netProfit).toBe(100);
  expect(await recall(shared)).toBeNull();
  await expect(client('/contents/README.md',{method:'PUT'})).rejects.toThrow('data');
  await expect(client('/api/book/'+'a'.repeat(64),{method:'PUT',body:'{}'})).rejects.toThrow('data');
  expect(store.calls()).toBe(2);
  let done=false;
  await Promise.all([watchEnd(pc,'phone',()=>{done=true}),sayEnd(phone,'phone')]);
  expect(done).toBe(true);
  ctrl.abort();
  await expect(client('/api/sync')).rejects.toThrow();
 } finally {ctrl.abort()}
};

function rendezvous(){
 type Bytes=Uint8Array<ArrayBuffer>;
 const waiting=new Map<string,{body?:Bytes;resolve:(v:Bytes)=>void}>();
 const sent:Bytes[]=[];
 const pipe:Exchange=(slot,signal,body)=>{
   if(body)sent.push(body);
   const other=waiting.get(slot);
   if(other){
     waiting.delete(slot);
     other.resolve(body??new Uint8Array());
     return Promise.resolve(other.body??new Uint8Array());
   }
   return new Promise((resolve,reject)=>{
     const closed=()=>{waiting.delete(slot);reject(Error('closed'))};
     signal.addEventListener('abort',closed,{once:true});
     waiting.set(slot,{body,resolve:v=>{signal.removeEventListener('abort',closed);resolve(v)}});
   });
 };
 return {pipe,sent};
}
for(const mode of ['qr','link'] as const){
 test(mode+' opens only after pairing and syncs a sale without exposing GitHub access',async()=>{
   const {pipe,sent}=rendezvous();
   await pairingTest(mode,pipe);
   expect(sent.length).toBeGreaterThan(8);
   for(const msg of sent){
     expect(new TextDecoder().decode(msg)).not.toMatch(/SYNTHETIC_TRIAL_789|github_pat_|fixture|api\/sync|api\/book/);
   }
 });
}
test('only a fresh, matching invitation can be accepted',async()=>{
 const item=await offer('qr');
 await expect(parseTicket(item.ticket.value,'link')).rejects.toThrow('ticket');
 await expect(parseTicket('anything','qr')).rejects.toThrow('ticket');
 const clock=vi.spyOn(Date,'now').mockReturnValue(item.ticket.expires+1);
 try{
   await expect(parseTicket(item.ticket.value,'qr')).rejects.toThrow('expired');
   await expect(pairSession(item,new AbortController().signal)).rejects.toThrow('expired');
 }finally{clock.mockRestore()}
});
test('a changed packet is rejected before it can touch the ledger',async()=>{
 const {pipe}=rendezvous();
 const {pc,phone,ctrl}=await pairing('qr',async(slot,signal,payload)=>{
   if(slot.endsWith('-requests')&&payload)payload[payload.length-1]^=1;
   return pipe(slot,signal,payload);
 });
 await Promise.all([pc.send('requests',{seq:1}),expect(phone.receive('requests')).rejects.toThrow()]);
 ctrl.abort();
});
test('on interruption, unsent changes remain in the tab and sync only to the same repository',async()=>{
 const store=cloud(), mobile=await open(), shared=await open(true);
 const item=await add(mobile,'unsent');
 await store.sync(mobile);
 const first=await pairing('qr',rendezvous().pipe);
 void hostPhone(first.phone,store.connect(),()=>{});
 const transport=pcTransport(first.pc,()=>{});
 await syncLedger(shared,undefined,transport);
 first.ctrl.abort();
 await shared.sell(item.id,item.rev,{price:500,date:day});
 await expect(syncLedger(shared,undefined,transport)).rejects.toThrow();
 expect(await shared.db.cloud.get('dirty')).toBeTruthy();
 const second=await pairing('qr',rendezvous().pipe);
 try{
  void hostPhone(second.phone,store.connect(),()=>{});
  await syncLedger(shared,undefined,pcTransport(second.pc,()=>{}));
  expect(await shared.db.cloud.get('dirty')).toBeUndefined();
  await store.sync(mobile);
  expect((await mobile.computeNow()).totals.netProfit).toBe(200);
 }finally{second.ctrl.abort()}
});
