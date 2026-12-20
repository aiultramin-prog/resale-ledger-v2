/**
 * IndexedDB 스키마(Dexie). 장부마다 독립된 데이터베이스를 쓴다.
 *   - 내 장부:   namgim-ledger
 *   - 샘플 장부: namgim-sample
 * 두 장부는 어떤 테이블도 공유하지 않는다. 기존 v1 앱의 localStorage·캐시에는 접근하지 않는다.
 */
import Dexie, { type Table, type DexieOptions } from 'dexie';
import type {
  CaptureRecord,
  Category,
  Channel,
  EntityKind,
  Expense,
  InboxDraft,
  Item,
  LegacyTombstone,
  Lot,
  MetaRecord,
  OpRecord,
  PhotoRecord,
  SnapshotRecord,
} from '../domain/types';

export type LedgerKind = 'main' | 'sample';

export const DB_NAMES: Record<LedgerKind, string> = {
  main: 'namgim-independent-ledger',
  sample: 'namgim-independent-sample',
};

export const SCHEMA_VERSION = 2;

export class LedgerDB extends Dexie {
  items!: Table<Item, string>;
  lots!: Table<Lot, string>;
  expenses!: Table<Expense, string>;
  photos!: Table<PhotoRecord, string>;
  channels!: Table<Channel, string>;
  categories!: Table<Category, string>;
  inbox!: Table<InboxDraft, string>;
  captures!: Table<CaptureRecord, string>;
  ops!: Table<OpRecord, string>;
  snapshots!: Table<SnapshotRecord, string>;
  meta!: Table<MetaRecord, string>;
  legacyTombstones!: Table<LegacyTombstone, string>;

  cloud!: Table<{key: string; value: unknown}, string>;
  constructor(name: string, opts?: DexieOptions) {
    super(name, opts);
    this.version(1).stores({
      items: 'id, code, legacyId, status, lotId, categoryId, updatedAt',
      lots: 'id, code',
      expenses: 'id, legacyId, date',
      photos: 'id, itemId',
      channels: 'id, order',
      categories: 'id, order',
      inbox: 'id, state, fp, rid, createdAt',
      captures: 'key, committedAt',
      ops: 'id, batchId, entityId, hlc, at',
      snapshots: 'id, at, reason',
      meta: 'key',
      legacyTombstones: 'legacyId',
    });
    // Sync cursors are local only. Backups and rollbacks must never replace them.
    this.version(SCHEMA_VERSION).stores({cloud:'key'});
  }
}

export const TABLE_OF: Record<EntityKind, keyof LedgerDB & string> = {
  item: 'items',
  lot: 'lots',
  expense: 'expenses',
  channel: 'channels',
  category: 'categories',
  inbox: 'inbox',
  photo: 'photos',
  capture: 'captures',
  meta: 'meta',
  tombstone: 'legacyTombstones',
};

/** 데이터 테이블(스냅샷·백업 대상). photos·ops·snapshots는 따로 다룬다 */
export const DATA_TABLES = [
  'items',
  'lots',
  'expenses',
  'channels',
  'categories',
  'inbox',
  'captures',
  'legacyTombstones',
  'meta',
] as const;
export type DataTable = (typeof DATA_TABLES)[number];
