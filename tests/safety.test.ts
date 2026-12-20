import { unzipSync, zipSync } from 'fflate';
import { parseAmount } from '../src/domain/money';
import { describe, expect, it } from 'vitest';
import { LedgerDB, type LedgerKind } from '../src/data/db';
import { Repo } from '../src/data/repo';
import { exportBackup, parseBackup, restoreBackup, restoreSnapshot } from '../src/data/backup';
import { applyV1Import, parseV1, planV1Import } from '../src/data/importV1';
import { addCaptures, commitDrafts, sellCandidates } from '../src/data/inbox';
import { extractCaptures } from '../src/domain/capture';
import { todayISO } from '../src/domain/dates';

let seq = 0;
async function freshRepo(kind: LedgerKind = 'main') {
  const db = new LedgerDB(`safety-${kind}-${++seq}-${Date.now()}`);
  await db.open();
  const repo = new Repo(db, { kind, deviceId: 'TESTDEV' });
  await repo.ensureInitialized();
  return repo;
}

const T = todayISO();

async function device(repo: Repo, name = '아이폰 15 프로') {
  return (
    await repo.createItem({ name, categoryId: 'phone', storage: '256GB', usage: 'resale', buy: { date: T, price: 700000 } })
  ).result[0];
}
async function pictured(repo: Repo) {
  const item = await device(repo);
  const blob = new Blob(['sample'], { type: 'image/webp' });
  await repo.setPhoto(item.id, item.rev, { blob, thumb: blob, bytes: blob.size, width: 1, height: 1 });
  return (await repo.db.items.get(item.id))!;
}
async function data(repo: Repo, format: 'json' | 'zip' = 'json') {
  return new Uint8Array(await (await exportBackup(repo, format)).blob.arrayBuffer());
}
async function drafts(repo: Repo, ...links: string[]) {
  return (
    await addCaptures(
      repo,
      links.flatMap((x) => extractCaptures('#/quick?' + x)),
    )
  ).result.added.map((d) => d.id);
}
const v1 = (price = 100) => parseV1(JSON.stringify({ items: [{ id: 'v1a', name: '물건', buyDate: T, buyPrice: price }] }));
describe('가져오기 안전성', () => {
  it('같은 파일을 두 탭에서 미리 본 후 중복 등록하지 않는다', async () => {
    const r = await freshRepo();
    const p = await planV1Import(r, v1());
    const q = await planV1Import(r, v1());
    await applyV1Import(r, p);
    await expect(applyV1Import(r, q)).rejects.toThrow();
    expect(await r.db.items.count()).toBe(1);
  });
  it('미리보기 뒤의 편집은 덮어쓰지 않는다', async () => {
    const r = await freshRepo();
    await applyV1Import(r, await planV1Import(r, v1()));
    const p = await planV1Import(r, v1(200));
    const i = (await r.db.items.toArray())[0];
    await r.updateItem(i.id, i.rev, { name: '최신' });
    await expect(applyV1Import(r, p)).rejects.toThrow();
    expect((await r.db.items.get(i.id))!.name).toBe('최신');
  });
  it('삭제 이력만 먼저 가져온 다음 과거 백업에서 부활하지 않는다', async () => {
    const r = await freshRepo();
    const deleted = parseV1(JSON.stringify({ items: [], deleted: [{ kind: 'item', id: 'v1a' }] }));
    await applyV1Import(r, await planV1Import(r, deleted));
    await applyV1Import(r, await planV1Import(r, v1()));
    expect(await r.db.items.count()).toBe(0);
  });
  it('중복 지출 ID가 들어오면 전체 거부', async () => {
    const r = await freshRepo();
    const e = { id: 'e', date: T, amount: 99 };
    const p = await planV1Import(r, parseV1(JSON.stringify({ items: [], expenses: [e, e] })));
    await expect(applyV1Import(r, p)).rejects.toThrow();
    expect(await r.db.expenses.count()).toBe(0);
  });
  it('해석 불가 금액을 0원으로 바꾸지 않는다', async () => {
    const r = await freshRepo();
    const p = await planV1Import(r, parseV1('{"items":[{"id":"x","buyPrice":"오류금액"}]}'));
    await expect(applyV1Import(r, p)).rejects.toThrow();
  });
});
describe('백업의 경계와 사진', () => {
  it('샘플 백업은 본 장부에서 차단', async () => {
    const r = await freshRepo();
    await device(r);
    await expect(restoreBackup(r, await parseBackup(await data(await freshRepo('sample'))), 'replace')).rejects.toThrow();
    expect(await r.db.items.count()).toBe(1);
  });
  it('JSON 교체 후 같은 사진 ID의 기존 사진 유지', async () => {
    const r = await freshRepo();
    const i = await pictured(r);
    await restoreBackup(r, await parseBackup(await data(r)), 'replace');
    expect((await r.db.photos.get(i.photoId!))?.blob.size).toBe(6);
  });
  it('다른 기기의 JSON을 읽은 뒤 없는 사진 참조 제거', async () => {
    const r = await freshRepo(),
      other = await freshRepo();
    const i = await pictured(r);
    await restoreBackup(other, await parseBackup(await data(r)), 'replace');
    expect((await other.db.items.get(i.id))?.photoId).toBeUndefined();
  });
  it('교체 직전 스냅샷으로 물건과 사진 함께 복구', async () => {
    const r = await freshRepo();
    const i = await pictured(r);
    await restoreBackup(r, await parseBackup(await data(await freshRepo())), 'replace');
    const s = (await r.db.snapshots.toArray())[0];
    await restoreSnapshot(r, s.id);
    expect((await r.db.photos.get(i.photoId!))?.blob.size).toBe(6);
  });
  for (const action of ['누락', '변조'])
    it('사진 ' + action + ' ZIP 거부', async () => {
      const r = await freshRepo();
      const i = await pictured(r);
      const files = unzipSync(await data(r, 'zip'));
      const path = 'photos/' + i.photoId + '.webp';
      if (action === '누락') delete files[path];
      else files[path][0] ^= 1;
      await expect(parseBackup(zipSync(files))).rejects.toThrow();
    });
  it('독립 기기가 같은 재고번호를 쓴 경우 병합 중단', async () => {
    const r = await freshRepo(),
      other = await freshRepo();
    await device(r);
    await device(other, '맥북');
    await expect(restoreBackup(r, await parseBackup(await data(other)), 'merge')).rejects.toThrow();
    expect(await r.db.items.count()).toBe(1);
  });
});
describe('받은함 안전성', () => {
  for (const link of ['name=B&rid=x', 'name=A&rid=y'])
    it('일괄 등록 중 중복 ' + link, async () => {
      const r = await freshRepo();
      const ids = await drafts(r, 'mode=add&name=A&buyPrice=100&rid=x', 'mode=add&buyPrice=100&' + link);
      expect(ids).toHaveLength(2);
      await expect(commitDrafts(r, ids)).rejects.toThrow();
      expect(await r.db.items.count()).toBe(0);
    });
  it('재고번호가 같아도 용량이 다르면 자동 선택을 중단', async () => {
    const r = await freshRepo();
    const i = await device(r);
    const d = extractCaptures('#/quick?mode=sell&target=' + i.code + '&name=아이폰15프로 512GB&sellPrice=79만')[0].drafts[0].data;
    expect(sellCandidates(d, [i]).auto).toBeNull();
  });
  it('두 판매 초안이 같은 물건을 선택하면 다른 재고로 옮기지 않는다', async () => {
    const r = await freshRepo();
    const i = await device(r);
    await device(r);
    const ids = await drafts(
      r,
      'mode=sell&target=' + i.code + '&sellPrice=79만',
      'mode=sell&name=아이폰15프로 256GB&sellPrice=80만',
    );
    await expect(commitDrafts(r, ids)).rejects.toThrow();
    expect(await r.db.items.where('status').equals('sold').count()).toBe(0);
  });
});

