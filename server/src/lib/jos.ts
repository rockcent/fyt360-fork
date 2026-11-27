// JOS（京东开放平台 / 宙斯）签名与网关调用
//
// 用途：京东联盟官方直连 connector。网关 api.jd.com/routerjson，签名 md5。
//
// ⚠️ 这是**新链路**，与好京客聚合（haojingke.ts）完全独立：
//    - 聚合：apikey 走查询参数，免费开放 API，无签名
//    - 官方：app_key + appSecret 签名，业务参数以 JSON 字符串参与签名
//
// 签名算法（JOS 官方标准，公开文档）：
//   1. 所有参与请求的参数（含 method/app_key/timestamp/format/v/sign_method + 业务参数）
//      排除 sign 本身，按参数名 ASCII 字典序升序
//   2. 拼成 k1v1k2v2…（注意：是 key+value 直连，**不是** k=v&；这是 JOS 与淘宝 TOP 的关键差异）
//   3. 前后包裹 appSecret：secret + str + secret
//   4. md5 → 转大写
//
// ⚠️ 业务参数（如 orderReq）是对象 → 必须先 JSON.stringify 再参与签名，
//    且实际 POST/GET 时传的也是同一字符串，否则签名与请求不一致。
//
// 所有外部 fetch 强制 AbortSignal 超时（项目铁律，见 README「开发铁律」）。
import { createHash } from 'node:crypto';
import { HttpError } from '../middleware/errors.js';

export const JOS_GATEWAY = 'https://api.jd.com/routerjson';
const TIMEOUT_MS = 12_000;

/** JOS 系统参数（签名必需） */
export interface JosCredentials {
  appKey: string;
  appSecret: string;
}

/** 北京时间 yyyy-MM-dd HH:mm:ss（JOS 要求 GMT+8，容器默认 UTC，必须显式转换） */
export function josTimestamp(d: Date = new Date()): string {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
  return fmt.format(d).replace('T', ' ');
}

/** 参数值规范化：对象/数组 JSON 序列化；其余转字符串；null/undefined 排除 */
function normValue(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * JOS md5 签名：按 key 字典序拼 k+v，前后包 secret，md5 大写。
 * 导出供探针单测核对（改成小写/改成 k=v& 都会导致上游「签名错误」）。
 */
export function josSign(
  params: Record<string, unknown>,
  appSecret: string
): string {
  const str = Object.keys(params)
    .filter((k) => k !== 'sign')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => {
      const v = normValue(params[k]);
      return v === undefined ? '' : `${k}${v}`;
    })
    .join('');
  return createHash('md5').update(`${appSecret}${str}${appSecret}`, 'utf8').digest('hex').toUpperCase();
}

export interface JosCallOptions {
  /** 禁止重试（订单拉取类接口重复调用会产生副作用风险，默认禁止） */
  retry?: number;
}

/**
 * 通用 JOS 调用。返回解析后的 JSON，未剥离任何包裹层（各接口响应结构不同）。
 * 上游错误（code != 200 / error_response）统一抛 HttpError，带原始 message 便于排障。
 */
export async function josCall(
  method: string,
  businessParams: Record<string, unknown>,
  cred: JosCredentials,
  opts: JosCallOptions = {}
): Promise<Record<string, unknown>> {
  const sysParams: Record<string, string> = {
    method,
    app_key: cred.appKey,
    timestamp: josTimestamp(),
    format: 'json',
    v: '1.0',
    sign_method: 'md5',
  };
  const all: Record<string, unknown> = {
    ...sysParams,
    ...Object.fromEntries(
      Object.entries(businessParams).map(([k, v]) => [k, normValue(v)]).filter(([, v]) => v !== undefined)
    ),
  };
  const sign = josSign(all, cred.appSecret);
  const body = new URLSearchParams({ ...(all as Record<string, string>), sign }).toString();

  const retry = Math.max(0, opts.retry ?? 0);
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retry; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const resp = await fetch(JOS_GATEWAY, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body,
        signal: ac.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) throw new HttpError(502, 'JOS_HTTP_' + resp.status, `JOS 网关 HTTP ${resp.status}`);
      const json = (await resp.json()) as Record<string, unknown>;

      // JOS 错误包裹：{ error_response: { code, zh_desc / en_desc } }
      const err = json.error_response as Record<string, unknown> | undefined;
      if (err) {
        throw new HttpError(
          502,
          'JOS_ERROR_' + String(err.code ?? 'UNKNOWN'),
          String(err.zh_desc ?? err.en_desc ?? err.msg ?? 'JOS 接口错误')
        );
      }
      return json;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (e instanceof HttpError) throw e; // 上游明确错误，重试无意义
      if (attempt >= retry) break;
    }
  }
  throw new HttpError(502, 'JOS_NETWORK', `JOS 网关请求失败：${String(lastErr)}`);
}
