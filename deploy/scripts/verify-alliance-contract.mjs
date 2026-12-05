#!/usr/bin/env node
/**
 * 跨仓契约验证（Contract v4）：
 *   Part 1：FYT360 mapAllianceEvent() 纯函数 → rockcent-ai-marketing 真实 ledger / economics / fyt-adapter
 *   Part 2：启动真实 Express + allianceRouter 监听 127.0.0.1:0（stubbed 上游 + 临时合成测试密钥），
 *           使用真实 rockcent-ai-marketing/server/alliance/fyt-adapter.js 跑通全部 4 个端点真实 HTTP 请求
 *           及负向安全/隔离/鉴权/参数校验回归。
 *
 * 用法：
 *   node --import tsx deploy/scripts/verify-alliance-contract.mjs
 *   ALLIANCE_DIR=/path/to/rockcent-ai-marketing/server/alliance node --import tsx deploy/scripts/verify-alliance-contract.mjs
 */
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const ALLIANCE = process.env.ALLIANCE_DIR
  ? path.resolve(process.env.ALLIANCE_DIR)
  : path.join(os.homedir(), 'AgentHome/l3/codex/rockcent-ai-marketing/server/alliance');

const requireFromServer = createRequire(path.join(REPO, 'server/package.json'));
const express = requireFromServer('express');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS ${name}`);
    pass += 1;
  } catch (e) {
    console.error(`  FAIL ${name}: ${e?.message ?? e}`);
    fail += 1;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function main() {
  console.log('=== 跨仓契约验证（Contract v4）：FYT360 ↔ rockcent-ai-marketing ===');
  console.log(`  alliance dir: ${ALLIANCE}`);

  // 1. 导入 FYT 模块（纯函数 + Express router 工厂 + errorHandler，不触发 config/DB 启动）
  const { mapAllianceEvent, isSiteAllianceExtendId } = await import(
    pathToFileURL(path.join(REPO, 'server/src/lib/alliance-events.ts')).href
  );
  const { createAllianceRouter } = await import(
    pathToFileURL(path.join(REPO, 'server/src/routes/alliance.ts')).href
  );
  const { errorHandler, notFoundHandler } = await import(
    pathToFileURL(path.join(REPO, 'server/src/middleware/errors.ts')).href
  );
  assert(typeof mapAllianceEvent === 'function', 'mapAllianceEvent 未导出');
  assert(typeof isSiteAllianceExtendId === 'function', 'isSiteAllianceExtendId 未导出');
  assert(typeof createAllianceRouter === 'function', 'createAllianceRouter 未导出');

  // 2. 导入 rockcent-ai-marketing 真实模块
  const ledger = await import(pathToFileURL(path.join(ALLIANCE, 'ledger.js')).href);
  const economics = await import(pathToFileURL(path.join(ALLIANCE, 'economics.js')).href);
  const fytAdapter = await import(pathToFileURL(path.join(ALLIANCE, 'fyt-adapter.js')).href);
  assert(typeof fytAdapter.createFytThinAdapter === 'function', 'fyt-adapter.js 缺少 createFytThinAdapter');
  assert(typeof fytAdapter.signFytRequest === 'function', 'fyt-adapter.js 缺少 signFytRequest');
  assert(typeof fytAdapter.mapFytOrderRecordToAlliance === 'function', 'fyt-adapter.js 缺少 mapFytOrderRecordToAlliance');

  // ── Part 1：纯函数级契约检查 ───────────────────────────────────────────────
  console.log('\n--- Part 1: mapAllianceEvent 纯函数与双形状校验 ---');

  const validRow = {
    id: 'pf1001',
    orderid: '8088600102944501134',
    goods_id: 'sku_888',
    extend_id: 'ally:site-a:cx-2026-01:10086',
    pf_type: 1,
    commission: 567,      // 分 —— 佣金（计费基数）
    cosprice: 599900,     // 分 —— GMV（不计费，进 economicFact.gmvMinor 供校验后剥离）
    yn: 1,
    isbalance: 1,
    finishtime: 1764237600,
    updated_at: '2026-11-27 10:00:00',
    validcode: '1',
  };

  const mapped = mapAllianceEvent(validRow, 'site-a', 'org-merchant-b', 'rule-v1', '2026-11-27T10:05:00.000Z');
  assert(mapped, 'mapAllianceEvent 返回 null');

  await check('计费基数=佣金非GMV，且 gmvMinor 在 economicFact.gmvMinor', () => {
    assert(mapped.sourceEvent.amountMinor === 567, `amountMinor 应为 567，实为 ${mapped.sourceEvent.amountMinor}`);
    assert(mapped.economicFact.amountMinor === 567, `economicFact.amountMinor 应为 567，实为 ${mapped.economicFact.amountMinor}`);
    assert(mapped.economicFact.gmvMinor === 599900, `economicFact.gmvMinor 应为 599900，实为 ${mapped.economicFact.gmvMinor}`);
    assert(!Object.prototype.hasOwnProperty.call(mapped, 'gmvMinor'), '禁止在顶层保留 gmvMinor');
    assert(!Object.prototype.hasOwnProperty.call(mapped, 'extendId'), '禁止在顶层透传 extendId');
  });

  await check('归因仅通过 aliases 唯一 extend_id 传递且严格隔离自营/跨站行', () => {
    assert(
      Array.isArray(mapped.sourceEvent.aliases)
        && mapped.sourceEvent.aliases.includes('extend_id:ally:site-a:cx-2026-01:10086'),
      'aliases 缺少规范 extend_id',
    );
    assert(mapAllianceEvent({ ...validRow, extend_id: '10086' }, 'site-a', 'org-merchant-b', 'rule-v1', '2026-11-27T10:05:00.000Z') === null, '纯数字自营单必须被拒');
    assert(mapAllianceEvent({ ...validRow, extend_id: '' }, 'site-a', 'org-merchant-b', 'rule-v1', '2026-11-27T10:05:00.000Z') === null, '空 extend_id 必须被拒');
    assert(mapAllianceEvent({ ...validRow, extend_id: 'ally:site-other:cx-2026-01:10086' }, 'site-a', 'org-merchant-b', 'rule-v1', '2026-11-27T10:05:00.000Z') === null, '跨站 extend_id 必须被拒');
  });

  await check('eventId 含 pforder.id|goods_id 且 sourceRevision 为正安全整数', () => {
    assert(mapped.sourceEvent.eventId === 'pf1001|sku_888', `eventId 不符: ${mapped.sourceEvent.eventId}`);
    assert(Number.isSafeInteger(mapped.sourceEvent.sourceRevision) && mapped.sourceEvent.sourceRevision > 0, 'sourceRevision 非正安全整数');
  });

  await check('mapFytOrderRecordToAlliance + normalizeSourceEvent + normalizeEconomicFact 全链路通过', () => {
    const adapted = fytAdapter.mapFytOrderRecordToAlliance(mapped, {
      receivedAt: '2026-11-27T10:05:00.000Z',
      merchantOrgId: 'org-merchant-b',
      expectedSiteId: 'site-a',
    });
    assert(adapted.sourceEvent.kind === 'source_event', 'sourceEvent 未归一化');
    assert(adapted.economicFact.amountMinor === 567, `fact amountMinor 错: ${adapted.economicFact.amountMinor}`);
    assert(!Object.prototype.hasOwnProperty.call(adapted.economicFact, 'gmvMinor'), 'gmvMinor 应在入库 fact 前被剥离');
    assert(adapted.presentation.gmvMinor === 599900, `presentation.gmvMinor 错: ${adapted.presentation.gmvMinor}`);
    assert(adapted.presentation.commissionMinor === 567, 'presentation.commissionMinor 错');
    assert(adapted.presentation.paymentInitiated === false, 'paymentInitiated 必须为 false');

    // 直接再过一次 ledger 去重幂等
    const dedup = ledger.deduplicateSourceEvents([
      ledger.normalizeSourceEvent(mapped.sourceEvent),
      ledger.normalizeSourceEvent(mapped.sourceEvent),
    ]);
    assert(dedup.events.length === 1 && dedup.duplicates.length === 1, '去重幂等失败');

    // 直接过一次 economics.normalizeEconomicFact（剥离 gmvMinor 后）
    const { gmvMinor: _gmv, ...factInput } = mapped.economicFact;
    const directFact = economics.normalizeEconomicFact(factInput);
    assert(directFact.commissionDedupKey && directFact.transactionState === 'settled', 'normalizeEconomicFact 校验失败');
  });

  await check('gmvMinor 防呆校验生效（commission >= gmvMinor 被 fyt-adapter 拒绝）', () => {
    const anomalous = mapAllianceEvent(
      { ...validRow, commission: 600000, cosprice: 599900 },
      'site-a', 'org-merchant-b', 'rule-v1', '2026-11-27T10:05:00.000Z',
    );
    assert(anomalous && anomalous.economicFact.gmvMinor === 599900, '异常样例应带 gmvMinor');
    let threwCode = null;
    try {
      fytAdapter.mapFytOrderRecordToAlliance(anomalous, {
        receivedAt: '2026-11-27T10:05:00.000Z',
        merchantOrgId: 'org-merchant-b',
        expectedSiteId: 'site-a',
      });
    } catch (e) {
      threwCode = e?.code ?? null;
    }
    assert(threwCode === 'COMMISSION_EXCEEDS_GMV', `预期 COMMISSION_EXCEEDS_GMV，实际 ${threwCode}`);
  });

  // ── Part 2：真实 Express + allianceRouter ↔ 真实 fyt-adapter.js HTTP 联调 ──
  console.log('\n--- Part 2: 真实 Express HTTP ↔ fyt-adapter.js 四端点联调 ---');

  // 临时合成密钥（绝不使用或打印真实密钥）
  const synthKeyId = 'test-key-site-a';
  const synthSecret = crypto.randomBytes(24).toString('hex');
  const fixedNowIso = '2026-11-27T10:10:00.000Z';
  const fixedNowMs = Date.parse(fixedNowIso);

  const pforderCalls = [];
  const unionCalls = [];

  // 混合上游数据：含本站点合规行、FYT 自营纯数字单、空 extend_id 单、其他站点联营单
  const page1Rows = [
    validRow,
    {
      id: 'pf1002',
      orderid: '8088600102944501135',
      goods_id: 'sku_self',
      extend_id: '10086', // FYT 自营推广人（纯数字）—— 绝对不可泄露！
      pf_type: 1,
      commission: 999,
      cosprice: 99900,
      yn: 1,
      isbalance: 1,
      finishtime: 1764237600,
      updated_at: '2026-11-27 10:01:00',
    },
    {
      id: 'pf1003',
      orderid: '8088600102944501136',
      goods_id: 'sku_other',
      extend_id: 'ally:site-other:cx-9:20001', // 其他站点联营单 —— 绝对不可泄露！
      pf_type: 1,
      commission: 888,
      cosprice: 88800,
      yn: 1,
      isbalance: 1,
      finishtime: 1764237600,
      updated_at: '2026-11-27 10:02:00',
    },
    {
      id: 'pf1004',
      orderid: '8088600102944501137',
      goods_id: 'sku_empty',
      extend_id: '', // 空 extend_id —— 绝对不可泄露！
      pf_type: 1,
      commission: 100,
      cosprice: 10000,
      yn: 1,
      isbalance: 0,
      finishtime: 0,
      updated_at: '2026-11-27 10:03:00',
    },
  ];
  const page2Rows = [
    {
      id: 'pf2001',
      orderid: '8088600102944502001',
      goods_id: 'sku_999',
      extend_id: 'ally:site-a:cx-2026-01:10087',
      pf_type: 1,
      commission: 320,
      cosprice: 19900,
      yn: 1,
      isbalance: 0,
      finishtime: 1764237700,
      updated_at: '2026-11-27 10:04:00',
    },
  ];

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(
    '/api/integration/alliance',
    createAllianceRouter({
      loadKeys: () => ({
        [synthKeyId]: { secret: synthSecret, sites: ['site-a'] },
      }),
      nowMs: () => fixedNowMs,
      resolveSiteId: async (code) => {
        if (code === 'site-a') return '00000000-0000-4000-8000-000000000001';
        throw new Error(`unexpected site ${code}`);
      },
      resolveApikey: async () => 'synthetic-upstream-apikey',
      convertUnion: async (text, extendId) => {
        unionCalls.push({ text, extendId });
        return {
          platform: 'jd',
          url: 'https://u.jd.com/synthetic-test-link',
          tkl: '￥SYNTH123￥',
        };
      },
      callPforder: async (params) => {
        pforderCalls.push({ ...params });
        const page = Number(params.page ?? 1);
        const limit = Number(params.limit ?? 20);
        // 列表分页测试用 limit=4 模拟第1页满页（4条混合数据）、第2页1条
        if (limit === 4) {
          return { data: { data: page === 1 ? page1Rows : page === 2 ? page2Rows : [] } };
        }
        // 其余（含单条复核 limit=100）返回全量测试集（第1页）
        return { data: { data: page === 1 ? [...page1Rows, ...page2Rows] : [] } };
      },
    }),
  );
  app.use(notFoundHandler);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const adapter = fytAdapter.createFytThinAdapter({
      baseUrl,
      keyId: synthKeyId,
      secret: synthSecret,
      siteId: 'site-a',
      now: () => fixedNowIso,
    });

    // 1) GET /capabilities
    await check('HTTP GET /capabilities → 200 & capability card 校验通过', async () => {
      const caps = await adapter.fetchCapabilities();
      assert(Array.isArray(caps.connectorCapabilityCards) && caps.connectorCapabilityCards.length === 1, '缺少能力卡');
      assert(caps.connectorCapabilityCards[0].connectorId === 'fyt-pforder', 'connectorId 不符');
      assert(caps.connectorCapabilityCards[0].status === 'VERIFIED', 'status 应为 VERIFIED');
      assert(caps.connectorCapabilityCards[0].events.sale.billingUnit === 'commission_minor', 'billingUnit 不符');
    });

    // 2) POST /links/union
    await check('HTTP POST /links/union → 200 & 复合 extend_id 隔离通过', async () => {
      const res = await adapter.generateUnionLink({
        text: 'https://item.jd.com/100012043978.html',
        campaignId: 'cx-2026-01',
        partnerUserId: '10086',
      });
      assert(res.platform === 'jd', `platform 错: ${res.platform}`);
      assert(res.url === 'https://u.jd.com/synthetic-test-link', 'url 不符');
      assert(res.tracking_extend_id === 'ally:site-a:cx-2026-01:10086', `tracking_extend_id 错: ${res.tracking_extend_id}`);
      assert(unionCalls.length === 1 && unionCalls[0].extendId === 'ally:site-a:cx-2026-01:10086', '传给上游的 extendId 不符');
    });

    // 3) GET /events/orders（混合数据强过滤 + ISO 时间 + cursor 翻页 + 真实 ledger/economics 全链路）
    await check('HTTP GET /events/orders → 过滤自营/跨站单 + cursor 翻页 + gmvMinor/paymentInitiated 校验', async () => {
      const p1 = await adapter.fetchOrderEvents({
        since: '2026-11-27T00:00:00+08:00',
        until: '2026-11-27T10:10:00.000Z',
        pfType: 1,
        merchantOrgId: 'org-merchant-b',
        ruleVersion: 'site-a|cx-2026-01',
        limit: 4,
      });
      // 第 1 页上游返回 4 条混合数据（1 合规 + 1 自营纯数字 + 1 他站 + 1 空），仅保留 1 条本站点合规行
      assert(p1.events.length === 1, `第1页应仅返回1条本站点联营单，实为 ${p1.events.length}`);
      assert(p1.hasMore === true, '第1页上游满页时 hasMore 应为 true');
      assert(p1.nextCursor === '2', `nextCursor 应为 '2'，实为 ${p1.nextCursor}`);

      const ev1 = p1.events[0];
      assert(ev1.sourceEvent.eventId === 'pf1001|sku_888', `ev1 eventId 错: ${ev1.sourceEvent.eventId}`);
      assert(ev1.economicFact.amountMinor === 567, `ev1 amountMinor 错: ${ev1.economicFact.amountMinor}`);
      assert(!Object.prototype.hasOwnProperty.call(ev1.economicFact, 'gmvMinor'), 'ev1 economicFact 不应残留 gmvMinor');
      assert(ev1.presentation.gmvMinor === 599900, `ev1 presentation.gmvMinor 错: ${ev1.presentation.gmvMinor}`);
      assert(ev1.presentation.commissionMinor === 567, 'ev1 presentation.commissionMinor 错');
      assert(ev1.presentation.paymentInitiated === false, 'paymentInitiated 必须为 false');

      // 翻到 cursor='2'
      const p2 = await adapter.fetchOrderEvents({
        since: '1764172800', // 同时验证 Unix 秒字符串
        until: '1764238200',
        pfType: 1,
        merchantOrgId: 'org-merchant-b',
        ruleVersion: 'site-a|cx-2026-01',
        cursor: p1.nextCursor,
        limit: 4,
      });
      assert(p2.events.length === 1, `第2页应返回1条，实为 ${p2.events.length}`);
      assert(p2.events[0].sourceEvent.eventId === 'pf2001|sku_999', '第2页 eventId 错');
      assert(p2.events[0].economicFact.transactionState === 'paid', `第2页状态应为 paid，实为 ${p2.events[0].economicFact.transactionState}`);
      assert(p2.hasMore === false, '第2页 hasMore 应为 false');
      assert(p2.nextCursor === null, `第2页 nextCursor 应为 null，实为 ${p2.nextCursor}`);

      // 验证 page 兼容回退与 cursor 优先级
      const nowSecForPage = String(Math.floor(fixedNowMs / 1000));
      const pageFallbackQuery = {
        site: 'site-a',
        merchant_org_id: 'org-merchant-b',
        rule_version: 'site-a|cx-2026-01',
        page: '2',
        limit: '4',
      };
      const pageFallbackSigned = fytAdapter.signFytRequest({
        method: 'GET',
        path: '/api/integration/alliance/events/orders',
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: nowSecForPage,
        query: pageFallbackQuery,
      });
      const qsPageFallback = Object.entries(pageFallbackQuery)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      const rPageFallback = await fetch(`${baseUrl}/api/integration/alliance/events/orders?${qsPageFallback}`, {
        headers: pageFallbackSigned.headers,
      });
      assert(rPageFallback.status === 200, `page=2 兼容回退预期 200，实际 ${rPageFallback.status}`);
      const pageFallbackJson = await rPageFallback.json();
      assert(
        pageFallbackJson.ok === true
          && pageFallbackJson.data.events.length === 1
          && pageFallbackJson.data.events[0].sourceEvent.eventId === 'pf2001|sku_999'
          && pageFallbackJson.data.nextCursor === null,
        'page=2 兼容回退返回结果不符',
      );
    });

    // 4) GET /events/orders/:eventId — 本站点合规行 200
    await check('HTTP GET /events/orders/pf1001%7Csku_888 → 200 & 单条双形状通过', async () => {
      const beforeCount = pforderCalls.length;
      const ev = await adapter.fetchOrderEventById('pf1001|sku_888', {
        merchantOrgId: 'org-merchant-b',
        ruleVersion: 'site-a|cx-2026-01',
      });
      assert(ev.sourceEvent.eventId === 'pf1001|sku_888', `单条复核 eventId 错: ${ev.sourceEvent.eventId}`);
      assert(ev.economicFact.amountMinor === 567, '单条复核 amountMinor 错');
      assert(ev.presentation.gmvMinor === 599900, '单条复核 gmvMinor 错');
      assert(ev.presentation.paymentInitiated === false, '单条复核 paymentInitiated 必须为 false');
      const detailCall = pforderCalls[beforeCount];
      assert(detailCall && !String(detailCall.orderid ?? '').includes('|'), '绝不可将 id|goods_id 整串当 orderid 查询');
    });

    // 5) GET /events/orders/:eventId — 自营纯数字单 & 其他站点单均返回 404
    await check('HTTP GET /events/orders/:eventId → 自营单与他站单严格返回 404', async () => {
      let selfStatus = null;
      try {
        await adapter.fetchOrderEventById('pf1002|sku_self', {
          merchantOrgId: 'org-merchant-b',
          ruleVersion: 'site-a|cx-2026-01',
        });
      } catch (e) {
        selfStatus = e?.details?.status ?? null;
      }
      assert(selfStatus === 404, `自营单复核预期 404，实际 ${selfStatus}`);

      let otherStatus = null;
      try {
        await adapter.fetchOrderEventById('pf1003|sku_other', {
          merchantOrgId: 'org-merchant-b',
          ruleVersion: 'site-a|cx-2026-01',
        });
      } catch (e) {
        otherStatus = e?.details?.status ?? null;
      }
      assert(otherStatus === 404, `他站单复核预期 404，实际 ${otherStatus}`);
    });

    // 6) 负向鉴权与参数校验（401 / 403 / 400）
    const nowSec = String(Math.floor(fixedNowMs / 1000));

    await check('负向鉴权：错误签名 / 旧 x-fyt-* 头 / 过期时间戳 / 13位毫秒时间戳 → 401', async () => {
      const capUrl = `${baseUrl}/api/integration/alliance/capabilities?site=site-a`;

      // 错误签名
      const good = fytAdapter.signFytRequest({
        method: 'GET',
        path: '/api/integration/alliance/capabilities',
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: nowSec,
        query: { site: 'site-a' },
      });
      const rBadSig = await fetch(capUrl, {
        headers: {
          ...good.headers,
          'x-alliance-signature': '0'.repeat(64),
        },
      });
      assert(rBadSig.status === 401, `错误签名预期 401，实际 ${rBadSig.status}`);

      // 旧头 x-fyt-*（缺 x-alliance-*）
      const rOldHeaders = await fetch(capUrl, {
        headers: {
          'x-fyt-key': synthKeyId,
          'x-fyt-timestamp': nowSec,
          'x-fyt-signature': good.headers['x-alliance-signature'],
        },
      });
      assert(rOldHeaders.status === 401, `旧 x-fyt-* 头预期 401，实际 ${rOldHeaders.status}`);

      // 过期时间戳（超过 ±300s）
      const staleTs = String(Math.floor(fixedNowMs / 1000) - 301);
      const staleSigned = fytAdapter.signFytRequest({
        method: 'GET',
        path: '/api/integration/alliance/capabilities',
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: staleTs,
        query: { site: 'site-a' },
      });
      const rStale = await fetch(capUrl, { headers: staleSigned.headers });
      assert(rStale.status === 401, `过期时间戳预期 401，实际 ${rStale.status}`);

      // 13 位毫秒时间戳必须拒绝（仅允许 10 位 Unix 秒）
      const msTs = String(fixedNowMs);
      const msSigned = fytAdapter.signFytRequest({
        method: 'GET',
        path: '/api/integration/alliance/capabilities',
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: msTs,
        query: { site: 'site-a' },
      });
      const rMs = await fetch(capUrl, { headers: msSigned.headers });
      assert(rMs.status === 401, `13位毫秒时间戳预期 401，实际 ${rMs.status}`);
    });

    await check('负向越权与非法参数：跨站 site → 403；非法 since / cursor / eventId → 400', async () => {
      // 跨站访问 site-b → 403
      const crossSigned = fytAdapter.signFytRequest({
        method: 'GET',
        path: '/api/integration/alliance/capabilities',
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: nowSec,
        query: { site: 'site-b' },
      });
      const rCross = await fetch(`${baseUrl}/api/integration/alliance/capabilities?site=site-b`, {
        headers: crossSigned.headers,
      });
      assert(rCross.status === 403, `跨站访问预期 403，实际 ${rCross.status}`);

      // 非法 since（非数字且无时区）→ 400
      const badSinceQuery = {
        site: 'site-a',
        merchant_org_id: 'org-merchant-b',
        rule_version: 'site-a|cx-2026-01',
        since: '2026-11-27 10:00:00',
      };
      const badSinceSigned = fytAdapter.signFytRequest({
        method: 'GET',
        path: '/api/integration/alliance/events/orders',
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: nowSec,
        query: badSinceQuery,
      });
      const qsBadSince = Object.entries(badSinceQuery)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      const rBadSince = await fetch(`${baseUrl}/api/integration/alliance/events/orders?${qsBadSince}`, {
        headers: badSinceSigned.headers,
      });
      assert(rBadSince.status === 400, `非法 since 预期 400，实际 ${rBadSince.status}`);

      // 非法 cursor='0' → 400
      const badCursorQuery = {
        site: 'site-a',
        merchant_org_id: 'org-merchant-b',
        rule_version: 'site-a|cx-2026-01',
        cursor: '0',
      };
      const badCursorSigned = fytAdapter.signFytRequest({
        method: 'GET',
        path: '/api/integration/alliance/events/orders',
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: nowSec,
        query: badCursorQuery,
      });
      const qsBadCursor = Object.entries(badCursorQuery)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      const rBadCursor = await fetch(`${baseUrl}/api/integration/alliance/events/orders?${qsBadCursor}`, {
        headers: badCursorSigned.headers,
      });
      assert(rBadCursor.status === 400, `非法 cursor 预期 400，实际 ${rBadCursor.status}`);

      // 非法 eventId（缺少 |）→ 400
      const badDetailQuery = {
        site: 'site-a',
        merchant_org_id: 'org-merchant-b',
        rule_version: 'site-a|cx-2026-01',
      };
      const badDetailPath = '/api/integration/alliance/events/orders/bad-no-pipe';
      const badDetailSigned = fytAdapter.signFytRequest({
        method: 'GET',
        path: badDetailPath,
        keyId: synthKeyId,
        secret: synthSecret,
        timestamp: nowSec,
        query: badDetailQuery,
      });
      const qsBadDetail = Object.entries(badDetailQuery)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      const rBadDetail = await fetch(`${baseUrl}${badDetailPath}?${qsBadDetail}`, {
        headers: badDetailSigned.headers,
      });
      assert(rBadDetail.status === 400, `非法 eventId 预期 400，实际 ${rBadDetail.status}`);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log(`\n结果：${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('脚本异常：', e);
  process.exit(2);
});
