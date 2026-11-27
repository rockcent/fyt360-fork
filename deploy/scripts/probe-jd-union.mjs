#!/usr/bin/env node
/**
 * 探针：京东联盟官方直连连通性 + 订单接口真实调用。
 *
 * 用法（密钥走环境变量，绝不写进脚本/日志）：
 *   JOS_APP_KEY=xxx JOS_APP_SECRET=yyy node deploy/scripts/probe-jd-union.mjs
 *
 * 可选：ORDER_ID=xxx 单笔订单查询（对账用）
 *
 * 验证项：
 *   1. JOS md5 签名是否被上游接受（签名错会返回明确 error_response）
 *   2. order.row.query 权限是否开通
 *   3. 订单行字段结构是否与 connector 映射一致（id/orderId/actualFee/validCode/modifyTime）
 *   4. 签名算法自检：用固定参数核对已知 md5 串，防止误改成 k=v& 或小写
 */
import { createHash } from 'node:crypto';

const GATEWAY = 'https://api.jd.com/routerjson';
const appKey = process.env.JOS_APP_KEY;
const appSecret = process.env.JOS_APP_SECRET;
if (!appKey || !appSecret) {
  console.error('缺少 JOS_APP_KEY / JOS_APP_SECRET 环境变量');
  process.exit(2);
}

function norm(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
function sign(params, secret) {
  const str = Object.keys(params).filter((k) => k !== 'sign').sort()
    .map((k) => { const v = norm(params[k]); return v === undefined ? '' : `${k}${v}`; })
    .join('');
  return createHash('md5').update(`${secret}${str}${secret}`, 'utf8').digest('hex').toUpperCase();
}
function fmtCn(d) {
  const f = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  return f.format(d).replace('T', ' ');
}

// ── 自检 1：签名算法不可变性（固定输入 → 固定输出，改动算法立即失败）──
const selfCheck = sign({ method: 'm', app_key: 'k', v: '1.0' }, 's');
const expect = createHash('md5').update('sapp_keykmethodmv1.0s', 'utf8').digest('hex').toUpperCase();
if (selfCheck !== expect) {
  console.error(`签名自检失败 ${selfCheck} != ${expect}`);
  process.exit(1);
}
console.log('✓ 签名算法自检通过（k+v 拼接 + secret 包裹 + md5 大写）');

// ── 自检 2：真实调用 ──
const now = new Date();
const orderReq = process.env.ORDER_ID
  ? { orderId: process.env.ORDER_ID }
  : {
      pageIndex: 1, pageSize: 5, type: 3,
      startTime: fmtCn(new Date(now.getTime() - 60 * 60 * 1000)),
      endTime: fmtCn(now),
    };
const all = {
  method: 'jd.union.open.order.row.query',
  app_key: appKey,
  timestamp: fmtCn(now),
  format: 'json',
  v: '1.0',
  sign_method: 'md5',
  orderReq: JSON.stringify(orderReq),
};
const body = new URLSearchParams({ ...all, sign: sign(all, appSecret) }).toString();

const ac = new AbortController();
const timer = setTimeout(() => ac.abort(), 15000);
let resp;
try {
  resp = await fetch(GATEWAY, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body,
    signal: ac.signal,
  });
} finally {
  clearTimeout(timer);
}
const raw = await resp.text();
console.log(`HTTP ${resp.status}`);
let json;
try { json = JSON.parse(raw); } catch { console.error('非 JSON 响应:', raw.slice(0, 500)); process.exit(1); }

if (json.error_response) {
  console.error('✗ JOS 错误:', JSON.stringify(json.error_response));
  process.exit(1);
}
console.log('✓ JOS 签名被接受，接口调用成功');

const wrap = json.jd_union_open_order_row_query_responce ?? json;
const qr = wrap.queryResult ?? {};
console.log(`业务码=${qr.code} message=${qr.message}`);
if (String(qr.code) !== '200') process.exit(1);

const data = qr.data ?? {};
const list = data.orderRowResp;
const rows = Array.isArray(list) ? list : list ? [list] : [];
console.log(`返回订单行数=${rows.length} hasMore=${data.hasMore}`);
if (rows.length) {
  const r = rows[0];
  // ⚠️ positionId 是归因主键（转链时注入的 user_id 从该字段回传），必须核实存在
  const fields = ['id', 'orderId', 'skuId', 'pid', 'positionId', 'subUnionId', 'actualFee', 'actualCosPrice', 'validCode', 'modifyTime', 'skuReturnNum'];
  const missing = fields.filter((f) => r[f] === undefined);
  console.log(`字段核对：${missing.length ? '缺失 ' + missing.join(',') : '全部存在'}`);
  console.log('样例（脱敏，仅展示映射字段）:', JSON.stringify({
    id: r.id, orderId: r.orderId, skuId: r.skuId, pid: r.pid,
    positionId: r.positionId, subUnionId: r.subUnionId,
    actualFee: r.actualFee, validCode: r.validCode, modifyTime: r.modifyTime,
    skuReturnNum: r.skuReturnNum,
  }));
  if (r.positionId === undefined) {
    console.error('⚠️ 官方响应缺 positionId：归因将退化为无主，不返元宝/佣金。禁止上线。');
  }
}
console.log('探针完成。真实密钥未落盘、未输出。');
