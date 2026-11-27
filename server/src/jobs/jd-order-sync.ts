// 京东联盟官方直连订单同步（jd_union provider）
//
// ⚠️ 与聚合链路（ordersync.ts 的 pforder pf_type=1）**同桶去重**：
//    - order_sn 格式完全一致：`jd:<平台单号>:<行键>`
//    - 平台单号 = jd 官方 orderId；行键 = 订单行唯一 id（orderId+sku 维度）
//    - 两者都是同一笔钱的两个视角，upsert 到同一行 → 天然幂等
//    - ⚠️ 上线前必须用真实单交叉核对：好京客 pf_type=1 的 orderid 与 jd 官方 orderId 是否同号
//      若上游用主单号/官方用子单号，同一笔会裂成两条 → 必须先做单号映射再切换
//
// 接口：jd.union.open.order.row.query（官方推荐，order.query 已标即将下线）
//   orderReq: { pageIndex, pageSize, type:3(按更新时间), startTime, endTime }
//   ⚠️ startTime/endTime 间隔 ≤1 小时 → 按小时窗口分段拉取
//   响应：queryResult.data[].orderRowResp[]；hasMore 控制翻页
//
// 结算口径（与 ordersync.ts 一致）：
//   - commission = actualFee（推客实际佣金，非 estimateFee）
//   - payPrice  = actualCosPrice（实际计佣金额）
//   - validCode 16=已付款 17=已完成 → paid/settled；其余无效码 → closed
//   - refunded  = skuReturnNum > 0
//   - 游标      = modifyTime（上游最近状态更新时间，唯一正确同步游标）
import { pool } from '../db/client.js';
import { josCall, type JosCredentials } from '../lib/jos.js';
// ⚠️ 必须复用聚合链路同一个 shortHash，否则 >20 字符的 rowKey 两边算法不同 → 裂单
import { shortHash } from './ordersync.js';

const METHOD = 'jd.union.open.order.row.query';
const PAGE_SIZE = 100;
const MAX_PAGES = 40;
const WINDOW_MS = 55 * 60 * 1000; // 官方限制 ≤1h，留 5min 边界余量

type Row = Record<string, unknown>;

export interface JdSyncResult {
  fetched: number;
  upserted: number;
  windows: number;
  /** 疑似无效订单行（validCode 非 16/17），仅计数不入库 */
  invalid: number;
}

/** 北京时间字符串 → Date（JOS 返回的是 GMT+8 无时区标记串，必须显式解析） */
function cnDate(v: unknown): Date | undefined {
  if (!v) return undefined;
  const s = String(v);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return undefined;
  const d = new Date(s.replace(' ', 'T') + '+08:00');
  return Number.isNaN(d.getTime()) ? undefined : d;
}
/** Date → 北京时间 yyyy-MM-dd HH:mm:ss */
function fmtCn(d: Date): string {
  const f = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  return f.format(d).replace('T', ' ');
}
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

interface NormJdOrder {
  orderSn: string;
  providerOrderSn: string;
  payPrice: number;
  commission: number;
  st: 'created' | 'paid' | 'settled' | 'closed';
  refunded: boolean;
  /** 本站 user_id 归因线索（从 subUnionId 解析；无归因 undefined） */
  promoter?: number;
  orderTime?: Date;
  settledTime?: Date;
  platformUpdatedAt?: Date;
  snapshot: Record<string, unknown>;
}

/** 状态映射：16=已付款 17=已完成；其余有效码按无效处理（不结算） */
function statusOf(validCode: number): 'created' | 'paid' | 'settled' | 'closed' {
  if (validCode === 17) return 'settled';
  if (validCode === 16 || validCode === 15 || validCode === 24) return 'paid';
  return 'closed';
}

