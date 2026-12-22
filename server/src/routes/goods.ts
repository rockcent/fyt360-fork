// 商品实时代理（M2 方案 §0 铁律：列表商品不入库，实时拉取透传）
// 平台：jd / tb / pdd / vip；tb 无 goodsdetail 端点（详情用列表条目渲染）
// 对外统一契约：page（≥1）、size（1-100）、keyword + 各平台透传白名单；
// 平台参数差异在此吸收：jd/vip=pageindex/pagesize，pdd=page/page_size，tb=游标 min_id/tb_p（pagesize 仅限 1,2,10,20,50,100）
import { Router, type Request, type Response, type NextFunction } from 'express';
import { normalizeGoods } from '../lib/haojingke.js';
import { clampInt, readGoodsDetail, readGoodsList } from '../lib/goods-read.js';
export { buildListParams } from '../lib/goods-read.js';
import { resolveHjkConfig, resolveHjkConfigBySiteId, type HjkProviderConfig } from '../lib/provider.js';
import { HttpError } from '../middleware/errors.js';
import { optionalUser } from '../middleware/auth.js';
import { pool } from '../db/client.js';

export const goodsRouter = Router();

/**
 * 凭据跟站点走（铁律，2026-10-13 补漏）：登录态按 JWT siteId 直查本站蚂蚁 key；
 * 匿名/后台场景按 ?site= code 解析；两者皆无才 fallback site-a（provider.ts 老语义）。
 * ⛔ 旧写法 resolveHjkConfig(req.query.site) 在 C 端恒挂 site-a key —— site-a key
 *   上游失效后全网商品页全炸（UPSTREAM_BUSINESS「apikey错误！」，2026-10-13 实锤）。
 */
async function resolveCfgForReq(req: Request): Promise<HjkProviderConfig> {
  const siteId = req.user?.siteId;
  if (siteId) return resolveHjkConfigBySiteId(siteId);
  return resolveHjkConfig(req.query.site as string | undefined);
}

const PLATFORMS = new Set(['jd', 'tb', 'pdd', 'vip']);

async function listHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const platform = String(req.params.platform ?? '');
    if (!PLATFORMS.has(platform)) throw new HttpError(404, 'BAD_PLATFORM', `不支持的平台：${platform}`);

    const cfg = await resolveCfgForReq(req);
    const { items, hasMore, cursor, size } = await readGoodsList(platform, req.query, cfg.apikey);
    res.json({
      ok: true,
      data: {
        platform,
        page: clampInt(req.query.page ?? req.query.pageindex, 1, 10_000, 1),
        size,
        hasMore,
        cursor, // tb 游标分页凭据：翻页回传 min_id=
        items: items.map((it) => normalizeGoods(platform, it)),
      },
    });
  } catch (e) {
    next(e);
  }
}

async function detailHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const platform = String(req.params.platform ?? '');
    if (!PLATFORMS.has(platform)) throw new HttpError(404, 'BAD_PLATFORM', `不支持的平台：${platform}`);
    if (platform === 'tb') throw new HttpError(404, 'NO_DETAIL_API', '淘宝无商品详情端点，请用列表条目数据渲染');

    const cfg = await resolveCfgForReq(req);
    const goodsId = String(req.query.goods_id ?? '').trim();
    if (!goodsId) throw new HttpError(400, 'BAD_PARAM', '缺少 goods_id');

    const params: Record<string, string | number | undefined> = { goods_id: goodsId };
    if (platform === 'pdd') {
      const sign = String(req.query.goods_sign ?? '').trim();
      if (!sign) throw new HttpError(400, 'BAD_PARAM', '拼多多详情缺少 goods_sign');
      params.goods_sign = sign;
    }

    const item = await readGoodsDetail(platform, params, cfg.apikey);
    res.json({ ok: true, data: { platform, goods: normalizeGoods(platform, item) } });
  } catch (e) {
    next(e);
  }
}

/** GET /api/goods/self/list?page=&size=&keyword= → 自营商品（站内闭环；唯一与 CPS 并列的自有数据面）
 *  站点解析：登录用户 JWT siteId 优先；匿名请求按 ?site=（站点 code）解析——商品为公开信息允许匿名浏览，
 *  交易（下单/支付）仍要求登录（trade.ts requireUser 把守）。
 *  契约对齐 normalizeGoods：{id,title,shortTitle,price,finalPrice,coupon,pic,sales,shop} */
goodsRouter.get('/goods/self/list', optionalUser, async (req: Request, res: Response, next: NextFunction) => {
  try {
    let siteId = req.user?.siteId ?? '';
    if (!siteId) {
      const code = String(req.query.site ?? '').trim();
      if (!code) {
        res.json({ ok: true, data: { items: [], hasMore: false, anonymous: true } });
        return;
      }
      const { rows: srows } = await pool.query(`SELECT site_id FROM site WHERE code = $1 LIMIT 1`, [code]);
      if (!srows[0]) {
        res.json({ ok: true, data: { items: [], hasMore: false, anonymous: true } });
        return;
      }
      siteId = String(srows[0].site_id);
    }
    const page = clampInt(req.query.page, 1, 10_000, 1);
    const size = clampInt(req.query.size, 1, 100, 10);
    const keyword = String(req.query.keyword ?? '').trim();
    const kwCond = keyword ? `AND title ILIKE $4` : '';
    const kwParam = keyword ? [`%${keyword}%`] : [];
    const { rows } = await pool.query(
      `SELECT goods_id, title, main_imgs, skus
         FROM self_goods
        WHERE site_id = $1::uuid AND status = 'on' ${kwCond}
        ORDER BY created_at DESC
        LIMIT $2::int OFFSET $3::int`,
      [siteId, size + 1, (page - 1) * size, ...kwParam],
    );
    const hasMore = rows.length > size;
    const items = rows.slice(0, size).map((r) => {
      const skus = Array.isArray(r.skus) ? (r.skus as { price?: number }[]) : [];
      const prices = skus.map((k) => Number(k.price)).filter((n) => Number.isFinite(n));
      const imgs = Array.isArray(r.main_imgs) ? (r.main_imgs as string[]) : [];
      return {
        id: String(r.goods_id),
        title: String(r.title),
        shortTitle: String(r.title),
        price: prices.length ? Math.max(...prices) : null,
        finalPrice: prices.length ? Math.min(...prices) : null,
        coupon: null,
        pic: imgs[0] ?? '',
        sales: null,
        shop: '自营',
      };
    });
    res.json({ ok: true, data: { items, hasMore } });
  } catch (e) {
    next(e);
  }
});

goodsRouter.get('/goods/:platform/list', optionalUser, listHandler);
goodsRouter.get('/goods/:platform/detail', optionalUser, detailHandler);
