// 好京客时间解析（纯函数，零依赖，可被 ordersync / alliance / 验证脚本共用）
// ⛔ 时区铁律（2026-11-27 D先生实锤「订单时间跑到未来 18:42」）：好京客字符串时间
//   （createdtime/updated_at "YYYY-MM-DD HH:mm:ss"）是**北京时间**；容器 UTC 时区下
//   new Date(串) 会按 UTC 解析 → 入库快 +8h。无时区标记的日期串必须显式按 +08:00 解析。
export const hjkDate = (v: unknown): Date | undefined => {
  if (v == null || v === '' || v === 0) return undefined;
  const n = Number(v);
  const s = String(v);
  const d =
    Number.isFinite(n) && n > 1e9
      ? new Date(n * (n < 1e12 ? 1000 : 1))
      : /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)
        ? new Date(s.replace(' ', 'T') + '+08:00')
        : new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d;
};
