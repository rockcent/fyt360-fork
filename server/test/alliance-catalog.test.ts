import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import crypto from 'node:crypto';
import express from 'express';
import { createAllianceRouter } from '../src/routes/alliance.js';
import { catalogDate, readActivities } from '../src/lib/alliance-catalog.js';

test('activity traversal follows total beyond a false hasMore and deduplicates updates', async () => {
  const calls: number[] = [];
  const rows = await readActivities(async (page) => {
    calls.push(page);
    return { status_code: 200, data: { total: 4, hasMore: false, list: [
      { actid: page === 3 ? 1 : page, act_name: `活动 ${page}` },
      ...(page === 3 ? [{ actid: 4, act_name: '活动 4' }] : []),
    ] } };
  });
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].act_name, '活动 3');
  assert.equal(catalogDate('2036-02-30', true), null);
  assert.equal(catalogDate('2036-02-29', true), '2036-02-29T15:59:59.000Z');
});

test('partial failure, early empty, repeated and capped activity pages fail closed', async () => {
  const payload = (id: number) => ({ status_code: 200, data: { total: 50, list: [{ actid: id, act_name: '活动' }] } });
  for (const load of [
    async (page: number) => page === 1 ? payload(page) : Promise.reject(new Error('timeout')),
    async () => ({ status_code: 200, data: { total: 50, list: [] } }),
    async () => payload(1),
    async (page: number) => payload(page),
  ]) await assert.rejects(readActivities(load));
});

