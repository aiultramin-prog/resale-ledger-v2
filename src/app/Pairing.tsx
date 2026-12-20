import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Logo, Icon } from '../ui/Icon';
import { githubTransport, type Settings } from '../data/github';
import { offer, type Ticket, type Offer, pairSession, parseTicket, ticketUrl, watchEnd, sayEnd, hostPhone } from '../data/pair';
import './pair.css';

type Session=Awaited<ReturnType<typeof pairSession>>;
export type Channel={session:Session;ctrl:AbortController; last:number};
const offline=location.protocol==='file:'||'__NAMGIM_OFFLINE__' in window;
const temporary=new URLSearchParams(location.search).get('shared')==='1';

// Discard the invitation immediately, including from the back button.
// An invitation cannot change a personal device into a temporary one.
function consume(){
  if(offline || !/^#\/(pair|join)\//.test(location.hash))return '';
  const [,mode,value]=location.hash.split('/');
  history.replaceState(null,'',location.pathname+location.search+(temporary?'':'#/pc'));
  if(mode!==(temporary?'join':'pair')||!value||value.length>200)return 'invalid';
  return value;
}
export const launchPhone=!offline&&!temporary&&(location.hash.startsWith('#/pair/')||location.hash==='#/pc');
let first=consume();
export function takeInvitation(){
  const value=first;
  first='';
  return value;
}

function Panel({children}:{children:ReactNode}){
  return <main className="pair-screen"><section className="pair-panel">
    <div className="pair-logo"><Logo size={25}/>남김<span>{temporary?'공용 PC':'휴대폰 승인'}</span></div>
    {children}
  </section></main>;
}
function TimeLeft({expires}:{expires:number}){
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{const t=setInterval(()=>setNow(Date.now()),1000);return ()=>clearInterval(t)},[]);
  const s=Math.max(0,Math.ceil((expires-now)/1000));
  return <span className="pair-time">{Math.floor(s/60)}분 {String(s%60).padStart(2,'0')}초</span>;
}
const note=<p className="pair-note">휴대폰에서 남김을 열어 두세요. 장부는 두 기기 사이에서 암호화되며 ppng.io가 중계해요. GitHub 토큰은 폰에만 있어요.</p>;
function Digits({ticket}:{ticket:Ticket}){
  return <div className="pair-code">확인 번호 <b>{ticket.digits.slice(0,3)} {ticket.digits.slice(3)}</b></div>;
}
function failed(e:unknown){
  const reason=e instanceof Error?e.message:'';
  return reason==='expired' || reason==='used'?'시간이 지났어요. 새 QR이나 링크로 다시 연결하세요.':
    reason==='ticket'?'남김에서 만든 새 QR이나 링크를 사용하세요.':
    '연결하지 못했어요. 휴대폰 화면과 네트워크를 확인하고 다시 시도하세요.';
}
export function PcStart({invitation,ready,manual,locked}:{invitation:string;ready:(ch:Channel)=>void;manual:()=>void;locked:boolean}){
  const [qr,setQr]=useState<Ticket>();
  const [message,setMessage]=useState('');
  const [index,setIndex]=useState(0);
  const joining=!!invitation&&!index;
  useEffect(()=>{
    if(window.top!==window.self)return;
    const ctrl=new AbortController();
    let transferred=false;
    setMessage('');setQr(undefined);
    void (async()=>{
      const req=joining?await parseTicket(invitation,'link'):await offer('qr');
      if(ctrl.signal.aborted)return;
      if('pair' in req)setQr(req.ticket);
      const session=await pairSession(req,ctrl.signal);
      if(ctrl.signal.aborted)return;
      transferred=true;
      ready({ctrl,session,last:Date.now()});
    })().catch(e=>{if(!ctrl.signal.aborted)setMessage(failed(e))});
    return ()=>{if(!transferred)ctrl.abort()};
  },[joining,index,invitation,ready]);
  if(window.top!==window.self)return <Panel><h1>새 창에서 남김을 열어 주세요</h1></Panel>;
  return <Panel>
    <h1>{locked?'다시 연결해 주세요':message?'새 연결이 필요해요':joining?'내 장부를 여는 중이에요':'휴대폰으로 QR을 찍으세요'}</h1>
    {locked&&<p className="pair-alert">이 탭에 아직 보내지 못한 기록이 있을 수 있어요. 같은 장부에 다시 연결해 주세요.</p>}
    {message?<><p role="alert">{message}</p>
      <button className="btn primary block" onClick={()=>setIndex(n=>n+1)}>새 QR 만들기</button></>:
    joining?<p role="status">링크를 만든 휴대폰에서 남김을 열어 두세요.</p>:
    <><p>두 화면의 번호가 같으면 휴대폰에서 <b>이 PC 승인</b>을 누르세요.</p>
      {qr?<div className="pair-ticket">
        <QRCodeSVG title="남김 공용 PC 연결 QR 코드" value={ticketUrl(qr)} size={218} level="M" marginSize={4} fgColor="#101916"/>
        <Digits ticket={qr}/><TimeLeft expires={qr.expires}/>
      </div>:<p role="status">QR 준비 중…</p>}
      <p className="pair-tip">홈 화면에 설치했다면 남김의 <b>기기 동기화 → PC 연결 → QR 스캔</b>을 사용하세요.</p>
    </>}
    {note}
    {!locked&&<button className="link-btn" onClick={manual}>다른 연결 방법</button>}
  </Panel>;
}

