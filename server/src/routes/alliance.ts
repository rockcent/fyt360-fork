// FYT360 ↔ 络享 alliance 只读集成端点（契约 v4：docs/alliance-integration-contract.md）
// ⛔ 资金隔离红线（四轮独立审计 PASS + 跨仓联调对齐，勿改）：
//   1. 本文件**只读取** provider_config / order，或转发蚂蚁只读接口（open/union、pforder）。
//   2. 绝不调用 settleRebateOnVerify（me.ts:496）、结算段（ordersync.ts:716-896）、钱包/提现/返佣写入。
//   3. 归因 extend_id 用复合串 ally:<site>:<campaign>:<uid>——非纯数字，避开 toPromoter
//      （ordersync.ts:183-187 /^\d+$/）→ 不写 promoter_id → 不触发 settleDue 自动结算。
//   4. amountMinor = pforder.commission（分），绝不传 cosprice（GMV，放大数十倍）。
//   5. 订单事件列表与单条复核均强校验 extend_id 属于 ^ally:<site>:[A-Za-z0-9_-]{1,40}:\d+$，
//      严密隔离 FYT 自营纯数字单与他站订单。
import { Router, type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import { HttpError } from '../middleware/errors.js';
import { isSiteAllianceExtendId, mapAllianceEvent, type AllianceMappedEvent } from '../lib/alliance-events.js';

import { catalogKinds, createCatalogReader, type CatalogKind } from '../lib/alliance-catalog.js';

// ── S2S 鉴权：每 key 独立 secret + key→site 白名单（契约 v4） ────────────────
// ALLIANCE_KEYS='{"key1":{"secret":"...","sites":["site-a"]},"key2":{...}}'
// key 入签名串，换 header 无 secret 签不出合法签名。
export interface AllianceKeyEntry {
  secret: string;
  sites: string[];
  catalogSites?: string[];
}

export interface AllianceUnionResult {
  platform: string;
  url: string;
  tkl?: string;
}

export interface AllianceDeps {
  resolveSiteId: (siteCode: string) => Promise<string>;
  resolveApikey: (siteId: string) => Promise<string>;
  resolveCatalogSite: (siteCode: string) => Promise<string>;
  callPforder: (
    params: Record<string, string | number | undefined>,
    apikey: string,
  ) => Promise<Record<string, unknown>>;
  convertUnion: (
    text: string,
    extendId: string,
    apikey: string,
  ) => Promise<AllianceUnionResult>;
  loadKeys: () => Record<string, AllianceKeyEntry>;
  nowMs: () => number;
  readCatalog: ReturnType<typeof createCatalogReader>;
}

const MAX_CLOCK_SKEW_SEC = 300;
const DETAIL_DEFAULT_LOOKBACK_SEC = 90 * 86400;
const DETAIL_MAX_PAGES = 5;
const DETAIL_PAGE_LIMIT = 100;
const SITE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const CAMPAIGN_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const DIGITS_RE = /^\d+$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const SAFE_EVENT_ID_RE = /^[A-Za-z0-9_|,:-]{1,128}$/;
const SAFE_ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ISO_WITH_TZ_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):?(\d{2}))$/i;

