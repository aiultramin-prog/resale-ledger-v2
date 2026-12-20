import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLedger } from './ledger';
import { useUI } from './ui';
import { go } from './router';
import { syncLedger, type Answer, type SyncResult } from '../data/cloud';
import type { PickSide } from '../data/reconcile';
import { defaultOwner, defaultRepo, githubTransport, recall, remember, type Settings } from '../data/github';
import { Icon } from '../ui/Icon';

const isOfflineFile=location.protocol==='file:'||'__NAMGIM_OFFLINE__' in window;
type Status=Omit<SyncResult,'phase'> & {phase:SyncResult['phase']|'busy'|'failed'|'local';error?:string;at?:number};
const initial:Status={phase:'local',revision:0};
type Connect=(cfg:Settings|null,save?:boolean)=>Promise<void>;
const SyncCtx=createContext<{status:Status;run:(answer?:Answer)=>void;temporary:boolean;connect:Connect;linked:string}>({status:initial,run:()=>{},temporary:false,connect:async()=>{},linked:''});
const label={local:'기기 저장',ok:'동기화됨',empty:'연결됨',conflict:'확인 필요',busy:'동기화 중',failed:'동기화 대기'};
const messages:Record<string,string>={
  account:'처음 연결했던 계정과 달라요. 원래 계정으로 다시 열어 주세요.',
  auth:'저장소 이름과 토큰 만료일, Contents 읽기·쓰기 권한을 확인해 주세요.',
  private:'비공개 전용 저장소만 연결할 수 있어요. 거래 내역을 보내지 않았어요.',
  retry:'다른 기기에서 변경 중이에요. 잠시 뒤 다시 시도해 주세요.',
  size:'한 번에 보낼 수 있는 크기를 넘었어요. 먼저 ZIP 백업을 보관해 주세요.',
  checksum:'내려받은 파일을 검증할 수 없어 적용을 멈췄어요.',
  data:'장부 형식과 연결 정보를 확인할 수 없어 동기화를 멈췄어요.',
  rollback:'클라우드 장부가 이전 버전으로 보여 동기화를 멈췄어요.',
  'empty-write':'빈 장부로 다른 기기의 거래를 지울 수 없어요. 백업에서 복원해 주세요.',
};
function hint(s:Status) {return messages[s.error??'']??'연결을 확인하고 있어요. 인터넷이 돌아오면 자동으로 다시 시도해요.'}
export function SyncProvider({children}:{children:ReactNode}){
  const {repo,kind}=useLedger();
  const temporary=!!repo.opts.temporary;
  const [status,setStatus]=useState<Status>(initial);
  const [config,setConfig]=useState<Settings|null>(null);
  const serial=useRef(0);
  const connect=useCallback<Connect>(async(cfg,save=false)=>{
    ++serial.current;
    if(cfg) {
      const probe=githubTransport(cfg);
      const head=await (await probe('/api/sync')).json();
      const current=(await repo.db.cloud.get('head'))?.value as {owner:string}|undefined;
      if(current&&current.owner!==head.owner)throw Error('account');
    }
    await remember(repo,save?cfg:null);
    setConfig(cfg);
    setStatus(cfg?{phase:'busy',revision:0}:initial);
  },[repo]);
  useEffect(()=>{
    let live=true;
    const seq=serial.current;
    if(kind==='main'&&!temporary && !isOfflineFile) recall(repo).then(value=>{
      if(live && seq===serial.current && value){ setStatus({phase:'busy',revision:0});setConfig(value) }
    }).catch(()=>{if(live)setStatus({...initial,phase:'failed',error:'auth'})});
    return ()=>{live=false};
  },[repo,temporary,kind]);
  const request=useRef<(answer?:Answer)=>void>(()=>{});
  const run=useCallback((answer?:Answer)=>request.current(answer),[]);
  useEffect(()=>{
    if(kind!=='main')return;
    if(!config){
      if(!temporary)return;
      let touched=false;
      repo.onCommit=()=>{touched=true};
      const warn=(e:BeforeUnloadEvent)=>{if(touched){e.preventDefault();e.returnValue=''}};
      window.addEventListener('beforeunload',warn);
      return ()=>{repo.onCommit=undefined;window.removeEventListener('beforeunload',warn)};
    }
    const transport=githubTransport(config);
    let alive=true,busy=false,pending=false,unsaved=false,blocked=false;
    let next:Answer|undefined;
    let timer=0;
    const sync=async(answer?:Answer,foreground=true)=>{
      if(!alive)return;
      if(answer)next=answer;
      if(busy){pending=true;return}
      busy=true;
      if(foreground)setStatus(s=>({...s,phase:'busy'}));
      try {
        const action=next;
        next=undefined;
        const result=await syncLedger(repo,action,transport);
        if(!alive)return;
        blocked=result.phase==='conflict';
        unsaved=blocked || pending;
        if(!pending)setStatus({...result,at:Date.now()});

      } catch(e) {
        if(!alive)return;
        const error=e instanceof Error?e.message:'network';
        setStatus(s=>({...s,phase:'failed',error}));

      } finally {
        busy=false;
        if(alive&&pending){pending=false;void sync()}
      }
    };
    request.current=sync;
    repo.onCommit=()=>{
      unsaved=true;
      clearTimeout(timer);
      setStatus(s=>({...s,phase:'busy'}));
      timer=window.setTimeout(()=>void sync(),140);
    };
    const wake=()=>{ if(!document.hidden||unsaved)void sync(undefined,false) };
    const poll=window.setInterval(()=>{ if(!document.hidden&&!blocked&&!busy)void sync(undefined,false) },20000);
    const leaving=(e:BeforeUnloadEvent)=>{if(temporary&&unsaved){e.preventDefault();e.returnValue=''}};
    const returned=(e:PageTransitionEvent)=>{if(e.persisted && temporary)location.reload();else wake()};
    window.addEventListener('online',wake);
    window.addEventListener('pageshow',returned);
    window.addEventListener('focus',wake);
    window.addEventListener('beforeunload',leaving);
    document.addEventListener('visibilitychange',wake);
    void sync();
    return ()=>{
      alive=false;
      repo.onCommit=undefined;
      window.clearInterval(poll);clearTimeout(timer);
      window.removeEventListener('online',wake);
      window.removeEventListener('pageshow',returned);
      window.removeEventListener('focus',wake);
      window.removeEventListener('beforeunload',leaving);
      document.removeEventListener('visibilitychange',wake);
    };
  },[kind,repo,temporary,config]);
  return <SyncCtx.Provider value={{status,temporary,run,connect,linked:config?config.owner+'/'+config.repo:''}}>{children}</SyncCtx.Provider>;
}
export function SyncBadge(){
  const {status:s}=useContext(SyncCtx);
  const {kind}=useLedger();
  if(kind==='sample')return null;
  return <button className={'cloud-tag '+s.phase} onClick={()=>go('/more/sync')} aria-label={'기기 동기화 · '+label[s.phase]}>
    <Icon name={s.phase==='ok'?'cloudCheck':'refresh'} size={17}/>{label[s.phase]}
  </button>
}
export function SyncNotice(){
  const {status:s,temporary}=useContext(SyncCtx);
  const {kind}=useLedger();
  if(kind==='sample')return null;
  const alert=s.phase==='failed'||s.phase==='conflict';
  if(!temporary&&!alert)return null;
  const canLeave=s.phase==='ok'||s.phase==='empty'||s.phase==='local';
  return <div className={'cloud-notice'+(alert?' issue':'')}>
    <button onClick={()=>go('/more/sync')}><Icon name={alert?'alert':'shield'} size={17}/>
      {alert?(s.phase==='conflict'?'두 기기에서 같은 거래를 수정했어요 · 확인하기':temporary?'저장 대기 중 · 창을 닫지 마세요':'동기화 대기 중 · 자세히 보기'):'공용 PC · '+(s.phase==='local'?'연결 안 됨':label[s.phase])}
    </button>
    {temporary&&<button className="cloud-exit" disabled={!canLeave} onClick={()=>location.replace('about:blank')}>종료</button>}
  </div>
}
export function CloudSettings(){
  const {status:s,run,temporary,connect,linked}=useContext(SyncCtx);
  const {hide,kind}=useLedger();
  const ui=useUI();
  const [picks,setPicks]=useState<Record<string,PickSide>>({});
  useEffect(()=>setPicks({}),[s.mark,s.revision]);
  const copy=async(shared=false)=>{
    const url=new URL('./'+(shared?'?shared=1':''),location.href).href;
    try{await navigator.clipboard.writeText(url);ui.toast('장부 주소를 복사했어요')}
    catch{window.prompt('주소를 복사해 주세요',url)}
  };
  if(kind==='sample')return <p>샘플 장부는 이 기기에서만 볼 수 있어요.</p>;
  if(isOfflineFile)return <div className="card"><h2>오프라인 실행본</h2><p>이 파일은 인터넷에 연결하지 않아요. 사용이 끝나면 ZIP으로 저장하고 다른 기기에서 복원하세요.</p><button className="btn primary block" onClick={()=>go('/more/backup')}>백업·복원</button></div>;
  return <div className="cloud-settings">
    {!linked && <GitHubLink connect={connect} temporary={temporary}/>}
    {linked && <>
    <section className="card">
      <div className="between"><b>{temporary?'공용 PC 모드':'개인 기기'}</b><span className={'cloud-tag '+s.phase}><Icon name="cloudCheck" size={18}/>{label[s.phase]}</span></div>
      <p role="status">{s.phase==='failed'?hint(s):s.phase==='conflict'?'충돌한 거래만 골라 주세요. 나머지 변경은 함께 저장해요.':s.phase==='empty'?'GitHub에 연결했어요. 기존 장부를 가져오거나 새 거래를 기록해 주세요.':s.phase==='busy'?'변경 사항을 확인하고 있어요.':'저장할 때와 앱을 다시 열 때, 화면을 보는 동안 20초마다 동기화해요.'}</p>
      {s.at&&<p className="cloud-time">마지막 확인 {new Date(s.at).toLocaleTimeString('ko-KR')}</p>}
      {s.phase==='conflict'&&s.conflicts?<div>
        {s.conflicts.map(c=><fieldset className="cloud-choices" key={c.key}>
          <legend>{c.name}</legend>
          {(['local','remote'] as const).map(k=><label key={k}><input type="radio" name={c.key} checked={picks[c.key]===k} onChange={()=>setPicks({...picks,[c.key]:k})}/><span>{k==='local'?'이 기기':'다른 기기'}<small>{hide?'금액 숨김':c[k]}</small></span></label>)}
        </fieldset>)}
        <button className="btn primary block" disabled={s.conflicts.some(c=>!picks[c.key])} onClick={()=>run({revision:s.revision,mark:s.mark,choices:picks})}>선택한 내용으로 동기화</button>
      </div>:<button className="btn primary block" disabled={s.phase==='busy'} onClick={()=>run()}><Icon name="refresh" size={18}/>지금 동기화</button>}
      {s.phase==='failed'&&<button className="btn soft block" onClick={()=>go('/more/backup')}>이 장부 백업하기</button>}
      <p className="cloud-time">{linked} · 비공개</p>
      <button className="btn soft block" disabled={s.phase==='busy'} onClick={async()=>{
        if(await ui.confirm({title:'이 기기 연결을 끊을까요?',body:'저장된 토큰을 지우고 동기화를 멈춰요. GitHub에 올린 장부는 유지돼요.',ok:'연결 끊기'}))await connect(null)
      }}>연결 끊기</button>
    </section></>}
    <section className="card">
      <b>다른 기기에서 열기</b>
      <p>링크에는 장부나 토큰이 없어요. 새 기기에서 같은 비공개 저장소를 연결하세요. 휴대폰에서는 홈 화면에 추가해 두면 편해요.</p>
      <button className="btn soft block" onClick={()=>copy()}><Icon name="copy" size={18}/>내 장부 링크 복사</button>
      <button className="btn soft block" onClick={()=>copy(true)}><Icon name="shield" size={18}/>공용 PC 링크 복사</button>
      <p>공용 PC 링크는 거래를 탭 메모리에서만 열어요. 시크릿 창에서 사용하고 ‘동기화됨’을 확인한 뒤 모든 시크릿 창을 닫아 주세요.</p>
      <a className="btn soft block" href="./namgim-offline.html" download="namgim-offline.html">오프라인 실행 파일 저장</a>
      {temporary&&<p>이 탭의 미전송 기록은 새로고침하거나 닫으면 사라질 수 있어요. 신호가 약할 때는 먼저 백업해 주세요.</p>}
    </section>
  </div>
}