export function PcLoading({error,retry,stop}:{error?:string;retry:()=>void;stop:()=>void}){
  return <Panel><h1>{error?'연결을 확인해 주세요':'내 장부를 불러오고 있어요'}</h1>
    <p role="status">{error||'휴대폰에서 비공개 장부를 확인하고 있어요. 잠시만 기다려 주세요.'}</p>
    {error&&<button className="btn primary block" onClick={retry}>다시 시도</button>}
    <button className="btn ghost block" onClick={stop}>연결 취소</button>
  </Panel>;
}

function Scanner({read,back}:{read:(ticket:Ticket)=>void;back:()=>void}){
  const video=useRef<HTMLVideoElement>(null);
  const [error,setError]=useState('');
  useEffect(()=>{
    let alive=true,stream:MediaStream|undefined,timer=0;
    const stop=()=>stream?.getTracks().forEach(track=>track.stop());
    void (async()=>{
      stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
      if(!alive||!video.current){stop();return}
      const el=video.current;
      el.srcObject=stream;
      await el.play();
      const {default:jsQR}=await import('jsqr');
      const canvas=document.createElement('canvas');
      const ctx=canvas.getContext('2d',{willReadFrequently:true})!;
      const scan=async()=>{
        if(!alive)return;
        if(el.videoWidth&&el.videoHeight){
          const width=Math.min(800,el.videoWidth),height=Math.round(el.videoHeight*width/el.videoWidth);
          canvas.width=width;canvas.height=height;
          ctx.drawImage(el,0,0,width,height);
          const code=jsQR(ctx.getImageData(0,0,width,height).data,width,height);
          const prefix=new URL('./#/pair/',location.href).href;
          if(code&&code.data.startsWith(prefix)){
            try {
              const ticket=await parseTicket(code.data.slice(prefix.length),'qr');
              if(alive){stop();read(ticket)}
              return;
            }catch{if(alive)setError('PC에서 새 QR을 만들어 주세요.')}
          }
        }
        if(alive)timer=window.setTimeout(scan,180);
      };
      void scan();
    })().catch(()=>{stop();if(alive)setError('카메라를 열 수 없어요. 카메라 권한을 확인하거나 일회용 링크를 사용하세요.')});
    return ()=>{alive=false;stop();clearTimeout(timer)};
  },[read]);
  return <><h1>PC의 QR을 비춰 주세요</h1>
    <video ref={video} muted playsInline autoPlay className="pair-video" aria-label="QR 스캔"/>
    {error&&<p role="alert">{error}</p>}<button className="btn soft block" onClick={back}>돌아가기</button></>;
}

