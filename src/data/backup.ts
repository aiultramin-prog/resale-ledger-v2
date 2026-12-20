/**
 * 백업·복원·로컬 스냅샷.
 * - 내보내기는 쓰기 잠금 + 읽기 전용 트랜잭션 하나에서 모든 테이블을 읽는다.
 *   → 내보내는 동안 거래 데이터가 바뀌지 않고, 내보내기 자체도 거래 데이터를 바꾸지 않는다.
 * - 복원은 검증(Zod·체크섬) → 직전 스냅샷 → 한 트랜잭션. 실패하면 아무것도 바뀌지 않는다.
 */
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { PhotoRecord, SnapshotRecord } from '../domain/types';
import { BackupSchema, formatIssues, type BackupFile } from '../domain/schema';
import { ulid } from '../domain/ids';
import { DATA_TABLES, type LedgerKind } from './db';
import type { Repo } from './repo';
import { ValidationError, withWriteLock } from './tx';

export const APP_VERSION = '2.2.0';
export const BACKUP_FORMAT_VERSION = 1;

type Data = Record<string, unknown[]>;

async function sha256(text: string | ArrayBuffer): Promise<string> {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', typeof text === 'string' ? new TextEncoder().encode(text) : text);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 일관된 시점의 전체 읽기 (쓰기 잠금 안에서 읽기 전용 트랜잭션) */
export async function readAll(repo: Repo, opts: { photos: boolean; ops: boolean }) {
  return withWriteLock(repo.lockName, () =>
    repo.db.transaction('r', repo.db.tables, async () => {
      const data: Data = {};
      for (const t of DATA_TABLES) data[t] = await repo.db.table(t).toArray();
      data.ops = opts.ops ? await repo.db.ops.toArray() : [];
      const photos: PhotoRecord[] = opts.photos ? await repo.db.photos.toArray() : [];
      return { data, photos };
    }),
  );
}

function ledgerName(kind: LedgerKind): 'main' | 'sample' {
  return kind;
}

export interface ExportResult {
  filename: string;
  blob: Blob;
  counts: Record<string, number>;
}

export async function exportBackup(repo: Repo, format: 'json' | 'zip'): Promise<ExportResult> {
  const { data, photos } = await readAll(repo, { photos: format === 'zip', ops: true });
  data.photos = await Promise.all(
    photos.map(async ({ blob, thumb, ...meta }) => ({
      ...meta,
      imageHash: await sha256(await blob.arrayBuffer()),
      thumbHash: await sha256(await thumb.arrayBuffer()),
    })),
  );
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(data)) counts[k] = v.length;
  const dataJson = JSON.stringify(data);
  const file = {
    format: 'namgim-backup',
    formatVersion: BACKUP_FORMAT_VERSION,
    app: 'namgim',
    appVersion: APP_VERSION,
    ledger: ledgerName(repo.opts.kind),
    exportedAt: new Date().toISOString(),
    deviceId: repo.opts.deviceId,
    counts,
    checksum: await sha256(dataJson),
    data,
  };
  const stamp = file.exportedAt
    .slice(0, 16)
    .replace(/[-:T]/g, '')
    .replace(/^(\d{8})(\d{4})$/, '$1-$2');
  const prefix = repo.opts.kind === 'sample' ? 'namgim-sample' : 'namgim';
  const json = JSON.stringify(file);
  if (format === 'json') {
    return { filename: `${prefix}-backup-${stamp}.json`, blob: new Blob([json], { type: 'application/json' }), counts };
  }
  const entries: Record<string, Uint8Array> = { 'data.json': strToU8(json) };
  for (const p of photos) {
    entries[`photos/${p.id}.webp`] = new Uint8Array(await p.blob.arrayBuffer());
    entries[`photos/${p.id}.thumb.webp`] = new Uint8Array(await p.thumb.arrayBuffer());
  }
  const zipped = zipSync(entries, { level: 6 });
  return {
    filename: `${prefix}-backup-${stamp}.zip`,
    blob: new Blob([zipped as BlobPart], { type: 'application/zip' }),
    counts: { ...counts, photoFiles: photos.length },
  };
}

