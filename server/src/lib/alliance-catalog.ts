import { createHash } from 'node:crypto';
import { HttpError } from '../middleware/errors.js';
import { fetchFasttype, normalizeGoods, rateLimitSlot } from './haojingke.js';
import { readGoodsDetail, readGoodsList } from './goods-read.js';

export const catalogKinds = ['activity', 'points', 'jd', 'tb', 'pdd', 'vip'] as const;
export type CatalogKind = typeof catalogKinds[number];
const unavailable = () => new HttpError(502, '候选来源暂不可用', 'CATALOG_UPSTREAM_UNAVAILABLE');
const token = (x: unknown) => typeof x === 'string' || typeof x === 'number' ? String(x) : '';
const text = (x: unknown) => token(x).replace(/(?:https?:\/\/|www\.|weixin:\/\/|#小程序:\/\/)[^\s，。；]+/gi, '') .replace(/(?:^|\s)(?:u\.jd\.com|3\.cn|m\.tb\.cn|p\.pinduoduo\.com|t\.vip\.com)\/[^\s，。；]+/gi, ' ').replace(/[<>\p{Cc}]/gu, '').trim().slice(0, 180);
const amount = (x: unknown) => {
  const value = token(x).trim();
  return /^\d{1,12}(?:\.\d{1,6})?$/.test(value) ? Number(value) : null;
};
export function catalogDate(x: unknown, dateOnlyEnd = false) {
  const raw = token(x).trim();
  let value: number;
  const calendar = /^20\d\d-\d\d-\d\d/.exec(raw)?.[0];
  if (calendar) {
    const day = new Date(calendar + 'T00:00:00Z');
    if (!Number.isFinite(day.getTime()) || !day.toISOString().startsWith(calendar)) return null;
  }
  if (/^20\d\d-\d\d-\d\d$/.test(raw)) {
    value = Date.parse(raw + (dateOnlyEnd ? 'T23:59:59+08:00' : 'T00:00:00+08:00'));
  } else if (/^\d{10}(\d{3})?$/.test(raw)) value = Number(raw) * (raw.length === 10 ? 1000 : 1);
  else if (/^20\d\d-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)?$/.test(raw)) value = Date.parse(raw.replace(' ', 'T') + (/(Z|[+-]\d\d:\d\d)$/.test(raw) ? '' : '+08:00'));
  else return null;
  return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
}
const ref = (site: string, kind: CatalogKind, id: string) => 'fyt-observe-' + createHash('sha256').update(JSON.stringify([site, kind, id])).digest('hex');

export async function readActivities(loadPage: (page: number, signal: AbortSignal) => Promise<unknown>) {
  const all = new Map<string, Record<string, unknown>>();
  let scanned = 0;
  let total: number | null = null;
  const signal = AbortSignal.timeout(8000);
  for (let page = 1; page <= 12; page += 1) {
    const payload = await loadPage(page, signal).catch((error) => {
      if (signal.aborted) throw new HttpError(504, '活动目录等待超时', 'CATALOG_UPSTREAM_TIMEOUT');
      throw error;
    }) as { status_code?: number; data?: { total?: unknown; list?: unknown } };
    const list = payload?.data?.list;
    const reported = Number(payload?.data?.total);
    if (Number(payload?.status_code) !== 200 || !Array.isArray(list) || list.length > 50 ||
      payload?.data?.total == null || !Number.isSafeInteger(reported) || reported < 0 ||
      (total !== null && total !== reported)) throw unavailable();
    total = reported;
    if (!list.length && scanned < total) throw unavailable();
    const before = all.size;
    for (const row of list) {
      const id = token(row?.actid);
      if (!id || !text(row?.act_name)) throw unavailable();
      all.set(id, row);
    }
    if (list.length && all.size === before) throw unavailable();
    scanned += list.length;
    if (scanned === total) return [...all.values()];
    if (scanned > total) throw unavailable();
  }
  throw unavailable();
}
async function fetchActivityPage(page: number, apikey: string, signal: AbortSignal) {
  await rateLimitSlot(apikey, signal);
  const res = await fetch('https://api-gw.haojingke.com/index.php/v2/api/index/actlist', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apikey, page: String(page), limit: '50' }),
    signal, redirect: 'error',
  });
  if (!res.ok) throw unavailable();
  return res.json();
}

function standalone(site: string, kind: 'activity' | 'points', row: Record<string, unknown>) {
  const id = token(kind === 'activity' ? row.actid : row.id);
  const [rawImage, rawSpec] = token(row.img).split('|');
  const title = kind === 'activity' ? text(row.act_name) : text(row.cname ?? row.couponName);
  if (!id || !title) throw unavailable();
  const spec = kind === 'points' && rawImage ? text(rawSpec?.replace(/!img$/, '')) : '';
  return {
    ref: ref(site, kind, id), kind, title, terms: spec || null,
    category: text(kind === 'points' ? row.type : row.cat_name) || null,
    startsAt: catalogDate(row.starttime), endsAt: catalogDate(row.endtime, true),
    minPoints: amount(row.min_points), maxPoints: amount(row.max_points),
    price: null, offerPrice: null, coupon: null, detailAvailable: false,
  };
}