function useWakeLock(on:boolean){
  useEffect(()=>{
    if(!on||!navigator.wakeLock)return;
    let active=true,lock:WakeLockSentinel|undefined;
    const take=async()=>{
      if(document.hidden)return;
      try{
        const next=await navigator.wakeLock.request('screen');
        if(!active)await next.release();else lock=next;
      }catch{ /* Not supported by every device. */ }
    };
    void take();
    document.addEventListener('visibilitychange',take);
    return ()=>{active=false;document.removeEventListener('visibilitychange',take);void lock?.release()};
  },[on]);
}
export function PhonePanel({invitation,config,exit,sync,setup}:{invitation:string;config:Settings|null;exit:()=>void;sync:()=>void;setup:ReactNode}){
  const [step,setStep]=useState<'pick'|'scan'|'review'|'link'|'wait'|'live'|'error'|'ended'>(invitation?'review':'pick');
  const [ticket,setTicket]=useState<Ticket>();
  const [message,setMessage]=useState('');
  const [copied,setCopied]=useState(false);
  const [ends,setEnds]=useState(0);
  const running=useRef<AbortController|null>(null);
  const active=useRef<Channel|null>(null);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    const hide=()=>{running.current?.abort()};
    const shown=(ev:PageTransitionEvent)=>{if(ev.persisted)location.reload()};
    window.addEventListener('pagehide',hide);
    window.addEventListener('pageshow',shown);
    return ()=>{window.removeEventListener('pagehide',hide);window.removeEventListener('pageshow',shown)};
  },[]);
  useWakeLock(step==='live'||step==='wait');
  const failure=useCallback((err:unknown)=>{setMessage(failed(err));setStep('error')},[]);
  const read=useCallback((next:Ticket)=>{setTicket(next);setStep('review')},[]);
  useEffect(()=>{
    let alive=true;
    if(invitation)parseTicket(invitation,'qr').then(t=>{if(alive)read(t)},e=>{if(alive)failure(e)});
    return ()=>{alive=false;running.current?.abort()};
  },[invitation,read,failure]);
  const end=useCallback(()=>{
    running.current?.abort();running.current=null;
    active.current=null;setTicket(undefined);setStep('ended');sync();
  },[sync]);
  useEffect(()=>{
    if(step!=='live')return;
    const tick=()=>{
      const c=active.current;
      if(c&&(Date.now()>c.session.ends||Date.now()-c.last>90_000))end();
    };
    const timer=setInterval(tick,1000);
    document.addEventListener('visibilitychange',tick);
    return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',tick)};
  },[end,step]);
  const start=async(makeLink:boolean)=>{
    if(!config||running.current||window.top!==window.self)return;
    const ctrl=new AbortController();
    running.current=ctrl;
    setCopied(false);setStep('wait');
    try{
      const req:Offer|Ticket=makeLink?await offer('link'):ticket!;
      if(ctrl.signal.aborted)return;
      if('pair' in req)setTicket(req.ticket);
      const session=await pairSession(req,ctrl.signal);
      if(ctrl.signal.aborted)return;
      const c={ctrl,session,last:Date.now()};
      active.current=c;
      setEnds(session.ends);setTicket(undefined);setStep('live');
      void watchEnd(session,'pc',end);
      const remote=githubTransport(config);
      void hostPhone(session,(path,init)=>{
        if(active.current!==c||Date.now()>=session.ends)throw Error('closed');
        return remote(path,init);
      },()=>{c.last=Date.now()}).catch(()=>{if(!ctrl.signal.aborted)end()});
    }catch(e){if(!ctrl.signal.aborted){ctrl.abort();running.current=null;failure(e)}}
  };
  const stop=async()=>{
    if(busy)return;
    setBusy(true);
    const c=active.current;
    if(c){
      // Disallow new GitHub operations while the close notice is being sent.
      active.current=null;
      const p=sayEnd(c.session,'phone');
      await p;
    }
    end();setBusy(false);
  };
  const copy=async()=>{
    if(!ticket||Date.now()>=ticket.expires)return;
    const url=ticketUrl(ticket);
    try{await navigator.clipboard.writeText(url);setCopied(true)}
    catch{window.prompt('일회용 링크를 복사하세요',url)}
  };
  const reset=()=>{setTicket(undefined);setStep('pick')};
  if(window.top!==window.self)return <Panel><h1>남김을 새 창에서 열어 주세요</h1></Panel>;
  return <Panel>
    {!config?<><h1>휴대폰을 먼저 연결하세요</h1>
      <p>이미 남김 앱에서 연결했다면 앱의 <b>기기 동기화 → PC 연결 → QR 스캔</b>을 사용하세요. 이 브라우저에서 처음이라면 아래에서 연결해 주세요.</p>
      <div className="cloud-settings">{setup}</div></>:
    step==='pick'?<>
      <h1>PC에서 내 장부 열기</h1>
      <p>PC에서 공용 링크를 열었다면 QR을 스캔하세요. PC로 링크를 보낼 수 있다면 일회용 링크를 만드세요.</p>
      <button className="btn primary block" onClick={()=>setStep('scan')}><Icon name="camera" size={20}/> QR 스캔</button>
      <button className="btn soft block" onClick={()=>setStep('link')}>일회용 링크 만들기</button>
      {note}
    </>:step==='scan'?<Scanner read={read} back={reset}/>:
    step==='review'?<>
      <h1>내 앞의 PC가 맞나요?</h1>
      {ticket&&<Digits ticket={ticket}/>}
      <p>눈앞의 PC에서 직접 찍은 QR이고 번호가 같을 때만 승인하세요. 이 PC에서 최대 30분 동안 거래와 사진을 보고 수정할 수 있어요.</p>
      {note}
      <button className="btn primary block" disabled={!ticket} onClick={()=>void start(false)}>이 PC 승인</button>
    </>:step==='link'?<>
      <h1>2분짜리 일회용 링크</h1>
      <p>주소를 <b>가장 먼저 여는 한 사람</b>이 최대 30분 동안 장부를 보고 수정할 수 있어요. 본인만 볼 수 있는 곳으로 보내세요.</p>
      {note}
      <button className="btn primary block" onClick={()=>void start(true)}>링크 발급</button>
    </>:step==='wait'?<>
      <h1>{ticket?.mode==='link'?'PC에서 링크를 여세요':'PC에 연결하고 있어요'}</h1>
      {ticket?.mode==='link'&&<>
        <TimeLeft expires={ticket.expires}/>
        <p>링크를 본인에게 보낸 뒤 이 화면으로 돌아오세요. PC 시크릿 창에서 한 번 열 수 있어요.</p>
        <button className="btn primary block" onClick={()=>void copy()}>{copied?'복사했어요 · 다시 복사':'일회용 링크 복사'}</button>
      </>}
      <button className="btn soft block" onClick={()=>void stop()}>취소</button>
    </>:step==='live'?<>
      <h1>공용 PC에 연결됐어요</h1>
      <TimeLeft expires={ends}/>
      <p>이 화면을 열어 두세요. 폰을 잠그거나 다른 앱으로 전환하면 동기화가 멈출 수 있어요.</p>
      <p>사용 후 PC에서 <b>동기화됨</b>을 확인하고 종료하세요. PC를 10분간 사용하지 않으면 잠겨요.</p>
      <button className="btn danger block" disabled={busy} onClick={()=>void stop()}>PC 연결 종료</button>
    </>:step==='error'?<>
      <h1>연결하지 못했어요</h1><p role="alert">{message}</p>
      <button className="btn soft block" onClick={reset}>다른 방법으로 연결</button>
    </>:<><h1>PC 연결이 끝났어요</h1><p>PC에 열려 있는 시크릿 창을 모두 닫아 주세요.</p></>}
    {step!=='live'&&step!=='wait'&&step!=='scan'&&<button className="btn ghost block" onClick={exit}>{step==='ended'?'내 장부로':'닫기'}</button>}
  </Panel>;
}
