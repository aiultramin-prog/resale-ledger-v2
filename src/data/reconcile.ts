import { DATA_TABLES } from './db';
import { BackupDataSchema } from '../domain/schema';

export const TABLES = [...DATA_TABLES,'photos','ops'] as const;
export type TableKey = typeof TABLES[number];
export type Row = Record<string, any>;
export type Book = Record<TableKey, Row[]> & {format:'namgim-sync-1'; ledger:'main'};
export const canonical = (v:unknown):string => JSON.stringify(v, (_, o) => {
  if (!o || typeof o!=='object' || Array.isArray(o)) return o;
  return Object.fromEntries(Object.keys(o).sort().map(k=>[k,o[k]]));
});
export const same = (a:unknown,b:unknown) => canonical(a)===canonical(b);
const byKey=(t:TableKey,r:Row)=>String(t==='meta'||t==='captures'?r.key:t==='legacyTombstones'?r.legacyId:r.id);
function sorted(t:TableKey,rs:Row[]) {
  return rs.sort((a,b)=>byKey(t,a)<byKey(t,b)?-1:byKey(t,a)>byKey(t,b)?1:0);
}
export function validate(book:Book) {
  if (book?.format!=='namgim-sync-1'||book.ledger!=='main'||!TABLES.every(t=>Array.isArray(book[t])) ||
      !book.meta.some(x=>x.key==='ledgerKind'&&x.value==='main') || book.meta.some(x=>x.key==='sample') ||
      !BackupDataSchema.safeParse(book).success) throw Error('data');
  for (const t of TABLES) {
    const ks=new Set(book[t].map(r=>byKey(t,r)));
    if(ks.has('undefined')||ks.has('')||ks.size!==book[t].length) throw Error('data');
    sorted(t,book[t]);
  }
  for(const t of ['items','lots','expenses'] as const) for(const field of ['legacyId','code']) {
    const keys=book[t].map(r=>r[field]).filter(Boolean);
    if(new Set(keys).size!==keys.length) throw Error('data');
  }
  const photos=new Map(book.photos.map(p=>[p.id,p.itemId]));
  const lots=new Set(book.lots.map(l=>l.id));
  if(book.items.some(i=>(i.photoId&&photos.get(i.photoId)!==i.id)||(i.lotId&&!lots.has(i.lotId))))throw Error('data');
  if(book.photos.some(p=>![p.imageHash,p.thumbHash].every(h=>/^[0-9a-f]{64}$/.test(h))))throw Error('data');
  return book;
}
export const records=(b:Book)=>b.items.length+b.expenses.length+b.lots.length;
export const hasContent=(b:Book)=>!!(records(b)||b.inbox.length||b.legacyTombstones.length||b.captures.length||
  b.ops.some(op=>op.label!=='장부 만들기'&&op.entity!=='meta'));
export type PickSide='local'|'remote';
export type Dispute={key:string;name:string;local:string;remote:string};
function describe(r?:Row) {
  if (!r || r.deletedAt) return '삭제';
  const state=({stock:'보유',reserved:'예약',listed:'판매 중',sold:'판매 완료'} as Row)[r.status];
  const n=r.sale?.price??r.buy?.price??r.amount??r.totalPrice;
  const time=String(r.updatedAt??r.committedAt??'');
  return [state,typeof n==='number'?n.toLocaleString('ko-KR')+'원':'',time?new Date(time).toLocaleString('ko-KR'):'수정됨'].filter(Boolean).join(' · ');
}
function mapRows(t:TableKey,rows:Row[]) {
  const key=(r:Row)=>r.legacyId && (t==='items'||t==='expenses')?'legacy:'+r.legacyId:byKey(t,r);
  return new Map(rows.map(r=>[key(r),r]));
}
// Three-way merge. Missing records are deletions only if present in the common base.
// A concurrent edit vs deletion never uses a phone's wall clock to pick a winner.
export function reconcile(base:Book|undefined, local:Book, remote:Book, choices:Record<string,PickSide>={}) {
  const conflicts:Dispute[]=[];
  if ((!base&&!hasContent(local)) || same(local,base)) return {book:remote,conflicts};
  const book={format:'namgim-sync-1',ledger:'main'} as Book;
  for (const t of TABLES) {
    const before=mapRows(t,base?.[t]??[]), here=mapRows(t,local[t]), there=mapRows(t,remote[t]);
    const merged:Row[]=[];
    for(const k of new Set([...there.keys(),...here.keys(),...before.keys()])){
      const a=before.get(k),l=here.get(k),r=there.get(k);
      let value:Row|undefined;
      if(same(l,r)||same(l,a)) value=r;
      else if(same(r,a)) value=l;
      else if(t==='meta' && k.startsWith('seq:')) value={key:k,value:Math.max(l?.value??0,r?.value??0)};
      else if(t==='meta'||t==='legacyTombstones'||t==='ops') value=r??l;
      else if(t==='photos') value=r??l;
      else if(!a && l && r && (t==='categories'||t==='channels') && (l.rev===1||r.rev===1))
        value=l.rev===1?r:l;
      else if(!a && l && r && k.startsWith('legacy:') && l.v1Sig && l.v1Sig===r.v1Sig && l.rev===l.v1ImportedRev) value=r;
      else if(!a && l && r && t==='expenses' && l.legacyId && same({...l,id:null},{...r,id:null})) value=r;
      else {
        const key=t+':'+k;
        if(!choices[key]) conflicts.push({key,name:l?.name??r?.name??l?.data?.name??r?.data?.name??'거래 기록',local:describe(l),remote:describe(r)});
        value=choices[key]==='local'?l:r;
        if(value && value.rev && l && r && !same(l,r)) value={...value,rev:Math.max(l.rev,r.rev)+1};
      }
      if(value) merged.push(value);
    }
    book[t]=merged;
  }
  if(conflicts.length) return {book:local,conflicts};
  // Distinct new records can be allocated the same number while both phones are offline.
  for(const t of ['items','lots'] as const){
    const key=t==='items'?'seq:item':'seq:lot';
    const seq=book.meta.find(m=>m.key===key);
    let last=Math.max(0,seq?.value??0,...book[t].map(r=>Number(r.code.split('-')[1])||0));
    const used=new Set<string>();
    book[t]=book[t].map(r=>{
      if(!used.has(r.code)){used.add(r.code); return r}
      const code=(t==='items'?'N-':'L-')+String(++last).padStart(t==='items'?4:3,'0');
      used.add(code);
      return {...r,code,rev:r.rev+1};
    });
    if(last) book.meta=[...book.meta.filter(m=>m.key!==key),{key,value:last}];
  }
  const linkedPhotos=new Set(book.items.map(it=>it.photoId).filter(Boolean));
  book.photos=book.photos.filter(p=>linkedPhotos.has(p.id));
  return {book:validate(book),conflicts};
}
