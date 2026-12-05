// 络享 alliance 事件映射（纯函数，零 db/config 依赖，可被路由与验证脚本共用）
// ⛔ 契约 v4 四轮审计 + 跨仓联调对齐后的口径，勿改：
//   - amountMinor = commission（分），绝不 cosprice（GMV）
//   - gmvMinor 仅放在 economicFact.gmvMinor 供 fyt-adapter 校验 amountMinor < gmvMinor 后剥离
//   - 严禁顶层透传 extendId；归因只通过 aliases 中唯一一条 extend_id:ally:<site>:<campaign>:<digits>
//   - 严密隔离：非 ^ally:<site>:[A-Za-z0-9_-]{1,40}:\d+$ 行一律返回 null，绝不产出事件
//   - eventId = pforder.id + '|' + goods_id（行级唯一）
//   - sourceRevision = updated_at 秒级整数（北京时间 +08:00），随 isbalance 反转递增
import { hjkDate } from './hjk-time.js';

const SITE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const COMPOSITE_EXTEND_RE = /^ally:([A-Za-z0-9_-]{1,40}):([A-Za-z0-9_-]{1,40}):(\d+)$/;

/** 严格校验 extend_id 是否属于指定站点的联营复合归因串（阻断纯数字自营单与跨站单）。 */
export function isSiteAllianceExtendId(extendId: unknown, site: string): boolean {
  if (typeof extendId !== 'string' || !SITE_ID_RE.test(site)) return false;
  const match = COMPOSITE_EXTEND_RE.exec(extendId.trim());
  return Boolean(match && match[1] === site);
}

export function allianceTransactionState(r: Record<string, unknown>): string {
  const yn = Number(r.yn ?? 0);
  if (yn !== 1) return 'invalid';
  const isBalance = Number(r.isbalance ?? 0);
  if (isBalance === 1) return 'settled';
  const finish = Number(r.finishtime ?? 0);
  if (finish > 0) return 'paid';
  return 'valid';
}

export interface AllianceMappedEvent {
  sourceEvent: Record<string, unknown>;
  economicFact: Record<string, unknown>;
  platform: string;
  isBalance: number;
}

/** 单条 pforder 行 → alliance source event（ledger.js）+ economic fact（economics.js）双形状 */
export function mapAllianceEvent(
  r: Record<string, unknown>, site: string, merchantOrgId: string,
  ruleVersion: string, syncedAt: string,
): AllianceMappedEvent | null {
  if (!SITE_ID_RE.test(site) || !merchantOrgId.trim() || !ruleVersion.trim()) return null;

  const extendId = typeof r.extend_id === 'string' ? r.extend_id.trim() : '';
  if (!isSiteAllianceExtendId(extendId, site)) return null;

  const id = String(r.id ?? '').trim();
  const orderid = String(r.orderid ?? '').trim();
  const rawGoodsId = r.goods_id == null ? '' : String(r.goods_id).trim();
  const goodsId = rawGoodsId || id;
  if (!id || !orderid || !goodsId) return null;

  const eventId = `${id}|${goodsId}`;
  const ns = `fyt-mayixingqiu:${site}`;
  const updDate = hjkDate(r.updated_at ?? r.updatedtime ?? r.ordertime ?? r.createdtime);
  if (!updDate) return null;
  const upd = updDate.getTime();
  const revision = Math.trunc(upd / 1000);
  if (!Number.isSafeInteger(revision) || revision < 0) return null;
  const observedAt = updDate.toISOString();

  const commissionRaw = Number(r.commission ?? 0);
  const amountMinor = Number.isFinite(commissionRaw) && commissionRaw > 0 ? Math.trunc(commissionRaw) : 0;
  const cospriceRaw = Number(r.cosprice ?? 0);
  const gmvMinor = Number.isFinite(cospriceRaw) && cospriceRaw > 0 ? Math.trunc(cospriceRaw) : 0;

  const syncedMs = Date.parse(syncedAt);
  const refNowMs = Number.isFinite(syncedMs) ? syncedMs : Date.now();
  const lagMinutes = Math.max(0, Math.trunc((refNowMs - upd) / 60000));

  const tState = allianceTransactionState(r);
  const aliases = [`orderid:${orderid}`, `extend_id:${extendId}`, `goods_id:${goodsId}`];

  const sourceEvent: Record<string, unknown> = {
    sourceNamespace: ns,
    eventId,
    observedAt,
    sourceRevision: revision,
    eventType: 'cps_order',
    connectorId: 'fyt-mayixingqiu',
    canonicalCommissionUnitId: eventId,
    canonicalBillableUnitId: eventId,
    amountMinor,
    currency: 'CNY',
    actualTrigger: 'sale',
    transactionState: tState,
    disputeStatus: 'none',
    resourceMerchantOrgId: merchantOrgId,
    aliases,
    syncStatus: 'SYNCED',
    lastSuccessfulSyncAt: syncedAt,
    lagMinutes,
  };

  const economicFact: Record<string, unknown> = {
    canonicalSourceNamespace: ns,
    canonicalCommissionUnitId: eventId,
    canonicalBillableUnitId: eventId,
    eventId,
    source: 'fyt-mayixingqiu',
    observedAt,
    sourceRevision: revision,
    canonicalIdentityEvidence: { verified: true, evidenceRef: `pforder:${id}`, revision },
    ruleVersion,
    currency: 'CNY',
    amountMinor,
    gmvMinor,
    actualTrigger: 'sale',
    transactionState: tState,
    disputeStatus: 'none',
    resourceMerchantOrgId: merchantOrgId,
    aliases,
  };

  return {
    sourceEvent,
    economicFact,
    platform: String(r.pf_type ?? ''),
    isBalance: Number(r.isbalance ?? 0),
  };
}