export function loadAllianceKeys(): Record<string, AllianceKeyEntry> {
  const raw = process.env.ALLIANCE_KEYS ?? '';
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, AllianceKeyEntry>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 按 Unicode 码点排序，与 rockcent-ai-marketing/server/alliance/fyt-adapter.js 100% 一致 */
export function codePointCompare(a: string, b: string): number {
  const cpsA = Array.from(String(a));
  const cpsB = Array.from(String(b));
  const len = Math.min(cpsA.length, cpsB.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (cpsA[i].codePointAt(0) ?? 0) - (cpsB[i].codePointAt(0) ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return cpsA.length - cpsB.length;
}

/** 递归键按 Unicode 码点排序的规范 JSON，与 fyt-adapter.js 100% 字节一致 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(codePointCompare)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

/** GET query 规范化：过滤 undefined/null/''，按码点排序并用 encodeURIComponent 拼接 */
export function canonicalQuery(params: Record<string, unknown> = {}): string {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) || typeof v === 'object') {
      throw new HttpError(400, `查询参数 ${k} 必须是标量值`, 'BAD_PARAM');
    }
    entries.push([k, String(v)]);
  }
  entries.sort(([a], [b]) => codePointCompare(a, b));
  return entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

function headerString(req: Request, name: string): string {
  const raw = req.headers[name];
  return typeof raw === 'string' ? raw.trim() : '';
}

function queryScalar(req: Request, name: string): string {
  const raw = req.query[name];
  if (raw === undefined || raw === null) return '';
  if (Array.isArray(raw) || typeof raw === 'object') {
    throw new HttpError(400, `查询参数 ${name} 必须是标量值`, 'BAD_PARAM');
  }
  return String(raw).trim();
}

function parsePositiveSafeInt(raw: string, field: string, fallback: number): number {
  if (!raw) return fallback;
  if (!POSITIVE_INT_RE.test(raw)) {
    throw new HttpError(400, `${field} 必须是正整数`, 'BAD_PARAM');
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new HttpError(400, `${field} 必须是正安全整数`, 'BAD_PARAM');
  }
  return n;
}

/** 支持 Unix 秒（1-10 位非负整数）或带时区的 ISO-8601 字符串，非法值一律 400（绝不静默转 0） */
export function parseTimeParam(raw: string, field: string, defaultSec: number): number {
  if (!raw) return defaultSec;
  if (/^\d{1,10}$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new HttpError(400, `${field} 时间戳非法`, 'BAD_PARAM');
    }
    return n;
  }
  const m = ISO_WITH_TZ_RE.exec(raw);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = m[6] ? Number(m[6]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      throw new HttpError(400, `${field} ISO 时间非法`, 'BAD_PARAM');
    }
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
      throw new HttpError(400, `${field} 日历日期非法`, 'BAD_PARAM');
    }
    if (m[8].toUpperCase() !== 'Z') {
      const tzH = Number(m[10]);
      const tzM = Number(m[11]);
      if (tzH > 23 || tzM > 59) {
        throw new HttpError(400, `${field} 时区偏移非法`, 'BAD_PARAM');
      }
    }
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      throw new HttpError(400, `${field} ISO 时间非法`, 'BAD_PARAM');
    }
    const sec = Math.floor(ms / 1000);
    if (!Number.isSafeInteger(sec) || sec < 0) {
      throw new HttpError(400, `${field} 时间超出合法范围`, 'BAD_PARAM');
    }
    return sec;
  }
  throw new HttpError(400, `${field} 必须是 Unix 秒整数或带时区的 ISO-8601 字符串`, 'BAD_PARAM');
}

function parseOrderEventId(raw: string): { pforderId: string; goodsId: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || !SAFE_EVENT_ID_RE.test(trimmed)) {
    throw new HttpError(400, 'eventId 格式非法（应为 pforderId|goodsId）', 'BAD_PARAM');
  }
  const parts = trimmed.split('|');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new HttpError(400, 'eventId 格式非法（应为 pforderId|goodsId）', 'BAD_PARAM');
  }
  return { pforderId: parts[0], goodsId: parts[1] };
}

const defaultDeps: AllianceDeps = {
  async resolveSiteId(code: string): Promise<string> {
    const { pool } = await import('../db/client.js');
    const { rows } = await pool.query(`SELECT site_id::text AS site_id FROM site WHERE code = $1 LIMIT 1`, [code]);
    if (!rows[0]) throw new HttpError(404, '站点不存在', 'SITE_NOT_FOUND');
    return String(rows[0].site_id);
  },
  async resolveApikey(siteId: string): Promise<string> {
    const { resolveHjkConfigBySiteId } = await import('../lib/provider.js');
    const cfg = await resolveHjkConfigBySiteId(siteId);
    return cfg.apikey;
  },
  async resolveCatalogSite(code) {
    const { resolveCatalogSite } = await import('../lib/provider.js');
    return resolveCatalogSite(code);
  },
  async callPforder(params, apikey): Promise<Record<string, unknown>> {
    const { hjkCall } = await import('../lib/haojingke.js');
    const { payload } = await hjkCall('index/pforder', params, apikey, 'v2');
    return payload;
  },
  async convertUnion(text, extendId, apikey): Promise<AllianceUnionResult> {
    const { unionConvert } = await import('./link.js');
    const out = await unionConvert(text, extendId, apikey);
    return { platform: out.platform, url: out.url, ...(out.tkl ? { tkl: out.tkl } : {}) };
  },
  loadKeys: loadAllianceKeys,
  nowMs: () => Date.now(),
  readCatalog: createCatalogReader(),
};

