# FYT360 ↔ 络享 alliance 集成契约（v4，第 1 步：蚂蚁统一链接 / 只读事件）

状态：设计定稿 v4（经四轮独立审计与跨仓 `fyt-adapter.js` 字节级对齐）；FYT 侧与络享侧均已实现并通过真实 HTTP 跨仓验证。2026-12-05。
背景：乐总指令「分两步走，先用蚂蚁星球统一链接，把络享跨界 AI 与 FYT360 代码打通」，拍板「全链路含 CPS 佣金 + 直接上生产」。
对应产物：FYT360 侧新增 `allianceRouter`（只读），络享侧 `rockcent-ai-marketing/server/alliance/` 新增 FYT 薄适配器。

## 0.5 蚂蚁星球两种供单模式（2026-11-27 后台实测，乐总指出）

蚂蚁星球对**每个平台各自独立**提供两种模式（三方授权页四个 tab：京东/多多进宝/淘宝/唯品会，每个一个「官方统一账号授权」开关）：

| 模式 | 开关 | 转链 pid 归属 | 订单归属 / 谁能查 | 本站现状（实测） |
|---|---|---|---|---|
| **统一接口模式** | 开（默认） | 蚂蚁官方统一账号 | 单归蚂蚁官方账户；只能用蚂蚁 apikey 查 pforder | 多多/淘宝/唯品会仍在此模式（开关=checked=true） |
| **自有账号模式** | 关 + 该平台 OAuth 授权 | 你自己的联盟账户 | 单归自有账户；自有 AppKey 也能查官方 API | 京东已切（开关=false，联盟ID 1001889273/key 一致） |

两种模式下接口都走 apikey、免签：**`open/union` 是全网转链**（text→url，响应无佣金），**`pforder` 是订单查询**（含 commission/isbalance）。两者不是同一类接口；区别在于 `open/union` 转出的 pid 归属决定 `pforder` 拉回的单算在谁头上。因此本契约（第 1 步走统一链接）**两种模式都适用**，不依赖当前是哪种模式；京东直连（第 2 步）则**必须**是自有账号模式才成立。

⚠️ 关键推论：现在乐总账户里**只有京东切到了自有模式**。如果第 1 步 CPS 全链路要覆盖淘宝/多多，需先把那两个平台也 OAuth 授权并关掉官方统一账号开关，否则订单归蚂蚁官方账户，alliance 计费会与 FYT 站点收益对不上账。这一步是平台侧操作，须乐总本人扫码。

## 0.3 络享 BDC 三端边界（2026-11-27 乐总纠正）

络享 AI 产品是 **B / D / C 三端**（4.0 产品说明书 :46-56、M端说明文档），不是只有企业侧：

| 端 | 定义 | 与本契约的关系 |
|---|---|---|
| **B 端**（商户） | 资源商户，发布商品/卡券/礼包，管理订单核销、门店、数据财务（4.0 :277-280 分普通/高级/商圈商户） | 权益与履约事件的来源方；本契约的 `resourceMerchantOrgId` 对应 B 端组织 |
| **D 端**（渠道商） | 可提供推广渠道或直接分销商品/礼卡的商户（4.0 :285），C 端分销商归其下 | 推广与归因的发起方；本契约的 `extend_id` 归因串对应 D 端触点 |
| **C 端**（消费者） | 独立消费者账户，手机号绑定后融合为唯一账户（4.0 :49/:54-56） | **首期不建独立 C 端 App/流量池**：消费者在原平台领取/购买/核销，本契约不触碰 C 端数据，不返回 `buyer_id` |

**口径澄清**（避免文档矛盾误读）：
- **产品全貌**：络享有 B/D/C 三端，C 端是独立消费者账户（4.0 事实）。
- **首期约束**：11-11 一期定调「C 端无独立入口」+ alliance PRD v1.1:55/62 是**阶段性设计边界**——不自建统一购物车/消费者钱包、不经营消费者流量池、C 端只在原平台履约并访问公开礼包页。
- 二者不矛盾：**三端是产品定义，首期不做独立 C 端是范围选择**。本契约服务 B/D 企业间对账，**明确排除 C 端任何写入与个人信息回传**。

