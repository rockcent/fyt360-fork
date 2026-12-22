import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { createCatalogReader } from '../src/lib/alliance-catalog.js';
import { HttpError } from '../src/middleware/errors.js';
import { canonicalQuery, createAllianceRouter } from '../src/routes/alliance.js';

const prefix = '/api/integration/alliance';

function signal() {
  let release: () => void = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function serve(t: TestContext, overrides: NonNullable<Parameters<typeof createAllianceRouter>[0]>) {
  const secret = randomUUID();
  const keys = { primary: { secret, sites: ['site-a', 'site-b'], catalogSites: ['site-a', 'site-b'] } };
  const server = express().use(prefix, createAllianceRouter({ loadKeys: () => keys, ...overrides })).listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const get = async (path: string, params: Record<string, string>) => {
    const endpoint = prefix + path;
    const query = canonicalQuery(params);
    const stamp = String(Math.floor((overrides.nowMs?.() ?? Date.now()) / 1000));
    const digest = createHash('sha256').update(query).digest('hex');
    const signature = createHmac('sha256', secret).update(['GET', endpoint, 'primary', stamp, digest].join('\n')).digest('hex');
    const response = await fetch(`http://127.0.0.1:${address.port}${endpoint}?${query}`, {
      headers: { 'x-alliance-key': 'primary', 'x-alliance-timestamp': stamp, 'x-alliance-signature': signature },
      signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, retry: response.headers.get('Retry-After'), body: await response.json() };
  };
  return { get, keys };
}

test('signed catalog returns 200 activities and isolates site references', { timeout: 10_000 }, async t => {
  const pages: number[] = [];
  const reader = createCatalogReader({
    readGoodsList: async () => { throw new Error('unexpected goods request'); },
    readGoodsDetail: async () => { throw new Error('unexpected detail request'); },
    fetchFasttype: async () => { throw new Error('unexpected points request'); },
    fetchActivityPage: async page => {
      pages.push(page);
      return { status_code: 200, data: { total: 200, hasMore: false,
        list: Array.from({ length: 50 }, (_, i) => ({
          actid: (page - 1) * 50 + i + 1, act_name: '合成活动', endtime: '2036-02-29',
        })),
      } };
    },
  });
  const { get } = await serve(t, { resolveCatalogSite: async site => site, readCatalog: reader });
  const response = await get('/catalog', { kind: 'activity', site: 'site-a' });
  assert.equal(response.status, 200);
  assert.deepEqual(pages, [1, 2, 3, 4]);
  const items = response.body.data.items as { ref: string; endsAt: string }[];
  assert.equal(items.length, 200);
  assert.equal(new Set(items.map(item => item.ref)).size, 200);
  assert.ok(items.every(item => item.endsAt === '2036-02-29T15:59:59.000Z'));
  const other = await get('/catalog', { kind: 'activity', site: 'site-b' });
  assert.equal(other.status, 200);
  const otherRefs = new Set(other.body.data.items.map((item: { ref: string }) => item.ref));
  assert.ok(items.every(item => !otherRefs.has(item.ref)));
});

test('12 distinct signed queries stay isolated, a duplicate shares its slot, and the next distinct query can retry', { timeout: 10_000 }, async t => {
  const allStarted = signal();
  const duplicateArrived = signal();
  const release = signal();
  const started = new Set<string>();
  let resolves = 0;
  let providerCalls = 0;
  const { get } = await serve(t, {
    resolveCatalogSite: async site => {
      if (++resolves === 14) duplicateArrived.release();
      return site;
    },
    readCatalog: async (site, _provider, { keyword }) => {
      providerCalls += 1;
      started.add(site + '/' + keyword);
      if (started.size === 12) allStarted.release();
      await release.promise;
      return { items: [{ title: site + '/' + keyword }], cursor: null, hasMore: false };
    },
  });
  const queries = Array.from({ length: 12 }, (_, i) => ({ site: i % 2 ? 'site-b' : 'site-a', kind: 'vip', keyword: String(i) }));
  const active = Promise.all(queries.map(q => get('/catalog', q)));
  void active.catch(() => {});
  let duplicate: ReturnType<typeof get> | undefined;
  try {
    await Promise.race([allStarted.promise, active]);
    const saturated = await get('/catalog', { site: 'site-b', kind: 'vip', keyword: 'overflow' });
    assert.equal(saturated.status, 429);
    assert.equal(saturated.retry, '1');
    duplicate = get('/catalog', queries[0]);
    void duplicate.catch(() => {});
    await Promise.race([duplicateArrived.promise, duplicate]);
  } finally {
    release.release();
  }
  const results = await active;
  for (const [i, result] of results.entries()) {
    assert.equal(result.status, 200);
    assert.equal(result.body.data.items[0].title, queries[i].site + '/' + queries[i].keyword);
  }
  assert.equal((await duplicate)?.status, 200);
  assert.equal(started.size, 12);
  assert.equal(providerCalls, 12);
  assert.equal((await get('/catalog', { site: 'site-b', kind: 'vip', keyword: 'overflow' })).status, 200);
});

test('detail references expire at the exact boundary and can be recovered by listing after reader restart', { timeout: 10_000 }, async t => {
  let time = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => time);
  const product = { goodsId: 'fixture-vip', goodsName: '合成商品', vipPrice: '9.90' };
  const fixture = {
    readGoodsList: async () => ({ items: [product], cursor: null, hasMore: false, size: 20 }),
    readGoodsDetail: async () => product,
    fetchActivityPage: async () => { throw new Error('unexpected activity request'); },
    fetchFasttype: async () => ({ ok: true, data: [] }),
  };
  let reader = createCatalogReader(fixture);
  const { get } = await serve(t, { readCatalog: (...args) => reader(...args), resolveCatalogSite: async site => site });
  const query = { kind: 'vip', site: 'site-a' };
  const first = await get('/catalog', query);
  assert.equal(first.status, 200);
  const candidate = first.body.data.items[0].ref;
  const detail = () => get('/catalog', { ...query, candidate });
  time += 899_999;
  assert.equal((await detail()).status, 200);
  time += 1;
  assert.deepEqual((await detail()).body, { ok: false, code: 'CATALOG_REFERENCE_EXPIRED' });
  assert.equal((await get('/catalog', query)).body.data.items[0].ref, candidate);
  assert.equal((await detail()).status, 200);
  reader = createCatalogReader(fixture);
  assert.equal((await detail()).status, 404);
  assert.equal((await get('/catalog', query)).body.data.items[0].ref, candidate);
  assert.equal((await detail()).status, 200);
});

test('site stop and restore cover access and reads; grant is current at response time', { timeout: 10_000 }, async t => {
  let active = true;
  let resolveCount = 0;
  let revokeAt = Infinity;
  const { get, keys } = await serve(t, {
    resolveCatalogSite: async site => {
      if (!active) throw new HttpError(403, 'synthetic disabled site', 'CATALOG_SITE_DISABLED');
      if (++resolveCount === revokeAt) keys.primary.catalogSites = [];
      return site;
    },
    readCatalog: async () => ({ items: [], hasMore: false, cursor: null }),
  });
  const q = { site: 'site-a' };
  const access = () => get('/catalog/access', q);
  const catalog = () => get('/catalog', { ...q, kind: 'points' });
  assert.equal((await access()).status, 200);
  assert.equal((await catalog()).status, 200);
  active = false;
  for (const response of [await access(), await catalog()]) {
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'CATALOG_SITE_DISABLED');
  }
  active = true;
  assert.equal((await access()).status, 200);
  assert.equal((await catalog()).status, 200);
  revokeAt = resolveCount + 1;
  const revokedAccess = await access();
  keys.primary.catalogSites = ['site-a'];
  revokeAt = resolveCount + 2;
  const revokedCatalog = await catalog();
  for (const response of [revokedAccess, revokedCatalog]) {
    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'CATALOG_SCOPE_REQUIRED');
  }
  keys.primary.catalogSites = ['site-a'];
  assert.equal((await access()).status, 200);
  assert.equal((await catalog()).status, 200);
});