/** 单小时窗口拉一页页订单行 */
async function fetchWindow(
  cred: JosCredentials,
  start: Date,
  end: Date
): Promise<{ rows: Row[]; fetched: number; invalid: number }> {
  const rows: Row[] = [];
  let invalid = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const json = await josCall(METHOD, {
      orderReq: {
        pageIndex: page,
        pageSize: PAGE_SIZE,
        type: 3, // 按更新时间
        startTime: fmtCn(start),
        endTime: fmtCn(end),
      },
    }, cred);

    // 响应包裹：{ jd_union_open_order_row_query_responce: { queryResult: {...} } }
    const wrap = (json.jd_union_open_order_row_query_responce ?? json) as Record<string, unknown>;
    const qr = (wrap.queryResult ?? {}) as Record<string, unknown>;
    const code = num(qr.code);
    if (code && code !== 200) {
      throw new Error(`JOS 订单接口业务错误 code=${code} message=${String(qr.message ?? '')}`);
    }
    const data = (qr.data ?? {}) as Record<string, unknown>;
    const list = (data.orderRowResp ?? []) as Row[];
    const arr = Array.isArray(list) ? list : list ? [list] : [];
    for (const item of arr) {
      const row = (item.orderRowResp ?? item) as Row;
      const vc = num(row.validCode);
      // ⚠️ 不能丢弃非 16/17 状态：退款/关闭单必须入库，否则库里停留 settled
      //    已结算状态，skuReturnNum>0 的冲销永远触发不了（资金流失）。
      //    只统计无效状态数量供观测，全部照常入库由 statusOf 映射。
      if (vc !== 16 && vc !== 17) invalid++;
      rows.push(row);
    }
    if (String(data.hasMore ?? '').toLowerCase() !== 'true') break;
    if (page === MAX_PAGES) {
      // 静默截断 = 尾部订单永远拉不到（ordersync.ts MAX_PAGES 注释的同类事故）
      throw new Error(
        `京东订单窗口翻页达上限 ${MAX_PAGES}（hasMore=true）：${fmtCn(start)}~${fmtCn(end)} 存在漏单风险，请缩小窗口或增大 MAX_PAGES`
      );
    }
  }
  return { rows, fetched: rows.length, invalid };
}

/** 订单行 → 归一化（order_sn 与聚合链路完全同构） */
function normalize(row: Row): NormJdOrder {
  const orderId = String(row.orderId ?? '').trim();
  // ⚠️ 行键必须与聚合链路同口径：聚合 pforder 的 jd 行用 goods_id（≤20 原样保留）。
  //    官方 skuId 即商品 ID，取它才可能与聚合单命中同一个 order_sn；
  //    若误用官方 orderRow.id（订单+sku 长标识），同一笔会裂成两条 → 重复结算。
  const skuId = String(row.skuId ?? '').trim() || String(row.id ?? '').trim();
  if (!orderId || !skuId) throw new Error(`京东订单行缺 orderId/skuId：${JSON.stringify(row).slice(0, 200)}`);

  // 与 ordersync.ts:619-630 完全同构的 64 字符守卫
  let rowKey = skuId.length > 20 ? shortHash(skuId) : skuId;
  let orderSn = `jd:${orderId}:${rowKey}`;
  if (orderSn.length > 64) {
    rowKey = shortHash(`jd|${orderId}|${skuId}`);
    orderSn = `jd:${shortHash(orderId)}:${rowKey}`;
  }
  const commission = Math.max(0, num(row.actualFee));
  const payPrice = Math.max(0, num(row.actualCosPrice));
  const st = statusOf(num(row.validCode));
  // ⚠️ 归因字段必须用 positionId：转链时 injectPromoter 把 user_id 注入 positionid，
  //    官方订单回传的 positionId 才是同一个值。
  //    ❌ subUnionId 是子联盟 ID（子渠道标识），与本系统 user_id 无关；
  //       拿它当 user_id 会命中同号用户 → 佣金错付（复审 P0）。
  //    与 ordersync.ts toPromoter 同口径：仅纯数字 >1 才当本站 user_id 线索。
  const pos = String(row.positionId ?? '').trim();
  const promoter = /^\d+$/.test(pos) && Number(pos) > 1 ? Number(pos) : undefined;
  const snapshot: Record<string, unknown> = {
    source: 'jd_union_direct',     // 区分来源，便于对账（不进 order_sn）
    providerOrderSn: orderId,
    rowKey,
    officialLineId: String(row.id ?? ''), // 官方订单行唯一 ID，留档但不进 order_sn
    pid: String(row.pid ?? ''),
    subUnionId: String(row.subUnionId ?? ''),
    positionId: num(row.positionId),
    skuId: String(row.skuId ?? ''),
    skuName: String(row.skuName ?? ''),
    skuNum: num(row.skuNum),
    skuReturnNum: num(row.skuReturnNum),
    validCode: num(row.validCode),
    unionId: String(row.unionId ?? ''),
  };

  return {
    orderSn,
    providerOrderSn: orderId,
    payPrice,
    commission,
    st,
    refunded: num(row.skuReturnNum) > 0,
    promoter,
    orderTime: cnDate(row.orderTime),
    settledTime: st === 'settled' ? cnDate(row.finishTime) : undefined,
    platformUpdatedAt: cnDate(row.modifyTime),
    snapshot,
  };
}