export interface ParsedBackup {
  file: BackupFile;
  photos: Map<string, { blob: Blob; thumb: Blob }>;
  checksumOk: boolean;
}

/** 파일(JSON 또는 ZIP)을 해석·검증. 저장하지 않는다. */
export async function parseBackup(bytes: Uint8Array): Promise<ParsedBackup> {
  let json: string;
  const photos = new Map<string, { blob: Blob; thumb: Blob }>();
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isZip) {
    let files: Record<string, Uint8Array>;
    try {
      files = unzipSync(bytes);
    } catch {
      throw new ValidationError('ZIP 파일을 열 수 없어요.');
    }
    if (!files['data.json']) throw new ValidationError('ZIP 안에 data.json이 없어요.');
    json = strFromU8(files['data.json']);
    for (const name of Object.keys(files)) {
      const m = /^photos\/(.+)\.webp$/.exec(name);
      if (!m || m[1].endsWith('.thumb')) continue;
      const thumb = files[`photos/${m[1]}.thumb.webp`];
      photos.set(m[1], {
        blob: new Blob([files[name] as BlobPart], { type: 'image/webp' }),
        thumb: new Blob([(thumb ?? files[name]) as BlobPart], { type: 'image/webp' }),
      });
    }
  } else {
    json = new TextDecoder().decode(bytes);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new ValidationError('JSON 형식이 아니에요.');
  }
  const parsed = BackupSchema.safeParse(raw);
  if (!parsed.success) throw new ValidationError('남김 백업 파일 형식이 아니거나 손상되었어요.', formatIssues(parsed.error));
  if (parsed.data.formatVersion > BACKUP_FORMAT_VERSION) {
    throw new ValidationError('더 새 버전의 앱에서 만든 백업이에요. 앱을 업데이트한 뒤 복원해 주세요.');
  }
  for (const m of parsed.data.data.photos) {
    const bin = photos.get(m.id);
    if (!bin?.blob.size || !bin.thumb.size) throw new ValidationError('사진이 빠진 백업이에요. 원본 ZIP을 확인해 주세요.');
    if (
      (m.imageHash && m.imageHash !== (await sha256(await bin.blob.arrayBuffer()))) ||
      (m.thumbHash && m.thumbHash !== (await sha256(await bin.thumb.arrayBuffer())))
    ) {
      throw new ValidationError('사진 체크섬이 일치하지 않아요. 다른 백업을 선택해 주세요.');
    }
  }
  const checksumOk = (await sha256(JSON.stringify((raw as { data: unknown }).data))) === parsed.data.checksum;
  return { file: parsed.data, photos, checksumOk };
}

export interface RestoreSummary {
  mode: 'replace' | 'merge';
  added: number;
  updated: number;
  kept: number;
  photos: number;
}

