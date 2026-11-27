/**
 * 京东联盟官方直连凭据管理（jd_union）。
 *
 * ⚠️ 凭据是钱袋子：复用 provisionRouter 的同款守卫——
 *    requireAdmin + 只有该站 is_owner 能配（平台管理员非负责人同样 403）。
 *
 * 落点：provider_config(provider='jd_union')
 *    apikey     = JOS AppKey（可回显掩码）
 *    api_secret = JOS AppSecret（绝不回显全文）
 *    config     = { unionId, pid, source: 'official' }
 *
 * 连通测试：真实调 jd.union.open.order.row.query 查最近 1 小时，
 *   只验签名/权限/网络，不写库（避免测试触发结算）。
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { pool } from '../db/client.js';
import { HttpError } from '../middleware/errors.js';
import { requireAdmin, assertSiteAccess } from '../middleware/auth.js';
import { writeAudit } from '../lib/audit.js';
import { invalidateProviderCache } from '../lib/provider.js';
import { josCall, type JosCredentials } from '../lib/jos.js';

export const jdUnionRouter = Router();

async function requireOwner(req: Request, siteId: string): Promise<void> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(siteId)) {
    throw new HttpError(404, '站点不存在', 'SITE_NOT_FOUND');
  }
  const admin = req.admin!;
  assertSiteAccess(admin, siteId);
  const { rows: own } = await pool.query(
    `SELECT 1 FROM admin_user_site WHERE admin_id = $1::bigint AND site_id = $2::uuid AND is_owner LIMIT 1`,
    [admin.adminId, siteId],
  );
  if (!own[0]) throw new HttpError(403, '只有该站负责人能配置京东联盟凭据', 'NOT_SITE_OWNER');
}

const mask = (v: string | null | undefined): string => {
  const s = v == null ? '' : String(v);
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}•••••${s.slice(-4)}`;
};
/** 掩码回填：含 • 的入参一律当空串（沿用原值），防止掩码串被写进库报废凭据 */
const dropMasked = (v: string): string => (v.includes('•') ? '' : v);

interface JdUnionRow {
  apikey: string;
  api_secret: string | null;
  config: Record<string, unknown>;
  status: string;
  test_status: string | null;
  test_message: string | null;
  tested_at: unknown;
}

async function getRow(siteId: string): Promise<JdUnionRow | null> {
  const { rows } = await pool.query(
    `SELECT apikey, api_secret, config, status, test_status, test_message, tested_at::text AS tested_at
       FROM provider_config WHERE site_id = $1::uuid AND provider = 'jd_union' LIMIT 1`,
    [siteId],
  );
  return rows[0] ?? null;
}

/** 读取京东直连凭据（供同步任务用；未配置/停用抛 503） */
export async function resolveJdUnionCred(siteId: string): Promise<JosCredentials> {
  const row = await getRow(siteId);
  if (!row || row.status !== 'active' || !row.apikey || !row.api_secret) {
    throw new HttpError(503, '该站点未配置京东联盟官方凭据', 'JD_UNION_NOT_CONFIGURED');
  }
  return { appKey: row.apikey, appSecret: row.api_secret };
}

/** 真实调用订单接口做连通测试（不写库） */
async function runConnectivityTest(cred: JosCredentials): Promise<{ status: string; message: string }> {
  try {
    const now = new Date();
    const fmt = (d: Date) => {
      const f = new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
      return f.format(d).replace('T', ' ');
    };
    await josCall('jd.union.open.order.row.query', {
      orderReq: {
        pageIndex: 1, pageSize: 1, type: 3,
        startTime: fmt(new Date(now.getTime() - 10 * 60 * 1000)),
        endTime: fmt(now),
      },
    }, cred);
    return { status: 'passed', message: 'JOS 签名与订单接口连通正常' };
  } catch (e) {
    return { status: 'failed', message: String(e instanceof Error ? e.message : e).slice(0, 500) };
  }
}

jdUnionRouter.use(requireAdmin);