/** 批量 upsert：SQL 与 ordersync.ts 完全同构（保证幂等行为一致） */
const BATCH = 50;
async function upsert(siteId: string, orders: NormJdOrder[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < orders.length; i += BATCH) {
    const slice = orders.slice(i, i + BATCH);
    const params: unknown[] = [];
    const tuples = slice.map((r) => {
      const b = params.length;
      params.push(
        r.orderSn, siteId, 'jd', r.providerOrderSn, 'mini',
        r.payPrice, r.commission, r.promoter ?? 0, r.promoter ?? null,
        JSON.stringify(r.snapshot), r.st, r.refunded ? 'refunded' : 'none',
        r.orderTime ?? null, r.settledTime ?? null, r.platformUpdatedAt ?? null,
        'ecommerce', '京东'
      );
      return `(${Array.from({ length: 17 }, (_, k) => `$${b + k + 1}`).join(',')})`;
    }).join(',');
    await pool.query(
      `INSERT INTO "order" (order_sn, site_id, provider, provider_order_sn, platform, pay_price, commission,
                            buyer_id, promoter_id, goods_snapshot, platform_status, refund_status, paid_at, settled_at,
                            platform_updated_at, biz_category, biz_channel)
       VALUES ${tuples}
       ON CONFLICT (order_sn) DO UPDATE SET
         pay_price = EXCLUDED.pay_price,
         commission = EXCLUDED.commission,
         platform_status = EXCLUDED.platform_status,
         refund_status = CASE WHEN EXCLUDED.refund_status <> 'none' THEN EXCLUDED.refund_status ELSE "order".refund_status END,
         paid_at = COALESCE("order".paid_at, EXCLUDED.paid_at),
         settled_at = COALESCE("order".settled_at, EXCLUDED.settled_at),
         platform_updated_at = GREATEST(
           COALESCE("order".platform_updated_at, EXCLUDED.platform_updated_at),
           COALESCE(EXCLUDED.platform_updated_at, "order".platform_updated_at)
         ),
         goods_snapshot = EXCLUDED.goods_snapshot,
         biz_category = EXCLUDED.biz_category,
         biz_channel = EXCLUDED.biz_channel,
         updated_at = now()`,
      params
    );
    n += slice.length;
  }
  return n;
}

/**
 * 按更新时间窗口同步京东官方订单。
 * @param siteId 站点 UUID（归属口径：凭据跟 site_id 走，收益归本站）
 * @param cred JOS 凭据（appKey/appSecret，从 provider_config(jd_union) 读取）
 * @param start 窗口起点
 * @param end 窗口终点
 */
export async function syncJdOrders(
  siteId: string,
  cred: JosCredentials,
  start: Date,
  end: Date
): Promise<JdSyncResult> {
  const result: JdSyncResult = { fetched: 0, upserted: 0, windows: 0, invalid: 0 };
  const orders: NormJdOrder[] = [];
  const seen = new Set<string>();

  for (let w = start.getTime(); w < end.getTime(); w += WINDOW_MS) {
    const ws = new Date(w);
    const we = new Date(Math.min(w + WINDOW_MS, end.getTime()));
    const { rows, fetched, invalid } = await fetchWindow(cred, ws, we);
    result.fetched += fetched;
    result.invalid += invalid;
    result.windows++;
    for (const row of rows) {
      const norm = normalize(row);
      if (seen.has(norm.orderSn)) continue; // 窗口重叠去重
      seen.add(norm.orderSn);
      orders.push(norm);
    }
  }

  result.upserted = await upsert(siteId, orders);
  return result;
}