/** 복원. replace: 현재 장부를 백업 내용으로 교체 / merge: 없는 기록 추가, 같은 id는 더 최근 수정본 */
export async function restoreBackup(repo: Repo, parsed: ParsedBackup, mode: 'replace' | 'merge'): Promise<RestoreSummary> {
  if (!parsed.checksumOk) throw new ValidationError('체크섬이 맞지 않아 복원하지 않았어요. 파일이 손상되었을 수 있어요.');
  if (parsed.file.ledger !== repo.opts.kind) throw new ValidationError('샘플과 내 장부는 따로 복원해 주세요.');
  const d = parsed.file.data as unknown as Data;
  for (const t of [...DATA_TABLES, 'ops', 'photos']) {
    const keys = (d[t] ?? []).map((value) => {
      const r = value as Record<string, unknown>;
      return t === 'meta' || t === 'captures' ? r.key : t === 'legacyTombstones' ? r.legacyId : r.id;
    });
    if (new Set(keys).size !== keys.length) throw new ValidationError('중복된 기록 ID가 있는 백업이에요. 복원을 중단했어요.');
  }

  const summary: RestoreSummary = { mode, added: 0, updated: 0, kept: 0, photos: 0 };
  await repo.run(mode === 'replace' ? '백업 복원(교체)' : '백업 복원(병합)', async (tx) => {
    const before = await snapshotIn(repo, 'before-restore');
    if (mode === 'replace') {
      await replaceRows(repo, d, before);
      summary.added = d.items.length + d.expenses.length + d.lots.length;
    } else {
      for (const t of ['items', 'lots', 'expenses', 'channels', 'categories', 'captures', 'legacyTombstones', 'inbox']) {
        const rows = (d[t] ?? []) as Record<string, unknown>[];
        const tbl = tx.db.table(t);
        for (const r of rows) {
          const key = (r.id ?? r.key ?? r.legacyId) as string;
          const cur = (await tbl.get(key)) as Record<string, unknown> | undefined;
          const counted = t === 'items' || t === 'lots' || t === 'expenses';
          if (!cur) {
            await tbl.put(r);
            if (counted) summary.added++;
          } else if (String(r.updatedAt ?? '') > String(cur.updatedAt ?? '')) {
            await tbl.put({ ...r, rev: Math.max(Number(cur.rev ?? 0), Number(r.rev ?? 0)) + 1 });
            if (counted) summary.updated++;
          } else if (counted) summary.kept++;
        }
      }
      // 재고번호 순번은 큰 값을 유지
      for (const key of ['seq:item', 'seq:lot']) {
        const incoming = ((d.meta ?? []) as { key: string; value: number }[]).find((m) => m.key === key)?.value ?? 0;
        const cur = ((await tx.db.meta.get(key))?.value as number) ?? 0;
        if (incoming > cur) await tx.db.meta.put({ key, value: incoming });
      }
      const ops = (d.ops ?? []) as { id: string }[];
      for (const op of ops) if (!(await tx.db.ops.get(op.id))) await tx.db.ops.add(op as never);
    }
    const photoMeta = (d.photos ?? []) as Array<Omit<PhotoRecord, 'blob' | 'thumb'>>;
    for (const m of photoMeta) {
      const bin = parsed.photos.get(m.id);
      if (!bin) throw new ValidationError('백업에 사진 파일이 빠져 있어요.');
      await tx.db.photos.put({ ...m, blob: bin.blob, thumb: bin.thumb } as PhotoRecord);
      summary.photos++;
    }
    await verifyLinks(repo);
    tx.log('meta', 'restore', 'update', null, { mode, from: parsed.file.exportedAt, counts: parsed.file.counts });
  });
  return summary;
}

// ───────────── 로컬 자동 스냅샷 ─────────────

const AUTO_KEEP = 7;
const OTHER_KEEP = 10;

// 복원/가져오기와 직전 상태 저장은 반드시 같은 쓰기 트랜잭션에서 처리한다.
export async function snapshotIn(repo: Repo, reason: SnapshotRecord['reason']): Promise<SnapshotRecord> {
  const data: Data = {};
  const full = reason === 'before-restore' || reason === 'manual';
  for (const t of DATA_TABLES) data[t] = await repo.db.table(t).toArray();
  if (full) data.ops = await repo.db.ops.toArray();
  const photos = full ? await repo.db.photos.toArray() : undefined;
  const counts: Record<string, number> = {};
  for (const [k, v] of Object.entries(data)) counts[k] = v.length;
  if (photos) counts.photos = photos.length;
  const snap = { id: ulid(), at: new Date().toISOString(), reason, counts, json: JSON.stringify(data), photos };
  await repo.db.snapshots.add(snap);
  const all = await repo.db.snapshots.orderBy('at').reverse().toArray();
  const autos = all.filter((s) => s.reason === 'auto');
  const others = all.filter((s) => s.reason !== 'auto');
  const drop = [...autos.slice(AUTO_KEEP), ...others.slice(OTHER_KEEP)].map((s) => s.id);
  if (drop.length) await repo.db.snapshots.bulkDelete(drop);
  return snap;
}

export async function createSnapshot(repo: Repo, reason: SnapshotRecord['reason']): Promise<SnapshotRecord> {
  return withWriteLock(repo.lockName, () => repo.db.transaction('rw', repo.db.tables, () => snapshotIn(repo, reason)));
}