⚠️ 乐总 2026-11-27 纠正：不得把络享描述成"只有 B/D 两端、C 端无独立入口"的产品；正确表述是"BDC 三端，首期 C 端按公开页 + 原平台履约处理"。

## 0. 七条不可破的红线

1. **归因命名空间隔离 FYT 结算域**：`extend_id` 一律用 `ally:<site>:<campaign>:<uid>` 复合串，禁止纯数字。原因：`ordersync.ts:168-173 toPromoter` 用 `/^\d+$/` 识别推广人，纯数字会写 `promoter_id` → `settleDue`（`:771`，三跳在 :833-870）自动发元宝+佣金三跳，与企业侧计费重复且可能错付。复合串走"无个人归因"分支，佣金留给 alliance 计费。
2. **不触发资金副作用**：所有端点只读 `order`/`provider_config` 或转发蚂蚁只读接口。绝不调用 `settleRebateOnVerify`（`me.ts:496`）、结算段（`ordersync.ts:716-896`）、钱包/提现/返佣写入。
3. **不整库复制**：FYT360 保持独立上游源码边界、固定 commit；络享只写薄适配器。
4. **凭据跟 site_id 走**：apikey 只从 `provider_config(site_id, 'mayixingqiu')` 取（`provider.ts:67-77`），不进 env/shared/git。
5. **event 形状严格对齐 alliance 纯函数链**：按 `ledger.js:166-235` + `economics.js:196-235` 真实字段构造（§1.3），否则全量拒收。
6. **幂等键含 site + 行级唯一**（v3 加强）：`sourceNamespace = fyt-mayixingqiu:<site>`，`eventId = pforder.id + '|' + goods_id`（一单多商品，见 `ordersync.ts:327` 实测 42 行 goods_id 含逗号）；`sourceRevision = Number(updated_at)` 随 `isbalance` 反转递增。
7. **计费基数是佣金不是 GMV**（v3 新增，P0）：`amountMinor` 必须传 `pforder.commission`（分，`ordersync.ts:332-335` 证明上游给分），**绝不传 `cosprice`**（订单金额，会放大数十倍）。`createFeeCandidate` 的 `feeMinor` 由 alliance 按规则算，不由 FYT 提供。

## 1. 端点清单

基路径：`/api/integration/alliance`，全部 S2S，HMAC-SHA256 鉴权。

### 1.1 GET `/capabilities` — 能力卡（严格对齐 capabilities.js:8-19 形状）
```json
{
  "ok": true,
  "data": {
    "connectorCapabilityCards": [{
      "connectorId": "fyt-pforder",
      "status": "VERIFIED",
      "aliases": ["pforder", "fyt-order", "fyt-mayixingqiu"],
      "events": {
        "sale": {
          "support": "SUPPORTED",
          "canonicalId": "cps_commission_minor",
          "aliases": ["cps_order", "pforder_sale"],
          "statusMapping": { "valid": "paid", "paid": "paid", "settled": "settled" },
          "refundMapping": { "invalid": "reversed", "yn0": "reversed" },
          "billingUnit": "commission_minor"
        },
        "redemption": { "support": "UNSUPPORTED", "canonicalId": null, "aliases": [], "statusMapping": null, "refundMapping": null, "billingUnit": null },
        "cancellation": { "support": "SUPPORTED", "canonicalId": "cps_reversal", "aliases": ["cps_refund"], "statusMapping": null, "refundMapping": null, "billingUnit": "commission_minor" }
      },
      "sync": { "timing": "near-real-time", "rateLimit": "120ms/apikey", "revocation": "isbalance 反转" },
      "verificationEvidence": "pforder 真实脱敏样例 + 只读零写入负向测试",
      "redactedFieldSamples": { "status": "VERIFIED", "fields": ["pf_type", "commission", "extend_id(复合)", "yn", "isbalance"] }
    }],
    "connectors": [{ "id": "fyt-pforder", "name": "联盟商品与权益", "status": "VERIFIED", "reason": "只读事件已核验；佣金计费需 alliance 规则与资格证据" }]
  }
}
```
⚠️ alliance `capabilities.js:4` 硬编码 `enabled:false` 且禁止 env 开关——生产启用需单独改该文件并审计，不是本契约能配置的。本端点只是**声明** FYT 侧能力，不是自动开启 alliance。