/**
 * 定时任务入口：按站点水位续拉京东官方订单。
 * 起点 = max(platform_updated_at) − 6h 重叠；无水位 = 站点创建时间。
 * 与 ordersync.ts 的水位口径一致，保证不漏单（状态更新可能滞后下单 12~31 天）。
 */
export async function runJdUnionSync(siteCode = 'site-a'): Promise<JdSyncResult & { site: string; window: { start: string; end: string }; truncated?: boolean }> {
  const { rows } = await pool.query(
    `SELECT s.site_id::text AS sid, s.created_at::text AS created
       FROM site s WHERE s.code = $1 LIMIT 1`,
    [siteCode],
  );
  if (!rows[0]) throw new Error(`站点不存在：${siteCode}`);
  const siteId = String(rows[0].sid);
  const { rows: wr } = await pool.query(
    `SELECT max(platform_updated_at) AS mx FROM "order" WHERE site_id = $1::uuid AND provider = 'jd'`,
    [siteId],
  );
  const created = new Date(String(rows[0].created));
  const wm = wr[0]?.mx ? new Date(String(wr[0].mx)) : null;
  const now = new Date();
  const start = wm && !Number.isNaN(wm.getTime())
    ? new Date(Math.max(Math.min(wm.getTime() - 6 * 3_600_000, now.getTime()), created.getTime()))
    : created;
  if (start.getTime() >= now.getTime()) {
    return { site: siteCode, window: { start: start.toISOString(), end: now.toISOString() }, fetched: 0, upserted: 0, windows: 0, invalid: 0 };
  }
  const { rows: cr } = await pool.query(
    `SELECT apikey, api_secret FROM provider_config
      WHERE site_id = $1::uuid AND provider = 'jd_union'
        AND status = 'active' AND test_status = 'passed' LIMIT 1`,
    [siteId],
  );
  if (!cr[0]?.apikey || !cr[0]?.api_secret) {
    throw new Error(`站点 ${siteCode} 未配置 jd_union 凭据（跳过）`);
  }
  const cred = { appKey: String(cr[0].apikey), appSecret: String(cr[0].api_secret) };

  // ⚠️ 首拉可能是数月全量，一次跑必爆网关超时（ordersync.ts 实测 60s 挂 500）。
  //    与 ordersync 同款：单轮最多回溯 10 天，从最新往回填，剩余交给下一轮定时器。
  const SEGMENT_BUDGET = 10;
  const dayMs = 24 * 3_600_000;
  let windowStart = start;
  if (now.getTime() - start.getTime() > SEGMENT_BUDGET * dayMs) {
    windowStart = new Date(now.getTime() - SEGMENT_BUDGET * dayMs);
  }
  const result = await syncJdOrders(siteId, cred, windowStart, now);
  return {
    site: siteCode,
    window: { start: windowStart.toISOString(), end: now.toISOString() },
    truncated: windowStart.getTime() > start.getTime(),
    ...result,
  };
}

/** 单笔订单查询（对账/探针用，不入库） */
export async function queryJdOrderById(
  cred: JosCredentials,
  orderId: string
): Promise<Row[]> {
  const json = await josCall(METHOD, { orderReq: { orderId } }, cred);
  const wrap = (json.jd_union_open_order_row_query_responce ?? json) as Record<string, unknown>;
  const qr = (wrap.queryResult ?? {}) as Record<string, unknown>;
  const data = (qr.data ?? {}) as Record<string, unknown>;
  const list = (data.orderRowResp ?? []) as Row[];
  return Array.isArray(list) ? list : list ? [list] : [];
}