type Row = Record<string, unknown>;
async function replaceRows(repo: Repo, data: Data, before: SnapshotRecord) {
  const old = JSON.parse(before.json) as Data;
  for (const t of DATA_TABLES) {
    const table = repo.db.table(t);
    const prev = new Map((old[t] as Row[]).map((r) => [r.id, r]));
    const rows = ((data[t] ?? []) as Row[]).map((r) => {
      // 복원 전 열린 편집창이 같은 버전 번호로 덮어쓰지 못하게 한다.
      const cur = prev.get(r.id);
      if (!cur || typeof r.rev !== 'number' || typeof cur.rev !== 'number') return r;
      const rev = Math.max(cur.rev, r.rev) + 1;
      return { ...r, rev, ...(t === 'items' && r.v1ImportedRev === r.rev ? { v1ImportedRev: rev } : {}) };
    });
    await table.clear();
    if (rows.length) await table.bulkPut(rows);
  }
  await repo.db.meta.put({ key: 'ledgerKind', value: repo.opts.kind });
  if (data.ops) {
    await repo.db.ops.clear();
    if (data.ops.length) await repo.db.ops.bulkPut(data.ops as never[]);
  }
}

async function verifyLinks(repo: Repo) {
  const { db } = repo;
  const items = await db.items.toArray();
  const lots = await db.lots.toArray();
  const unique = (values: (string | undefined)[], label: string) => {
    const keys = values.filter(Boolean);
    if (new Set(keys).size !== keys.length)
      throw new ValidationError(label + ' 중복이 있어 복원을 중단했어요. 두 장부를 따로 보관해 주세요.');
  };
  unique(
    items.map((x) => x.code),
    '재고번호',
  );
  unique(
    lots.map((x) => x.code),
    '묶음번호',
  );
  unique(
    items.map((x) => x.legacyId),
    '기존 물건 ID',
  );
  unique(
    (await db.expenses.toArray()).map((x) => x.legacyId),
    '기존 지출 ID',
  );
  const lotIds = new Set(lots.map((x) => x.id));
  const photos = new Map((await db.photos.toArray()).map((p) => [p.id, p.itemId]));
  for (const item of items) {
    if (item.lotId && !lotIds.has(item.lotId)) throw new ValidationError('연결된 묶음 정보가 빠졌어요.');
    if (!item.photoId) continue;
    // JSON에는 사진이 없다. 현재 기기의 동일한 물건과 사진 ID만 보존한다.
    if (photos.get(item.photoId) !== item.id) {
      delete item.photoId;
      await db.items.put(item);
    } else photos.delete(item.photoId);
  }
  if (photos.size) await db.photos.bulkDelete([...photos.keys()]);
  for (const [kind, rows] of [
    ['item', items],
    ['lot', lots],
  ] as const) {
    const key = 'seq:' + kind;
    const cur = Number((await db.meta.get(key))?.value ?? 0);
    const max = rows.reduce((n, x) => Math.max(n, Number(x.code.split('-')[1]) || 0), 0);
    if (!Number.isSafeInteger(cur) || cur < max) await db.meta.put({ key, value: max });
  }
}

/** 하루 한 번 자동 스냅샷 */
export async function autoSnapshotIfDue(repo: Repo, hours = 20): Promise<boolean> {
  const last = await repo.db.snapshots.where('reason').equals('auto').reverse().sortBy('at');
  const newest = last[0];
  if (newest && Date.now() - Date.parse(newest.at) < hours * 3600_000) return false;
  const items = await repo.db.items.count();
  if (!items) return false;
  await createSnapshot(repo, 'auto');
  return true;
}

export async function restoreSnapshot(repo: Repo, id: string) {
  await repo.run('스냅샷으로 되돌리기', async (tx) => {
    const snap = await tx.db.snapshots.get(id);
    if (!snap) throw new ValidationError('스냅샷을 찾을 수 없어요.');
    const before = await snapshotIn(repo, 'before-restore');
    await replaceRows(repo, JSON.parse(snap.json) as Data, before);
    if (snap.photos?.length) await tx.db.photos.bulkPut(snap.photos);
    await verifyLinks(repo);
    tx.log('meta', 'snapshot-restore', 'update', null, { snapshot: id, at: snap.at });
  });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