### 1.2 POST `/links/union` — 蚂蚁统一链接（只生成链接，不落库）
复用 `link.ts:283 unionConvert(text, extendId, apikey)`。

请求：`{ "site", "text", "campaign_id", "partner_user_id" }`
- `partner_user_id` 必须纯数字（络享企业/渠道用户 ID）。
- FYT 构造 `extend_id = "ally:" + site + ":" + campaign_id + ":" + partner_user_id`（复合串，红线1）传给 `unionConvert`。
- 校验：site 必须有 mayixingqiu key；campaign_id `[A-Za-z0-9_-]{1,40}`、partner_user_id `^\d+$`，防复合串格式注入。

响应：`{ ok, data: { platform, url, tkl, tracking_extend_id, expires_at: null } }`
- `tracking_extend_id` 原样回传注入的复合串，络享侧保存用于对账匹配订单 `extend_id`。

### 1.3 GET `/events/orders` — 订单/佣金事件（只读，双形状 + 强站内隔离）

**单条事件返回结构**：`{ sourceEvent, economicFact, platform, isBalance }`（`lib/alliance-events.ts`）。
- **严禁顶层透传 `extendId` 或 `gmvMinor`**：归因仅通过 `aliases` 中唯一一条 `extend_id:ally:<site>:<campaign>:<digits>` 传递；`gmvMinor` 仅置于 `economicFact.gmvMinor`，供络享 `fyt-adapter.js` 校验 `amountMinor < gmvMinor` 后剥离再喂给 `normalizeEconomicFact`。
- **自营与跨站强过滤（核心安全红线）**：上游 `pforder` 返回行必须严格满足 `^ally:<site>:[A-Za-z0-9_-]{1,40}:\d+$`，纯数字自营推广单、空 `extend_id`、他站 `ally:<otherSite>:` 订单一律过滤丢弃，绝不返回。

| 字段 | FYT 来源 | 规则（对齐 ledger.js / economics.js / fyt-adapter.js） |
|---|---|---|
| `sourceNamespace` / `canonicalSourceNamespace` | `fyt-mayixingqiu:<site>` | 含 site 防跨站碰撞；两者同值 |
| `canonicalSourceNamespace` | 同 `sourceNamespace` | **economics.js:201 必填**（v4 修复） |
| `eventId` | `pforder.id + '|' + goods_id` | 行级唯一（一单多商品） |
| `observedAt` | `pforder.updated_at` 转 ISO | 上游稳定时间，不用拉取时间 |
| `sourceRevision` | `Math.trunc(hjkDate(updated_at)/1000)` | **秒级非负安全整数**（北京时间 +08:00），随 isbalance 反转递增 |
| `eventType` | `cps_order` | |
| `connectorId` | `fyt-mayixingqiu` | |
| `canonicalCommissionUnitId` | 同上 eventId | |
| `canonicalBillableUnitId` | 同上 eventId | |
| `canonicalIdentityEvidence` | `{ verified:true, evidenceRef:"pforder:<id>", revision:Number(updated_at) }` | **economics.js:145-152 verifiedEvidence 要求 `verified:true` + 非负整数 revision**（v4 修复） |
| `ruleVersion` | `site\|campaign` 由络享传入 | 必须与 qualification.ruleVersion 一致 |
| `amountMinor` | **`pforder.commission`（分）** | 佣金基数，红线7，不传 cosprice |
| `economicFact.gmvMinor` | `pforder.cosprice`（分） | 仅放 `economicFact.gmvMinor` 供适配器做 `amountMinor < gmvMinor` 防呆校验并剥离用于展示，**不参与计费**，不放在顶层 |
| `currency` | `CNY` | |
| `actualTrigger` | `sale` | economics TRIGGERS 只收 sale/redemption |
| `transactionState` | `yn/isbalance/validcode` 映射 | `yn=1&isbalance=1`→`settled`；`yn=1&finishtime>0`→`paid`；`yn=1`→`valid`；`yn=0`→`invalid` |
| `disputeStatus` | `none` | 非 none 拒付 |
| `resourceMerchantOrgId` | query `merchant_org_id` | 必须与 fee candidate 一致 |
| `aliases` | `["orderid:"+orderid, "extend_id:"+extend_id, "goods_id:"+goods_id]` | **字符串数组**，含且仅含 1 条规范 `extend_id:ally:<site>:<campaign>:<digits>` |
| `syncStatus` | `SYNCED` | 大写合法枚举，必须带 `lastSuccessfulSyncAt` |
| `lastSuccessfulSyncAt` | 拉取成功时间 ISO | SYNCED 必需 |
| `lagMinutes` | 拉取时间−updated_at | 非负整数 |