function GitHubLink({connect,temporary}:{connect:Connect;temporary:boolean}){
  const [owner,setOwner]=useState(defaultOwner);
  const [repoName,setName]=useState(defaultRepo);
  const [token,setToken]=useState('');
  const [rememberHere,setRemember]=useState(false);
  const [saving,setSaving]=useState(false);
  const [failed,setFailed]=useState('');
  const {data}=useLedger();
  const ui=useUI();
  const link=async()=>{
    if(!token.trim()||!owner.trim()||!repoName.trim()||saving)return;
    if(data.items.length+data.expenses.length>0&&!await ui.confirm({title:'기기와 GitHub를 연결할까요?',body:'물건과 지출, 메모, 사진을 비공개 저장소와 동기화해요. GitHub의 변경 이력에도 기록이 남아요.',ok:'연결'}))return;
    setFailed('');setSaving(true);
    try{
      await connect({owner:owner.trim(),repo:repoName.trim(),token:token.trim()},!temporary&&rememberHere);
      setToken('');
      ui.toast('GitHub에 연결했어요');
    } catch(e){setFailed(messages[e instanceof Error?e.message:'']||'연결하지 못했어요. 네트워크와 저장소 권한을 확인하세요.')}
    finally{setSaving(false)}
  };
  const createUrl='https://github.com/settings/personal-access-tokens/new?name=Namgim&contents=write&target_name='+encodeURIComponent(owner);
  return <section className="card">
    <div className="between"><b>GitHub 연결</b><span className="pill accent">{temporary?'공용 PC':'개인 기기'}</span></div>
    <p>비공개 장부에 연결할 토큰을 입력하세요. GitHub 비밀번호는 필요 없어요.</p>
    <details className="gh-target">
      <summary>{owner} / {repoName}</summary>
      <label className="field">GitHub 아이디<input className="input" autoCapitalize="none" value={owner} onChange={e=>setOwner(e.target.value)}/></label>
      <label className="field">비공개 저장소<input className="input" autoCapitalize="none" value={repoName} onChange={e=>setName(e.target.value)}/></label>
    </details>
    <ol className="gh-guide">
      <li><a className="link-btn" href={createUrl} target="_blank" rel="noreferrer">GitHub 토큰 만들기</a>를 열어요.</li>
      <li>Only select repositories에서 <b>{repoName}</b> 하나만 선택하세요.</li>
      <li>Contents를 <b>Read and write</b>로 설정하고 Generate token을 누르세요.</li>
    </ol>
    <label className="field"><span className="label">Fine-grained 토큰</span>
      <input type="password" className="input" spellCheck={false} autoComplete="off" autoCapitalize="none" value={token} placeholder="github_pat_…" onChange={e=>setToken(e.target.value)}/>
    </label>
    {!temporary&&<label className="gh-remember"><input type="checkbox" checked={rememberHere} onChange={e=>setRemember(e.target.checked)}/>내 기기에서 자동 연결</label>}
    <p className="field-hint">{temporary?'이 탭에만 연결해요. 시크릿 창을 닫기 전에 동기화를 확인하세요.':'자동 연결은 개인 기기에서만 사용하세요. 토큰은 주소나 백업 파일에 들어가지 않아요.'}</p>
    {failed&&<p role="alert" className="loss">{failed}</p>}
    <button className="btn primary block" disabled={saving||!token.trim()} onClick={link}>{saving?'확인하고 있어요':'내 장부 연결'}</button>
  </section>
}