it('0만 원, 0억 원은 0원으로 처리', () => {
  expect(parseAmount('0만 원')).toBe(0);
  expect(parseAmount('0억 원')).toBe(0);
  expect(parseAmount('만 원')).toBe(10000);
});
it('기존 지출 삭제 이력은 같은 ID의 물건에 적용하지 않는다', async () => {
  const r = await freshRepo();
  const original = parseV1(
    JSON.stringify({ items: [{ id: 'same', buyPrice: 100 }], expenses: [{ id: 'same', date: T, amount: 99 }] }),
  );
  await applyV1Import(r, await planV1Import(r, original));
  const deletion = parseV1(JSON.stringify({ items: [], deleted: [{ id: 'same', kind: 'expense' }] }));
  await applyV1Import(r, await planV1Import(r, deletion));
  await applyV1Import(r, await planV1Import(r, original));
  const t = (await r.computeNow()).totals;
  expect(t.inventoryCost).toBe(100);
  expect(t.expensesTotal).toBe(0);
});
it('복원 직전의 편집창으로 복원 후 장부를 덮어쓰지 않는다', async () => {
  const r = await freshRepo();
  const i = await device(r);
  await restoreBackup(r, await parseBackup(await data(r)), 'replace');
  await expect(r.updateItem(i.id, i.rev, { name: '이전 편집' })).rejects.toThrow();
});
it('복원 중 저장 실패 시 사진과 장부를 함께 롤백', async () => {
  const r = await freshRepo();
  const i = await pictured(r);
  r.failNext = true;
  await expect(restoreBackup(r, await parseBackup(await data(await freshRepo())), 'replace')).rejects.toThrow('오류 주입');
  expect((await r.db.photos.get(i.photoId!))?.blob.size).toBe(6);
  expect((await r.db.items.get(i.id))?.photoId).toBe(i.photoId);
  expect(await r.db.snapshots.count()).toBe(0);
});
describe('받은함 묶음 원가', () => {
  const lot = 'mode=add&n=2&lot=구매&lotPrice=100만&1.name=노트북&1.buyPrice=60만&2.name=모니터&2.buyPrice=40만';
  it('공통 배송비는 한 번만 더하고 개별 배송비도 보존', async () => {
    const r = await freshRepo();
    const ids = await drafts(r, lot + '&buyShip=1만&1.buyShip=2천');
    await commitDrafts(r, ids);
    expect((await r.computeNow()).totals.inventoryCost).toBe(1012000);
  });
  it('JSON 공통 비용은 한 번만 더한다', async () => {
    const r = await freshRepo();
    const links = extractCaptures(
      JSON.stringify({
        mode: 'add',
        lot: '구매',
        lotPrice: '100만',
        buyShip: '1만',
        items: [
          { name: 'A', buyPrice: '60만' },
          { name: 'B', buyPrice: '40만' },
        ],
      }),
    );
    const { result } = await addCaptures(r, links);
    expect(result.added).toHaveLength(2);
    await commitDrafts(
      r,
      result.added.map((d) => d.id),
    );
    expect((await r.computeNow()).totals.inventoryCost).toBe(1010000);
  });
  it('묶음을 일부만 등록해서 총액을 두 번 기록하지 않는다', async () => {
    const r = await freshRepo();
    const ids = await drafts(r, lot);
    await expect(commitDrafts(r, ids.slice(0, 1))).rejects.toThrow();
    expect(await r.db.lots.count()).toBe(0);
  });
  it('같은 이름의 별도 묶음 링크 두 개는 총액도 따로 계산', async () => {
    const r = await freshRepo();
    const ids = await drafts(r, lot, lot.replace('노트북', '본체').replace('모니터', '키보드'));
    await commitDrafts(r, ids);
    expect(await r.db.lots.count()).toBe(2);
    expect((await r.computeNow()).totals.inventoryCost).toBe(2000000);
  });
});