请求 query：`site`、`since`、`until`、`pf_type`、`merchant_org_id`、`rule_version`、`cursor`（优先；兼容回退 `page`，均须为正安全整数，默认 1）、`limit`≤100。
- `since` / `until` 同时支持 Unix 秒数字字符串（1-10 位）与带时区的 ISO-8601 字符串（如 `2026-12-05T00:00:00Z`、`2026-12-05T08:00:00+08:00`），内部统一转 Unix 秒；非法值或 `since > until` 返回 400（绝不静默转 0）。

响应：`{ ok: true, data: { events: [...], nextCursor: hasMore ? String(page + 1) : null, hasMore } }`。

**责任边界**（四轮审计 PASS 结论）：`createFeeCandidate`（`economics.js:307-335`）的其余必填项——`feeMinor`（费率）、`activityId/bundleId`、`qualificationEvidence` 五项、`economicResponsibility` 三项、`commissionStatus`、`confirmationTime/externalNow`——**全部由 alliance 侧按合同与规则计算，FYT 绝不提供也不伪造**。FYT 只负责提供可信的佣金事实（`amountMinor=commission`）与身份证据。

**明确不返回**：`buyer_id`、FYT 内部 user 信息、site UUID、任何密钥、顶层 `extendId`、任何非本站 `ally:<site>:` 订单。

### 1.4 GET `/events/orders/:eventId` — 单事件复核（对账用）
- 路径参数 `eventId` 解码后必须满足 `pforderId|goodsId`（格式非法返回 400），URL 中经 `encodeURIComponent` 编码（如 `pf1001%7Csku_888`）。
- 必填 query：`site`、`merchant_org_id`、`rule_version`；可选 query：`orderid`、`since`、`until`、`pf_type`。
- 服务端解析 `pforderId` 与 `goodsId` 后按可查键（`orderid` 或时间窗口分页）查询上游 `pforder`，严禁将整串 `id|goods_id` 当 `orderid` 传给上游；精确定位 `String(row.id) === pforderId && String(row.goods_id || row.id) === goodsId`，**并再次校验命中行 `extend_id` 严格匹配 `^ally:<site>:[A-Za-z0-9_-]{1,40}:\d+$`**。未命中或属于自营单/他站单均返回 404（防跨站探测与自营单泄露）。
- 响应直接返回单条映射对象：`{ ok: true, data: { sourceEvent, economicFact, platform, isBalance } }`。

## 2. S2S 鉴权（v4 字节级对齐 `fyt-adapter.js`）

- **请求头**：`x-alliance-key`、`x-alliance-timestamp`、`x-alliance-signature`。
- **每 key 独立 secret**：`ALLIANCE_KEYS='{"key1":{"secret":"...","sites":["site-a"]},"key2":{...}}'`（v3 修复：不再单密钥可换 header 绕过）。
- **时间戳**：`x-alliance-timestamp` 必须为 **10 位 Unix 秒整数字符串**（如 `Math.floor(Date.now() / 1000)`），允许偏差 `±300` 秒（5 分钟）；非 10 位数字（含 13 位毫秒）或超窗一律返回 401。
- **签名串**（**key 入签名 + 完整路径**）：`METHOD + "\n" + FULL_PATH + "\n" + KEY + "\n" + TIMESTAMP + "\n" + SHA256(canonicalPayload)`，用该 key 对应的 secret 做 HMAC-SHA256 hex。
  - `FULL_PATH` 为含挂载前缀的完整路径（`req.baseUrl + req.path`，不含 query string，保留路径段 URL 编码如 `/api/integration/alliance/events/orders/pf1001%7Csku_888`）。
  - `GET` 请求 `canonicalPayload`：过滤 `undefined`/`null`/`''`，按 Unicode 码点升序排序，使用 `encodeURIComponent(k)=encodeURIComponent(v)` 以 `&` 拼接。
  - `POST` 请求 `canonicalPayload`：递归按 Unicode 码点升序排键的 `canonicalJson(body ?? {})`。
