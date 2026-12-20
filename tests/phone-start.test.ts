// @vitest-environment jsdom
import {expect,test,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {createElement} from 'react';
import {createRoot} from 'react-dom/client';
import { offer, ticketUrl } from '../src/data/pair';
import { DB_NAMES,LedgerDB } from '../src/data/db';
import { Repo } from '../src/data/repo';
import { remember } from '../src/data/github';
vi.mock('virtual:pwa-register',()=>({registerSW:()=>()=>{}}));
vi.stubGlobal('crypto',webcrypto);
vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}));
vi.stubGlobal('scrollTo',()=>{});
test('camera approval requires the matching digits and an explicit tap, with no invitation left in history',async()=>{
 const source=await offer('qr');
 const db=new LedgerDB(DB_NAMES.main);
 await db.open();
 const repo=new Repo(db,{kind:'main',deviceId:'phone-test'});
 await repo.ensureInitialized();
 await remember(repo,{owner:'demo',repo:'example',token:'github_pat_'+'fixture'});
 db.close();
 const calls:string[]=[];
 vi.stubGlobal('fetch',async (url:string)=>{
   calls.push(url);
   return Response.json({},{status:403});
 });
 history.replaceState(null,'',ticketUrl(source.ticket));
 const {App}=await import('../src/app/App');
 const root=createRoot(document.body.appendChild(document.createElement('div')));
 root.render(createElement(App));
 try{
   await vi.waitFor(()=>expect(document.body.textContent).toContain('이 PC 승인'),{timeout:3000});
   expect(document.querySelector('.pair-code b')?.textContent?.replace(' ','')).toBe(source.ticket.digits);
   expect(location.hash).toBe('#/pc');
   expect(calls.some(url=>url.startsWith('https://ppng.io'))).toBe(false);
 }finally{root.unmount();vi.unstubAllGlobals()}
});