// GET /api/admin/jd-union/:siteId → 凭据状态（密钥只回掩码）
jdUnionRouter.get('/:siteId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const siteId = String(req.params.siteId);
    await requireOwner(req, siteId);
    const row = await getRow(siteId);
    res.json({
      ok: true,
      data: row ? {
        app_key_masked: mask(row.apikey),
        secret_masked: mask(row.api_secret),
        has_secret: Boolean(row.api_secret),
        union_id: String(row.config?.unionId ?? ''),
        pid: String(row.config?.pid ?? ''),
        status: row.status,
        test_status: row.test_status ?? 'untested',
        test_message: row.test_message ?? null,
        tested_at: row.tested_at ?? null,
      } : null,
    });
  } catch (e) { next(e); }
});

// PUT /api/admin/jd-union/:siteId → 保存凭据并自动测连通
jdUnionRouter.put('/:siteId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const siteId = String(req.params.siteId);
    await requireOwner(req, siteId);
    const appKey = dropMasked(String(req.body?.app_key ?? '').trim());
    const appSecret = dropMasked(String(req.body?.app_secret ?? '').trim());
    const unionId = String(req.body?.union_id ?? '').trim();
    const pid = String(req.body?.pid ?? '').trim();

    const prev = await getRow(siteId);
    const finalKey = appKey || prev?.apikey || '';
    const finalSecret = appSecret || prev?.api_secret || '';
    if (!finalKey || !finalSecret) {
      throw new HttpError(400, 'AppKey 与 AppSecret 均必填', 'JOS_CRED_REQUIRED');
    }
    const config = {
      unionId: unionId || String(prev?.config?.unionId ?? ''),
      pid: pid || String(prev?.config?.pid ?? ''),
      source: 'official',
    };

    await pool.query(
      `INSERT INTO provider_config (site_id, provider, apikey, api_secret, config, status, test_status, test_message, tested_at, updated_at)
       VALUES ($1::uuid, 'jd_union', $2::text, $3::text, $4::jsonb, 'active', 'untested', NULL, NULL, now())
       ON CONFLICT (site_id, provider) DO UPDATE SET
         apikey = EXCLUDED.apikey,
         api_secret = EXCLUDED.api_secret,
         config = EXCLUDED.config,
         status = 'active', test_status = 'untested', test_message = NULL, tested_at = NULL, updated_at = now()`,
      [siteId, finalKey, finalSecret, JSON.stringify(config)]
    );
    invalidateProviderCache();

    const tested = await runConnectivityTest({ appKey: finalKey, appSecret: finalSecret });
    await pool.query(
      `UPDATE provider_config SET test_status = $2::text, test_message = $3::text, tested_at = now()
        WHERE site_id = $1::uuid AND provider = 'jd_union'`,
      [siteId, tested.status, tested.message]
    );
    await writeAudit(req, {
      site_id: siteId, action: 'jd_union_credentials_save', target_type: 'provider', target_id: 'jd_union',
      detail: { app_key_masked: mask(finalKey), secret_changed: Boolean(appSecret), test_status: tested.status },
    });
    res.json({ ok: true, data: { app_key_masked: mask(finalKey), ...tested } });
  } catch (e) { next(e); }
});

// POST /api/admin/jd-union/:siteId/sync → 手动触发一次同步（默认最近 2 小时）
jdUnionRouter.post('/:siteId/sync', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const siteId = String(req.params.siteId);
    await requireOwner(req, siteId);
    const row = await getRow(siteId);
    if (!row || row.test_status !== 'passed') {
      throw new HttpError(400, '京东联盟凭据未通过连通测试，请先保存并测试', 'JD_UNION_NOT_TESTED');
    }
    const cred = await resolveJdUnionCred(siteId);
    const hours = Math.min(24, Math.max(1, Number(req.body?.hours ?? 2)));
    const end = new Date();
    const start = new Date(end.getTime() - hours * 3600 * 1000);
    const { syncJdOrders } = await import('../jobs/jd-order-sync.js');
    const result = await syncJdOrders(siteId, cred, start, end);
    await writeAudit(req, {
      site_id: siteId, action: 'jd_union_manual_sync', target_type: 'provider', target_id: 'jd_union',
      detail: { hours, ...result },
    });
    res.json({ ok: true, data: result });
  } catch (e) { next(e); }
});
