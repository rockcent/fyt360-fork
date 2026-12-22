import { hjkCall, extractList, GATEWAY_HTTPS } from './haojingke.js';
import { HttpError } from '../middleware/errors.js';

/** 各平台 goodslist 透传参数白名单（不含分页，分页单独映射）；
 *  buildListParams export：chat.ts search_goods 工具复用（分页/必填/白名单契约单点维护） */
const LIST_PASS: Record<string, Set<string>> = {
  jd: new Set(['keyword', 'cid1', 'cid2', 'cid3', 'goods_ids', 'minprice', 'maxprice', 'mincommission', 'maxcommission', 'sortname', 'sort', 'ispg', 'iscoupon', 'ishot', 'owner', 'isunion']),
  tb: new Set(['keyword', 'tb_p', 'min_id', 'limitrate', 'is_tmall', 'is_coupon', 'is_shopping', 'startprice', 'endprice', 'sort']),
  pdd: new Set(['keyword', 'cat_id', 'opt_id', 'block_cats', 'with_coupon', 'sort_type', 'minprice', 'maxprice', 'mincommission', 'maxcommission', 'minsale', 'maxsale', 'ispg', 'isunion', 'goods_sign']),
  vip: new Set(['channelType', 'sourceType', 'jxCode', 'fieldName', 'order', 'openId', 'realCall', 'chanTag', 'offset']),
};

const TB_PAGESIZES = new Set([1, 2, 10, 20, 50, 100]);

export function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 各平台列表参数构建（export：chat.ts search_goods 工具复用，分页/必填/白名单契约单点维护） */
export function buildListParams(platform: string, query: Record<string, unknown>): Record<string, string | number | undefined> {
  const page = clampInt(query.page ?? query.pageindex, 1, 10_000, 1);
  const size = clampInt(query.size ?? query.pagesize, 1, 100, platform === 'vip' ? 20 : 10);
  const params: Record<string, string | number | undefined> = { keyword: query.keyword as string | undefined };

  if (platform === 'jd' || platform === 'vip') {
    params.pageindex = page;
    params.pagesize = size;
  } else if (platform === 'pdd') {
    params.page = page;
    params.page_size = size;
  } else {
    // tb：游标分页；pagesize 只允许特定档位，取不超过 size 的最大档
    const snapped = [...TB_PAGESIZES].filter((n) => n <= size).pop() ?? 1;
    params.pagesize = snapped;
    if (page > 1 && !query.min_id && !query.tb_p) {
      throw new HttpError(400, 'TB_CURSOR_REQUIRED', '淘宝分页为游标式：翻页请传上一页返回的 min_id（或 tb_p）');
    }
  }

  const pass = LIST_PASS[platform];
  for (const [k, v] of Object.entries(query)) {
    if (pass.has(k) && typeof v === 'string' && v !== '') params[k] = v;
  }
  return params;
}

export async function readGoodsList(platform: string, query: Record<string, unknown>, apikey: string, boundedRead = false) {
  const params = buildListParams(platform, query);

  // vip：实测（2026-09-21）必须带 channelType=1 + sourceType=0 才返回 goodsInfoList；
  // 传 openId=default_open_id/realCall 反而污染请求导致恒空，故仅在调用方显式传入时透传。
  // 关键词搜索走专用 goodsquery 端点（D先生 定稿 2026-09-29：vip 搜索单独接口，支持 keyword/价格区间/排序）；
  // 无词浏览仍走 goodslist（channelType 注入仅限 goodslist，goodsquery 传了反而污染）
  const useQuery = platform === 'vip' && String(params.keyword ?? '').trim() !== '';
  if (platform === 'vip' && !useQuery) {
    params.channelType = (params.channelType as string) ?? '1';
    params.sourceType = (params.sourceType as string) ?? '0';
  }

  const endpoint = useQuery ? 'vip/goodsquery' : `${platform}/goodslist`;
  const { payload } = await hjkCall(endpoint, params, apikey, 'v1', boundedRead ? { baseUrl: GATEWAY_HTTPS, boundedRead } : undefined);
  if (boundedRead) {
    const data = payload.data as Record<string, unknown> | undefined;
    const field = platform === 'pdd' ? 'goods_list' : platform === 'vip' ? 'goodsInfoList' : 'data';
    if (!Array.isArray(data?.[field])) throw new HttpError(502, '商品目录响应异常', 'CATALOG_INVALID_PAGE');
  }
  const size = Number(params.pagesize ?? params.page_size ?? 10);
  const { items, hasMore, cursor } = extractList(platform, payload, size);

  const body = payload.data as Record<string, unknown> | undefined;
  const cursorParam = platform === 'tb' && ![body?.min_id].some((v) => v !== undefined && v !== null && v !== '') &&
    body?.tb_p !== undefined && body.tb_p !== null && body.tb_p !== '' ? 'tb_p' : 'min_id';
  return { items, hasMore, cursor, size, cursorParam };
}

export async function readGoodsDetail(platform: string, params: Record<string, string | number | undefined>, apikey: string, boundedRead = false) {
  const { payload } = await hjkCall(`${platform}/goodsdetail`, params, apikey, 'v1', boundedRead ? { baseUrl: GATEWAY_HTTPS, boundedRead } : undefined);
  const raw = payload.data;
  // vip 详情的 data 是数组（最多 10 个 sku），其余平台是对象；防御式取第一个对象值
  let item: Record<string, unknown>;
  if (Array.isArray(raw)) {
    item = (raw[0] as Record<string, unknown> | undefined) ?? {};
  } else {
    const data = (raw ?? {}) as Record<string, unknown>;
    item =
      ((data.data as Record<string, unknown>) ?? null) ??
      ((data.goods as Record<string, unknown>) ?? null) ??
      ((data.goodsInfo as Record<string, unknown>) ?? null) ??
      data;
  }
  if (boundedRead && (!item || typeof item !== 'object' || Array.isArray(item) ||
    !String((platform === 'vip' ? item.goodsId : item.goods_id) ?? '').trim())) {
    throw new HttpError(502, '商品详情响应缺少有效标识', 'CATALOG_INVALID_DETAIL');
  }
  return item;
}