function goods(site: string, kind: CatalogKind, row: Record<string, unknown>) {
  const item = normalizeGoods(kind, row);
  const vipCoupon = kind === 'vip' && row.couponInfo && typeof row.couponInfo === 'object' && !Array.isArray(row.couponInfo)
    ? row.couponInfo as Record<string, unknown> : undefined;
  const upstreamId = kind === 'vip' ? row.goodsId : row.goods_id;
  if (typeof upstreamId === 'number' && !Number.isSafeInteger(upstreamId)) return null;
  if (!item.id.trim() || !text(item.title)) return null;
  return {
    ref: ref(site, kind, item.id), kind, title: text(item.title), terms: null, category: null,
    startsAt: catalogDate(row.coupon_start_time ?? row.couponStartTime ?? vipCoupon?.useStartTime),
    endsAt: catalogDate(row.coupon_end_time ?? row.couponEndTime ?? vipCoupon?.useEndTime, true),
    minPoints: null, maxPoints: null,
    price: amount(kind === 'vip' ? row.marketPrice : row.price),
    offerPrice: amount(kind === 'vip' ? row.vipPrice : row.price_after),
    coupon: kind === 'vip' ? null : amount(row.discount),
    // JD goodsdetail has no proven same-item mapping for the observed opaque list identifiers.
    detailAvailable: kind === 'vip' || (kind === 'pdd' && !!token(row.goods_sign ?? row.goodsSign)),
  };
}

type Query = { kind: CatalogKind; keyword: string; page: number; cursor?: string; candidate?: string };
export function createCatalogReader(deps = { readGoodsList, readGoodsDetail, fetchActivityPage, fetchFasttype }) {
  const references = new Map<string, { id: string; sign: string; until: number }>();
  return async function read(site: string, apikey: string, q: Query) {
    const { kind, keyword, page, cursor, candidate } = q;
    if (kind === 'activity' || kind === 'points') {
      const result = kind === 'activity' ? null : await deps.fetchFasttype(apikey, '1', false, true);
      if (result && !result.ok) {
        if (result.timeout) throw new HttpError(504, '权益目录等待超时', 'CATALOG_UPSTREAM_TIMEOUT');
        throw unavailable();
      }
      const raw = result?.data ?? await readActivities((n, signal) => deps.fetchActivityPage(n, apikey, signal));
      const items = [...new Map(raw.map((row) => { const item = standalone(site, kind, row); return [item.ref, item]; })).values()];
      return { items: keyword ? items.filter((i) => i.title.toLowerCase().includes(keyword.toLowerCase())) : items, hasMore: false, cursor: null, ...(result?.observedAt ? { observedAt: result.observedAt } : {}) };
    }

    if (candidate) {
      if (kind === 'tb') throw new HttpError(409, '淘宝仅支持列表条件', 'CATALOG_DETAIL_UNVERIFIED');
      if (kind === 'jd') throw new HttpError(409, '京东详情暂无法核实同品', 'CATALOG_DETAIL_UNVERIFIED');
      const entry = references.get(JSON.stringify([site, kind, candidate]));
      if (!entry || entry.until <= Date.now()) throw new HttpError(404, '请从当前列表重新打开详情', 'CATALOG_REFERENCE_EXPIRED');
      const raw = await deps.readGoodsDetail(kind, { goods_id: entry.id, goods_sign: entry.sign || undefined }, apikey, true);
      const item = goods(site, kind, raw);
      if (!item) throw unavailable();
      if (item.ref !== candidate) throw new HttpError(409, '详情与候选标识不一致', 'CATALOG_DETAIL_MISMATCH');
      return { items: [item], hasMore: false, cursor: null };
    }
    const cursorParts = /^([mt])\.([A-Za-z0-9_-]{1,116})$/.exec(cursor ?? '');
    const cursorValue = cursorParts && Buffer.from(cursorParts[2], 'base64url').toString('utf8');
    if (cursor && (!cursorParts || !cursorValue || Buffer.from(cursorValue).toString('base64url') !== cursorParts[2] || /[\p{Cc}]/u.test(cursorValue))) {
      throw new HttpError(400, '无效目录游标', 'CATALOG_BAD_QUERY');
    }
    const paging = cursorParts && cursorValue ? { [cursorParts[1] === 't' ? 'tb_p' : 'min_id']: cursorValue } : {};
    const result = await deps.readGoodsList(kind, { keyword, page, size: 20, ...paging }, apikey, true);
    const items = new Map<string, NonNullable<ReturnType<typeof goods>>>();
    for (const raw of result.items) {
      const item = goods(site, kind, raw);
      if (!item) throw unavailable();
      items.set(item.ref, item);
      if (item.detailAvailable) {
        const key = JSON.stringify([site, kind, item.ref]);
        references.delete(key);
        if (references.size >= 3000) {
          const oldest = references.keys().next().value;
          if (oldest) references.delete(oldest);
        }
        references.set(key, {
          id: normalizeGoods(kind, raw).id, sign: token(raw.goods_sign ?? raw.goodsSign), until: Date.now() + 900_000,
        });
      }
    }
    const encoded = kind === 'tb' && result.cursor && 'cursorParam' in result
      ? `${result.cursorParam === 'tb_p' ? 't' : 'm'}.${Buffer.from(result.cursor).toString('base64url')}` : null;
    const next = encoded && encoded.length <= 118 && encoded !== cursor ? encoded : null;
    return { items: [...items.values()], hasMore: result.hasMore && (kind !== 'tb' || !!next), cursor: next };

  };
}