export function createAllianceRouter(overrides?: Partial<AllianceDeps>): Router {
  const deps: AllianceDeps = { ...defaultDeps, ...overrides };
  const router = Router();

  /** 返回该请求绑定的 site；鉴权失败抛 401/403。 */
  function authenticate(req: Request): { key: string; site: string; entry: AllianceKeyEntry } {
    const keys = deps.loadKeys();
    const key = headerString(req, 'x-alliance-key');
    const ts = headerString(req, 'x-alliance-timestamp');
    const sig = headerString(req, 'x-alliance-signature');
    const entry = Object.prototype.hasOwnProperty.call(keys, key) ? keys[key] : undefined;
    if (!key || !entry?.secret) {
      throw new HttpError(401, 'S2S key 无效', 'ALLIANCE_BAD_KEY');
    }

    // 防重放（Unix 秒，严格 10 位数字，±300 秒窗口）
    if (!/^\d{10}$/.test(ts)) {
      throw new HttpError(401, '时间戳格式无效（需 10 位 Unix 秒）', 'ALLIANCE_BAD_TIMESTAMP');
    }
    const nowSec = Math.floor(deps.nowMs() / 1000);
    if (Math.abs(nowSec - Number(ts)) > MAX_CLOCK_SKEW_SEC) {
      throw new HttpError(401, '时间戳超出允许窗口', 'ALLIANCE_STALE');
    }

    // 签名串：METHOD\nFULL_PATH\nKEY\nTIMESTAMP\nSHA256(canonical query 或 canonical JSON body)
    const payload = req.method === 'GET'
      ? canonicalQuery(req.query as Record<string, unknown>)
      : canonicalJson(req.body ?? {});
    const digest = crypto.createHash('sha256').update(payload).digest('hex');
    const fullPath = `${req.baseUrl}${req.path}`;
    const base = `${req.method}\n${fullPath}\n${key}\n${ts}\n${digest}`;
    const expect = crypto.createHmac('sha256', entry.secret).update(base).digest('hex');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expect, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HttpError(401, 'S2S 签名无效', 'ALLIANCE_BAD_SIGNATURE');
    }

    const site = req.method === 'GET'
      ? queryScalar(req, 'site')
      : String((req.body as Record<string, unknown> | undefined)?.site ?? '').trim();
    if (!site || !SITE_ID_RE.test(site) || !entry.sites?.includes(site)) {
      throw new HttpError(403, '该 key 无权访问此站点', 'ALLIANCE_SITE_FORBIDDEN');
    }

    return { key, site, entry };
  }

  const catalogInflight = new Map<string, Promise<unknown>>();
  const catalogAccessBudget = new Map<string, { started: number; count: number }>();

  function requireCatalogScope(req: Request) {
    const signed = authenticate(req);
    if (!Array.isArray(signed.entry.catalogSites) || !signed.entry.catalogSites.includes(signed.site)) {
      throw new HttpError(403, '目录选品未授权', 'CATALOG_SCOPE_REQUIRED');
    }
    return signed;
  }

  function authenticateCatalog(req: Request, res: Response) {
    const { site, key } = requireCatalogScope(req);
    const at = deps.nowMs();
    for (const [id, bucket] of catalogAccessBudget) if (at - bucket.started >= 1000) catalogAccessBudget.delete(id);
    const budget = catalogAccessBudget.get(key);
    if ((budget?.count ?? 0) >= 30 || (!budget && catalogAccessBudget.size >= 256)) {
      res.set('Retry-After', '1');
      throw new HttpError(429, '请稍后刷新目录', 'CATALOG_THROTTLED');
    }
    if (budget) budget.count += 1;
    else catalogAccessBudget.set(key, { started: at, count: 1 });
    return site;
  }
  function rejectCatalog(res: Response, error: unknown) {
    const status = error instanceof HttpError ? error.status : 502;
    const code = status === 504 ? 'CATALOG_UPSTREAM_TIMEOUT' : status === 502 ? 'CATALOG_UPSTREAM_UNAVAILABLE'
      : error instanceof HttpError ? error.code : 'CATALOG_FAILED';
    res.status(status).json({ ok: false, code });
  }
  router.get('/catalog/access', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (Object.keys(req.query).length !== 1) throw new HttpError(400, '目录查询参数无效', 'CATALOG_BAD_QUERY');
      const site = authenticateCatalog(req, res);
      await deps.resolveCatalogSite(site);
      requireCatalogScope(req);
      res.json({ ok: true, data: { site, allowed: true } });
    } catch (error) { rejectCatalog(res, error); }
  });

  router.get('/catalog', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const site = authenticateCatalog(req, res);
      const kind = queryScalar(req, 'kind') as CatalogKind;
      const keyword = queryScalar(req, 'keyword');
      const rawPage = queryScalar(req, 'page');
      const page = rawPage ? Number(rawPage) : 1;
      const cursor = queryScalar(req, 'cursor') || undefined;
      const candidate = queryScalar(req, 'candidate') || undefined;
      const local = kind === 'activity' || kind === 'points';
      if (Object.keys(req.query).some((k) => !['site', 'kind', 'keyword', 'page', 'cursor', 'candidate'].includes(k)) ||
        !catalogKinds.includes(kind) || keyword.length > 80 || !Number.isInteger(page) || page < 1 || page > 10 ||
        (cursor && (kind !== 'tb' || !/^[-_.a-zA-Z0-9]{1,120}$/.test(cursor))) ||
        (kind === 'tb' && page > 1 && !cursor) ||
        (local && (page !== 1 || candidate)) ||
        (candidate && (!/^fyt-observe-[a-f0-9]{64}$/.test(candidate) || keyword || page !== 1 || cursor))) {
        throw new HttpError(400, '目录查询参数无效', 'CATALOG_BAD_QUERY');
      }
      const apikey = await deps.resolveCatalogSite(site);
      const key = JSON.stringify([site, apikey, kind, keyword, page, cursor, candidate]);
      let task = catalogInflight.get(key);
      if (!task) {
        if (catalogInflight.size >= 12) {
          res.set('Retry-After', '1');
          throw new HttpError(429, '请稍后刷新目录', 'CATALOG_THROTTLED');
        }
        task = (async () => {
          const data = await deps.readCatalog(site, apikey, { kind, keyword, page, cursor, candidate });
          return { ...data, site, observedAt: 'observedAt' in data ? data.observedAt : new Date(deps.nowMs()).toISOString() };
        })();
        catalogInflight.set(key, task);
        void task.finally(() => catalogInflight.delete(key)).catch(() => {});
      }
      const data = await task;
      if (await deps.resolveCatalogSite(site) !== apikey) throw new HttpError(403, '目录站点授权已更新', 'CATALOG_SITE_DISABLED');
      requireCatalogScope(req);
      res.json({ ok: true, data });
    } catch (error) {
      rejectCatalog(res, error);
    }
  });

  // ── 能力卡（声明 FYT 侧能力；不自动开启 alliance 的 enabled） ───────────────
  router.get('/capabilities', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      authenticate(req);
      res.json({
        ok: true,
        data: {
          connectorCapabilityCards: [{
            connectorId: 'fyt-pforder',
            status: 'VERIFIED',
            aliases: ['pforder', 'fyt-order', 'fyt-mayixingqiu'],
            events: {
              sale: {
                support: 'SUPPORTED', canonicalId: 'cps_commission_minor',
                aliases: ['cps_order', 'pforder_sale'],
                statusMapping: { valid: 'paid', paid: 'paid', settled: 'settled' },
                refundMapping: { invalid: 'reversed', yn0: 'reversed' },
                billingUnit: 'commission_minor',
              },
              redemption: {
                support: 'UNSUPPORTED', canonicalId: null, aliases: [],
                statusMapping: null, refundMapping: null, billingUnit: null,
              },
              cancellation: {
                support: 'SUPPORTED', canonicalId: 'cps_reversal', aliases: ['cps_refund'],
                statusMapping: null, refundMapping: null, billingUnit: 'commission_minor',
              },
            },
            sync: { timing: 'near-real-time', rateLimit: '120ms/apikey', revocation: 'isbalance 反转' },
            verificationEvidence: 'pforder 真实脱敏样例 + 只读零写入负向测试',
            redactedFieldSamples: {
              status: 'VERIFIED',
              fields: ['pf_type', 'commission', 'extend_id(复合)', 'yn', 'isbalance'],
            },
          }],
          connectors: [{
            id: 'fyt-pforder', name: '联盟商品与权益', status: 'VERIFIED',
            reason: '只读事件已核验；佣金计费需 alliance 规则与资格证据',
          }],
        },
      });
    } catch (e) { next(e); }
  });

  // ── 统一链接（只生成链接，不落库） ─────────────────────────────────────────
  router.post('/links/union', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { site } = authenticate(req);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const text = String(body.text ?? '').trim();
      const campaignId = String(body.campaign_id ?? '').trim();
      const partnerUid = String(body.partner_user_id ?? '').trim();
      if (!text || text.length > 2048) throw new HttpError(400, '缺少 text 或长度超限', 'BAD_PARAM');
      if (!CAMPAIGN_ID_RE.test(campaignId)) throw new HttpError(400, 'campaign_id 非法', 'BAD_PARAM');
      if (!DIGITS_RE.test(partnerUid) || partnerUid.length > 20) {
        throw new HttpError(400, 'partner_user_id 必须是纯数字', 'BAD_PARAM');
      }

      // 复合 extend_id：避开 FYT toPromoter 自动结算域（红线3）
      const extendId = `ally:${site}:${campaignId}:${partnerUid}`;
      const siteId = await deps.resolveSiteId(site);
      const apikey = await deps.resolveApikey(siteId);
      const out = await deps.convertUnion(text, extendId, apikey);
      res.json({
        ok: true,
        data: {
          platform: out.platform,
          url: out.url,
          ...(out.tkl ? { tkl: out.tkl } : {}),
          tracking_extend_id: extendId,
          expires_at: null,
        },
      });
    } catch (e) { next(e); }
  });

  // ── 订单事件列表（只读 + 严格按站点联营前缀过滤 + cursor/page 分页） ────────
  router.get('/events/orders', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { site } = authenticate(req);
      const merchantOrgId = queryScalar(req, 'merchant_org_id');
      const ruleVersion = queryScalar(req, 'rule_version');
      if (!merchantOrgId) throw new HttpError(400, '缺少 merchant_org_id', 'BAD_PARAM');
      if (!ruleVersion) throw new HttpError(400, '缺少 rule_version', 'BAD_PARAM');

      // cursor 优先，page 兼容回退，均须为正安全整数
      const cursorRaw = queryScalar(req, 'cursor');
      const pageRaw = queryScalar(req, 'page');
      const page = cursorRaw
        ? parsePositiveSafeInt(cursorRaw, 'cursor', 1)
        : parsePositiveSafeInt(pageRaw, 'page', 1);

      const limitRaw = queryScalar(req, 'limit');
      const limit = Math.min(100, parsePositiveSafeInt(limitRaw, 'limit', 20));

      const nowSec = Math.floor(deps.nowMs() / 1000);
      const since = parseTimeParam(queryScalar(req, 'since'), 'since', 0);
      const until = parseTimeParam(queryScalar(req, 'until'), 'until', nowSec);
      if (since > until) throw new HttpError(400, 'since 不能大于 until', 'BAD_PARAM');

      const pfType = queryScalar(req, 'pf_type');
      if (pfType && !DIGITS_RE.test(pfType)) {
        throw new HttpError(400, 'pf_type 必须是数字', 'BAD_PARAM');
      }

      const siteId = await deps.resolveSiteId(site);
      const apikey = await deps.resolveApikey(siteId);
      const params: Record<string, string | number> = {
        page: String(page),
        limit: String(limit),
        starttime: since,
        endtime: until,
        querytype: '2', // 按更新时间筛（契约红线6 的 revision 口径）
      };
      if (pfType) params.pf_type = pfType;

      const payload = await deps.callPforder(params, apikey);
      const data = (payload.data ?? {}) as Record<string, unknown>;
      const list = (Array.isArray(data.data) ? data.data : []) as Record<string, unknown>[];
      const syncedAt = new Date(deps.nowMs()).toISOString();
      const events: AllianceMappedEvent[] = [];
      for (const r of list) {
        // 核心安全红线：严格隔离 FYT 自营推广单与他站订单
        if (!isSiteAllianceExtendId(r.extend_id, site)) continue;
        const mapped = mapAllianceEvent(r, site, merchantOrgId, ruleVersion, syncedAt);
        if (mapped) events.push(mapped);
      }
      const hasMore = list.length >= limit;
      res.json({
        ok: true,
        data: {
          events,
          nextCursor: hasMore ? String(page + 1) : null,
          hasMore,
        },
      });
    } catch (e) { next(e); }
  });

  // ── 单条订单事件复核（按 pforderId|goodsId 精确定位 + 站点归因强校验） ──────
  router.get('/events/orders/:eventId', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { site } = authenticate(req);
      const merchantOrgId = queryScalar(req, 'merchant_org_id');
      const ruleVersion = queryScalar(req, 'rule_version');
      if (!merchantOrgId) throw new HttpError(400, '缺少 merchant_org_id', 'BAD_PARAM');
      if (!ruleVersion) throw new HttpError(400, '缺少 rule_version', 'BAD_PARAM');

      const { pforderId, goodsId } = parseOrderEventId(String(req.params.eventId ?? ''));

      const orderidHint = queryScalar(req, 'orderid');
      if (orderidHint && !SAFE_ORDER_ID_RE.test(orderidHint)) {
        throw new HttpError(400, 'orderid 参数非法', 'BAD_PARAM');
      }
      const pfType = queryScalar(req, 'pf_type');
      if (pfType && !DIGITS_RE.test(pfType)) {
        throw new HttpError(400, 'pf_type 必须是数字', 'BAD_PARAM');
      }

      const nowSec = Math.floor(deps.nowMs() / 1000);
      const sinceRaw = queryScalar(req, 'since');
      const untilRaw = queryScalar(req, 'until');
      const until = parseTimeParam(untilRaw, 'until', nowSec);
      const since = parseTimeParam(
        sinceRaw,
        'since',
        Math.max(0, until - DETAIL_DEFAULT_LOOKBACK_SEC),
      );
      if (since > until) throw new HttpError(400, 'since 不能大于 until', 'BAD_PARAM');

      const siteId = await deps.resolveSiteId(site);
      const apikey = await deps.resolveApikey(siteId);
      const syncedAt = new Date(deps.nowMs()).toISOString();

      let matched: AllianceMappedEvent | null = null;
      for (let page = 1; page <= DETAIL_MAX_PAGES; page += 1) {
        const params: Record<string, string | number> = {
          page: String(page),
          limit: String(DETAIL_PAGE_LIMIT),
          querytype: '2',
        };
        if (orderidHint) {
          params.orderid = orderidHint;
          if (sinceRaw) params.starttime = since;
          if (untilRaw) params.endtime = until;
        } else {
          params.starttime = since;
          params.endtime = until;
        }
        if (pfType) params.pf_type = pfType;

        const payload = await deps.callPforder(params, apikey);
        const data = (payload.data ?? {}) as Record<string, unknown>;
        const list = (Array.isArray(data.data) ? data.data : []) as Record<string, unknown>[];

        const hit = list.find((r) => {
          const rowId = String(r.id ?? '').trim();
          const rawGoodsId = r.goods_id == null ? '' : String(r.goods_id).trim();
          const rowGoodsId = rawGoodsId || rowId;
          return rowId === pforderId && rowGoodsId === goodsId;
        });

        if (hit) {
          // 必须再次校验命中行属于当前 site 的联营归因，防自营单泄露与跨站探测
          if (!isSiteAllianceExtendId(hit.extend_id, site)) {
            throw new HttpError(404, '未找到该订单事件', 'EVENT_NOT_FOUND');
          }
          matched = mapAllianceEvent(hit, site, merchantOrgId, ruleVersion, syncedAt);
          break;
        }
        if (list.length < DETAIL_PAGE_LIMIT) break;
      }

      if (!matched) throw new HttpError(404, '未找到该订单事件', 'EVENT_NOT_FOUND');
      res.json({ ok: true, data: matched });
    } catch (e) { next(e); }
  });

  return router;
}

export const allianceRouter = createAllianceRouter();