- **校验顺序**：查表取 `key -> secret/sites`（无 key → 401）→ 校验 10 位秒级时间戳与 `±300s` 窗口（失败 → 401）→ 用对应 secret 重算签名并 `timingSafeEqual` 比对（失败 → 401）→ 校验请求 `site` 在该 key 的 `sites` 白名单内（越权 → 403）。
- FYT 只保证站点级隔离；organization↔site 映射由络享侧前置校验。

## 3. 明确不做（第一步范围外）

- 不做自营团购核销（有 `settleRebateOnVerify` 资金副作用）。
- 不做提现、钱包、元宝、分销佣金任何写入。
- 不做京东官方直连（第二步）。
- 不做资金划付；alliance 只出付款建议，执行需人授权。

## 4. 上线门禁（10 项）

1. **PRD v1.1 首期「不启用 CPS」书面变更**——乐总签字确认。
2. **归因隔离测试**：注入复合 `extend_id` 跑真实订单，断言 `promoter_id IS NULL`、`ingot_tx`/`commission_flow` 无新增（红线1）。
3. **零写入负向回归**：4 端点各调用，断言 `order`/`ingot_tx`/`commission_flow`/`wallet` 四表无新增。
4. **双形状校验**：用 `normalizeSourceEvent` + `normalizeEconomicFact` 真跑返回样例，必须通过（P0 回归）。
5. **计费基数断言**：`amountMinor === pforder.commission`，且 `!== cosprice`（红线7 回归）。
6. **行级唯一 + 幂等**：验证 `eventId` 含 goods_id；同键不同 revision 走 replace、同 revision 走 drop、冲突进 quarantine。
7. **key→site 越权测试**：key1 签 site-b（无论换不换 header）必须 403。
8. **生产门禁 4 处**（`repository.js:182`、`sandbox-fixture.js:171`、`sandbox-app.js:260,847`）：生产启用有明确审计，不粗暴删守卫。
9. **kill switch + 对账回滚**：alliance 侧一键停 connector + 按 sourceNamespace 冲销重算。
10. **实单验证**：蚂蚁 `open/union` 接受含 `:` 的复合 `extend_id`；`pforder.id` 跨站唯一性抽样。跨模型互审 PASS → 本地 → GitHub → 生产，生产资源写权查注册表。

## FYT360 内部资源候选目录

GET /api/integration/alliance/catalog/access 与 GET /api/integration/alliance/catalog 沿用 v4 签名。除原 sites 范围外，调用 key 还需在 catalogSites 显式授权对应站点。授权须覆盖内部二次展示。目录仅为 OBSERVE 候选，不返回推广链、原始载荷、商品签名、归属或发放资格。

目录参数 kind 支持 activity、points、jd、tb、pdd、vip。keyword 在商品渠道传给原平台搜索接口。淘宝翻页需要上一页 cursor，详情使用列表快照。京东、拼多多与唯品会可使用目录返回的 candidate 引用读取详情，签名与外部标识均仅驻留 FYT 服务端。活动按 total 推进，遇空页先于总数、重复页、上限或供给错误返回失败，避免发布部分目录。

2026-12-22 京东目录抽样中，列表与详情的 opaque 标识无法关联，样本未提供可用 SKU。京东和淘宝候选均展示列表采集条件。京东按引用请求详情会返回 409，且不会调用供应商详情；淘宝仍仅使用列表。其他渠道继续执行对应的同品校验。
