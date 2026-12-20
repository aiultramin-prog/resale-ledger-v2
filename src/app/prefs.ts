/**
 * 기기별 화면 설정(localStorage, 'namgim.' 접두). 장부 데이터는 여기에 두지 않는다.
 */
import type { LedgerKind } from '../data/db';
import { shortId } from '../domain/ids';

const K = {
  ledger: 'namgim.ledger',
  theme: 'namgim.theme',
  hide: 'namgim.hideAmounts',
  device: 'namgim.deviceId',
  stockView: 'namgim.stockView',
} as const;

function get(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function set(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* 저장 불가 환경 */
  }
}

export type Theme = 'auto' | 'light' | 'dark';

export const prefs = {
  ledger(): LedgerKind {
    return get(K.ledger) === 'sample' ? 'sample' : 'main';
  },
  setLedger(k: LedgerKind) {
    set(K.ledger, k);
  },
  theme(): Theme {
    const t = get(K.theme);
    return t === 'light' || t === 'dark' ? t : 'auto';
  },
  setTheme(t: Theme) {
    set(K.theme, t);
  },
  hide(): boolean {
    return get(K.hide) === '1';
  },
  setHide(v: boolean) {
    set(K.hide, v ? '1' : '0');
  },
  deviceId(): string {
    let id = get(K.device);
    if (!id) {
      id = shortId(10);
      set(K.device, id);
    }
    return id;
  },
  stockView(): 'list' | 'grid' | 'table' {
    const v = get(K.stockView);
    return v === 'grid' || v === 'table' ? v : 'list';
  },
  setStockView(v: 'list' | 'grid' | 'table') {
    set(K.stockView, v);
  },
  stockViewDesk(): 'list' | 'grid' | 'table' {
    const v = get(`${K.stockView}.desk`);
    return v === 'grid' || v === 'list' ? v : 'table';
  },
  setStockViewDesk(v: 'list' | 'grid' | 'table') {
    set(`${K.stockView}.desk`, v);
  },
  draft<T>(key: string): T | null {
    const raw = get(`namgim.draft.${key}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  },
  setDraft(key: string, v: unknown) {
    if (v === null) {
      try {
        localStorage.removeItem(`namgim.draft.${key}`);
      } catch {
        /* */
      }
      return;
    }
    set(`namgim.draft.${key}`, JSON.stringify(v));
  },
};

export function applyTheme(t: Theme) {
  const dark = t === 'dark' || (t === 'auto' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#0E1012' : '#F6F5F1');
}
