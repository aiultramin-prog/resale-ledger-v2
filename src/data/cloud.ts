import { snapshotIn } from './backup';
import { type Repo } from './repo';
import { withWriteLock } from './tx';
import type { PhotoRecord } from '../domain/types';
import { canonical, hasContent, reconcile, records, same, TABLES, validate, type Book, type PickSide, type Dispute, type Row } from './reconcile';
import { ulid } from '../domain/ids';

type Head={revision:number;owner:string;digest:string;updated:number;records:number};
type Cursor=Head & {book:Book};
type Local={cursor?:Cursor;dirty?:string};
export type Answer={revision:number;mark?:string;choices:Record<string,PickSide>};
export type SyncResult={phase:'ok'|'empty'|'conflict';revision:number;mark?:string;conflicts?:Dispute[];updated?:number};
export type Transport=(path:string,init?:RequestInit)=>Promise<Response>;
const encoder=new TextEncoder();
async function sha(data:ArrayBuffer){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),c=>c.toString(16).padStart(2,'0')).join('');
}
async function readCursor(repo:Repo):Promise<Local> {
  const [cursor,dirty]=await repo.db.cloud.bulkGet(['head','dirty']);
  return {cursor:cursor?.value as Cursor|undefined,dirty:dirty?.value as string|undefined};
}
async function guard(repo:Repo,orig:Local) {
  const next=await readCursor(repo);
  if(next.dirty!==orig.dirty || next.cursor?.digest!==orig.cursor?.digest || next.cursor?.revision!==orig.cursor?.revision) throw Error('retry');
}
async function readLocal(repo:Repo,orig:Local) {
  const db=repo.db;
  const {data,photos}=await db.transaction('r',db.tables,async()=>{
    await guard(repo,orig);
    const data:Row={ledger:'main',format:'namgim-sync-1'};
    for(const key of TABLES) if(key!=='photos') data[key]=await db.table(key).toArray();
    return {data,photos:await db.photos.toArray()};
  });
  const blobs=new Map<string,Blob>();
  data.photos=[];
  for(const {blob,thumb,...meta} of photos){
    const prev=orig.cursor?.book.photos.find(p=>p.id===meta.id);
    const imageHash=prev?.imageHash??await sha(await blob.arrayBuffer());
    const thumbHash=prev?.thumbHash??await sha(await thumb.arrayBuffer());
    blobs.set(imageHash,blob);
    blobs.set(thumbHash,thumb);
    data.photos.push({...meta,imageHash,thumbHash,imageType:blob.type,thumbType:thumb.type});
  }
  return {book:validate(data as Book),blobs};
}
function checkHead(h:Head){
  if(!h || !Number.isSafeInteger(h.revision)||h.revision<0||!Number.isSafeInteger(h.records)||h.records<0||
    !/^[a-f0-9]{64}$/.test(h.owner) || (h.revision?!/^[a-f0-9]{64}$/.test(h.digest):h.digest!==''))throw Error('data');
  return h;
}
async function download(transport:Transport,kind:'photo'|'book',hash:string){
  const bytes=await (await transport('/api/'+kind+'/'+hash)).arrayBuffer();
  if(await sha(bytes)!==hash)throw Error('checksum');
  return bytes;
}
async function materialize(book:Book,blobs:Map<string,Blob>,transport:Transport){
  const photos:PhotoRecord[]=[];
  async function photo(hash:string,type:string){
    return blobs.get(hash)??new Blob([await download(transport,'photo',hash)],{type:type||'image/webp'});
  }
  for(const {imageHash,thumbHash,imageType,thumbType,...p} of book.photos) {
    photos.push({...p,blob:await photo(imageHash,imageType),thumb:await photo(thumbHash,thumbType)} as PhotoRecord);
  }
  return photos;
}
async function saveLocal(repo:Repo,orig:Local,head:Head,base:Book,merged?:Book,photos?:PhotoRecord[]){
  const db=repo.db;
  const changed=merged&&!same(merged,base);
  await withWriteLock(repo.lockName,()=>db.transaction('rw',db.tables,async()=>{
    await guard(repo,orig);
    if(merged){
      if(await db.items.count()||await db.expenses.count()||await db.inbox.count()) await snapshotIn(repo,'before-restore');
      for(const key of TABLES){
        const table=db.table(key);
        const rows=key==='photos'?photos!:merged[key];
        await table.clear();
        if(rows.length)await table.bulkAdd(rows);
      }
    }
    await db.cloud.put({key:'head',value:{...head,book:base}});
    if(changed)await db.cloud.put({key:'dirty',value:ulid()});
    else await db.cloud.delete('dirty');
  }));
  return !!changed;
}
async function step(repo:Repo,transport:Transport,answer?:Answer):Promise<SyncResult|null> {
  const orig=await readCursor(repo);
  const base=orig.cursor;
  const head=checkHead(await (await transport('/api/sync')).json());
  if(base && head.owner!==base.owner)throw Error('account');
  if(base && (head.revision<base.revision || (head.revision===base.revision&&head.digest!==base.digest)))throw Error('rollback');
  const done=(h:Head):SyncResult=>({phase:h.revision?'ok':'empty',revision:h.revision,updated:h.updated});
  if(base && head.revision===base.revision && !orig.dirty) return done(head);
  const {book:local,blobs}=await readLocal(repo,orig);
  if(!base && !head.revision && !hasContent(local)) {
    if(orig.dirty)await repo.db.transaction('rw',repo.db.cloud,async()=>{await guard(repo,orig);await repo.db.cloud.delete('dirty')});
    return done(head);
  }
  if(head.revision && head.revision!==base?.revision){
    const bytes=await download(transport,'book',head.digest);
    const remote=validate(JSON.parse(new TextDecoder().decode(bytes)));
    if(records(remote)!==head.records || (!records(remote)&&base&&records(base.book)))throw Error('data');
    const choice=answer?.revision===head.revision && answer.mark===orig.dirty ? answer.choices : {};
    const {book,conflicts}=reconcile(base?.book,local,remote,choice);
    if(conflicts.length)return {phase:'conflict',revision:head.revision,mark:orig.dirty,conflicts};
    const photos=await materialize(book,blobs,transport);
    if(await saveLocal(repo,orig,head,remote,book,photos))return null;
    return done(head);
  }
  if(base && same(local,base.book)){
    await saveLocal(repo,orig,head,base.book);
    return done(head);
  }
  if(head.records && !records(local))throw Error('empty-write');
  const uploaded=new Set(base?.book.photos.flatMap(p=>[p.imageHash,p.thumbHash]));
  for(const [hash,blob] of blobs){
    if(!uploaded.has(hash)) await transport('/api/photo/'+hash,{method:'PUT',headers:{'x-ledger-owner':head.owner},body:blob});
  }
  const encoded=encoder.encode(canonical(local));
  const checksum=await sha(encoded.buffer);
  const saved=checkHead(await (await transport('/api/book/'+checksum,{method:'PUT',headers:{'x-revision':String(head.revision),'x-ledger-owner':head.owner},body:encoded})).json());
  if(saved.revision!==head.revision+1||saved.owner!==head.owner||saved.digest!==checksum)throw Error('data');
  // An edit during the network request must remain pending, with the accepted prefix as base.
  const db=repo.db;
  const more=await db.transaction('rw',db.cloud,async()=>{
    const next=await readCursor(repo);
    if(next.cursor?.revision!==orig.cursor?.revision) throw Error('retry');
    await db.cloud.put({key:'head',value:{...saved,book:local}});
    if(next.dirty===orig.dirty)await db.cloud.delete('dirty');
    return next.dirty!==orig.dirty;
  });
  return more?null:done(saved);
}
export async function syncLedger(repo:Repo,answer?:Answer,transport:Transport=async()=>{throw Error('offline')}):Promise<SyncResult>{
  if(repo.opts.kind!=='main') throw Error('sample');
  return withWriteLock('namgim:sync:'+repo.db.name,async()=>{
    for(let i=0;i<6;i++){
      try{const r=await step(repo,transport,answer); if(r)return r}
      catch(e){if(!(e instanceof Error)||e.message!=='retry')throw e}
    }
    throw Error('retry');
  });
}
