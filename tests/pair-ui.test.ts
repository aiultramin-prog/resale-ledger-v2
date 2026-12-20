// @vitest-environment jsdom
/// <reference types="node" />
import {expect,test,vi} from 'vitest';
import {webcrypto} from 'node:crypto';
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import { offer, ticketUrl, hostPhone, pairSession } from '../src/data/pair';
vi.mock('virtual:pwa-register',()=>({registerSW:()=>()=>{}}));
vi.stubGlobal('crypto',webcrypto);
vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener(){},removeEventListener(){}}));
vi.stubGlobal('scrollTo',()=>{});
const wait=async(query:string)=>{await vi.waitFor(()=>expect(document.body.textContent).toContain(query),{timeout:3000})};
test('a one-use link is removed and opens the tab ledger without prompting for a GitHub token',async()=>{
 const c=new AbortController(),source=await offer('link');
 const waiting=new Map<string,{body?:Uint8Array<ArrayBuffer>; resolve:(v:Response)=>void}>();
 vi.stubGlobal('fetch',(url:string,init:RequestInit)=>{
   if(!url.startsWith('https://ppng.io/'))throw Error('unexpected');
   const body=init.body as Uint8Array<ArrayBuffer>|undefined;
   const prev=waiting.get(url);
   if(prev){
      waiting.delete(url);
      prev.resolve(new Response(body??'sent'));
      return Promise.resolve(new Response(prev.body??'sent'));
   }
   return new Promise((resolve,reject)=>{
      init.signal?.addEventListener('abort',()=>{waiting.delete(url);reject(Error('closed'))},{once:true});
      waiting.set(url,{body,resolve});
   });
 });
 const phone=pairSession(source,c.signal);
 history.replaceState(null,'',ticketUrl(source.ticket));
 const {App}=await import('../src/app/App');
 const root=createRoot(document.body.appendChild(document.createElement('div')));
 root.render(h(App));
 try{
   expect(location.hash).toBe('');
   await vi.waitFor(()=>expect(document.body.textContent).toMatch(/여는 중|불러오고/),{timeout:3000});
   void hostPhone(await phone,async()=>Response.json({owner:'b'.repeat(64),revision:0,records:0,digest:'',updated:0}),()=>{});
   await wait('공용 PC · 휴대폰 연결');
   expect(document.querySelector('[type=password]')).toBeNull();
   expect(document.body.textContent).not.toContain(source.ticket.value);
 }finally{root.unmount();c.abort()}
},10000);
test('shared PC begins with a QR code, no private ledger and no password input',async()=>{
 history.replaceState(null,'','/?shared=1');
 const {App}=await import('../src/app/App');
 const root=createRoot(document.body.appendChild(document.createElement('div')));
 root.render(h(App));
 try{
   await wait('확인 번호');
   expect(document.querySelector('.pair-ticket svg')).toBeTruthy();
   expect(document.querySelector('[type=password]')).toBeNull();
   expect(document.querySelector('.sidebar')).toBeNull();
 }finally{root.unmount()}
});
test('a linked phone can copy a temporary invitation without copying its token',async()=>{
 const {PhonePanel}=await import('../src/app/Pairing');
 const root=createRoot(document.body.appendChild(document.createElement('div')));
 let copied='';
 Object.defineProperty(navigator,'clipboard',{value:{writeText:(s:string)=>{copied=s}},configurable:true});
 const config={owner:'demo',repo:'example',token:'github_pat_'+'fixture'};
 root.render(h(PhonePanel,{config,invitation:'',exit:()=>{},sync:()=>{},setup:null}));
 try{
   for(const name of ['일회용 링크 만들기','링크 발급','일회용 링크 복사']){
     await wait(name);
     const button=Array.from(document.querySelectorAll('button')).find(b=>b.textContent===name);
     expect(button).toBeTruthy();button!.click();
   }
   await vi.waitFor(()=>expect(copied).toContain('?shared=1#/join/link.'));
   expect(copied).not.toContain(config.token);
 }finally{root.unmount()}
});