test('catalog checks signed site and dedicated permission before loading any provider', async () => {
  let calls = 0;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = 'test-key';
  const secret = 'test-secret-used-only-in-memory';
  const app = express();
  app.use('/api/integration/alliance', createAllianceRouter({
    loadKeys: () => ({ [key]: { secret, sites: ['test-a', 'test-b'], catalogSites: ['test-a'] } }),
    resolveCatalogSite: async () => { calls += 1; return 'fixture'; },
    readCatalog: async () => ({ items: [], hasMore: false, cursor: null }),
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const endpoint = '/api/integration/alliance/catalog';
  try {
    for (const [query, status, signed] of [
      ['kind=jd&site=test-a', 401, false],
      ['kind=jd&site=other', 403, true],
      ['kind=jd&site=test-b', 403, true],
      ['kind=tb&page=2&site=test-a', 400, true],
      ['kind=jd&site=test-a', 200, true],
      ['kind=jd&site=test-a', 200, true],
    ] as const) {
      const digest = crypto.createHash('sha256').update(query).digest('hex');
      const sig = crypto.createHmac('sha256', secret).update(['GET', endpoint, key, timestamp, digest].join('\n')).digest('hex');
      const headers = signed ? { 'x-alliance-key': key, 'x-alliance-timestamp': timestamp, 'x-alliance-signature': sig } : undefined;
      const response = await fetch(`http://127.0.0.1:${address.port}${endpoint}?${query}`, { headers });
      assert.equal(response.status, status);
      await response.text();
    }
    assert.equal(calls, 4);
  } finally {
    server.close();
  }
});

test('goods projection retains one observation per site and never treats a VIP discount rate as coupon value', async () => {
  const { createCatalogReader } = await import('../src/lib/alliance-catalog.js');
  const vip = { goodsId: 'vip-1', goodsName: '测试商品', marketPrice: '89.90', vipPrice: '32.90',
    discount: '3.6', couponInfo: { useEndTime: '2026-12-25', link: 'provider-only' }, link: 'provider-only' };
  const reader = createCatalogReader({
    readGoodsList: async () => ({ items: [vip, vip], cursor: null, hasMore: false, size: 20 }),
    readGoodsDetail: async () => ({ ...vip, goodsId: 'different-product' }),
    fetchActivityPage: async () => null,
    fetchFasttype: async () => ({ ok: true, data: [] }),
  });
  const query = { kind: 'vip', keyword: '', page: 1 } as const;
  const a = await reader('a', 'internal-key', query);
  const b = await reader('b', 'internal-key', query);
  assert.equal(a.items.length, 1);
  assert.notEqual(a.items[0].ref, b.items[0].ref);
  assert.equal(a.items[0].coupon, null);
  assert.equal(a.items[0].endsAt, '2026-12-25T15:59:59.000Z');
  assert.equal(JSON.stringify(a).includes('provider-only'), false);
  await assert.rejects(reader('b', 'internal-key', { ...query, candidate: a.items[0].ref }));
  await assert.rejects(reader('a', 'internal-key', { ...query, candidate: a.items[0].ref }));
});

test('JD preserves the observed list item and never requests detail for an opaque identifier', async () => {
  const { createCatalogReader } = await import('../src/lib/alliance-catalog.js');
  const fixture: Record<string, unknown> = {
    goods_id: 'opaque-catalog-id', itemId: 'opaque-catalog-id', skuId: '',
    goods_name: '京东列表样例', price: 20, price_after: 17,
  };
  let details = 0;
  const reader = createCatalogReader({
    readGoodsList: async () => ({ items: [fixture], cursor: null, hasMore: false, size: 20 }),
    readGoodsDetail: async () => { details += 1; return { goods_id: 'different-item' }; },
    fetchActivityPage: async () => null,
    fetchFasttype: async () => ({ ok: true, data: [] }),
  });
  const q = { kind: 'jd', keyword: '', page: 1 } as const;
  const listing = await reader('a', 'fixture-key', q);
  const item = listing.items[0];
  assert.equal(item.detailAvailable, false);
  assert.equal(item.price, 20);
  assert.doesNotMatch(JSON.stringify(listing), /opaque-catalog-id/);
  await assert.rejects(reader('a', 'fixture-key', { ...q, candidate: item.ref }), { status: 409 });
  assert.equal(details, 0);
  for (const badId of [undefined, ' ', Number.MAX_SAFE_INTEGER + 1]) {
    fixture.goods_id = badId;
    await assert.rejects(reader('a', 'fixture-key', q), { status: 502 });
  }
});

test('catalog dates reject impossible day in a timezone-qualified timestamp', () => {
  assert.equal(catalogDate('2026-02-30 12:00:00'), null);
});

test('typed Taobao cursor, verified goods detail and missing upstream identity', async () => {
  const { createCatalogReader } = await import('../src/lib/alliance-catalog.js');
  const queries: Record<string, unknown>[] = [];
  const pdd = { goods_id: 'fixture', goods_sign: 'signature-internal', goods_name: '测试' };
  let detail: Record<string, unknown> = pdd;
  const reader = createCatalogReader({
    readGoodsList: async (kind, q) => {
      queries.push(q);
      return { items: kind === 'tb' ? [{ goods_id: 'tb-one', goods_name: '测试' }] : [pdd],
        cursor: kind === 'tb' ? 'page-next' : null, cursorParam: 'tb_p', hasMore: kind === 'tb', size: 20 };
    },
    readGoodsDetail: async () => detail,
    fetchActivityPage: async () => null,
    fetchFasttype: async () => ({ ok: true, data: [] }),
  });
  const tb = { kind: 'tb', page: 1, keyword: '' } as const;
  const first = await reader('site', 'fixture', tb);
  assert.match(first.cursor ?? '', /^t\./);
  const second = await reader('site', 'fixture', { ...tb, page: 2, cursor: first.cursor ?? undefined });
  assert.equal(queries[1].tb_p, 'page-next');
  assert.equal(queries[1].min_id, undefined);
  assert.equal(second.hasMore, false);
  await assert.rejects(reader('site', 'fixture', { ...tb, candidate: first.items[0].ref }), { status: 409 });
  const q = { kind: 'pdd', page: 1, keyword: '' } as const;
  const row = (await reader('site', 'fixture', q)).items[0];
  assert.equal(row.detailAvailable, true);
  assert.equal((await reader('site', 'fixture', { ...q, candidate: row.ref })).items[0].ref, row.ref);
  detail = {};
  await assert.rejects(reader('site', 'fixture', { ...q, candidate: row.ref }), { status: 502 });
  detail = { ...pdd, goods_id: 'other' };
  await assert.rejects(reader('site', 'fixture', { ...q, candidate: row.ref }), { status: 409 });
  delete (pdd as Partial<typeof pdd>).goods_sign;
  assert.equal((await reader('site', 'fixture', q)).items[0].detailAvailable, false);
});

test('bounded FYT supplier detail errors are typed and do not carry upstream text', async (t) => {
  const { readGoodsDetail } = await import('../src/lib/goods-read.js');
  const { fetchFasttype } = await import('../src/lib/haojingke.js');
  let reply: () => Promise<Response> = async () => Response.json({ data: {} });
  let redirectMode: string | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    redirectMode = init.redirect;
    return reply();
  });
  await assert.rejects(readGoodsDetail('vip', { goods_id: 'fixture' }, 'fixture', true),
    { status: 502, code: 'CATALOG_INVALID_DETAIL' });
  reply = async () => Response.json({ message: 'private upstream fixture' }, { status: 403 });
  await assert.rejects(readGoodsDetail('vip', { goods_id: 'fixture' }, 'fixture', true),
    { status: 502, code: 'UPSTREAM_REJECTED', message: '供应商拒绝请求' });
  reply = async () => { throw new DOMException('upstream fixture', 'AbortError'); };
  await assert.rejects(readGoodsDetail('vip', { goods_id: 'fixture' }, 'fixture', true), { status: 504, code: 'UPSTREAM_TIMEOUT' });
  reply = async () => Response.json({ status_code: 200, data: [{ id: 1, cname: '积分档位' }] }, { status: 302 });
  assert.equal((await fetchFasttype('fixture-points', '1', false, true)).ok, false);
  assert.equal(redirectMode, 'error');
  reply = async () => Response.json({ status_code: 200, total: 2, data: [{ id: 1, cname: '积分档位' }] });
  assert.equal((await fetchFasttype('fixture-points', '1', false, true)).ok, false);
  reply = async () => Response.json({ status_code: 200, total: 1, data: [{ id: 1, cname: '积分档位' }] });
  assert.equal((await fetchFasttype('fixture-points', '1', false, true)).ok, true);
});
