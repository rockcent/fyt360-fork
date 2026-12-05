// 原生 CloudBase Run 部署（新版平台正路，绕开 framework 容器插件的旧扩展通道）
// 依赖 manager-node 的 cloudRun.deploy：打包 server 目录 → 上传 → 创建/更新版本
// 安全加固：
//   1. 环境变量优先读 process.env，再回退 <repoRoot>/.env（无 .env 不抛 ENOENT）
//   2. 部署前拉取现网 EnvParams 无损合并，严禁覆盖丢失现网密钥/第三方配置
//   3. Fail-closed：合并后缺 JWT_SECRET 或 ALLIANCE_KEYS 格式非法立即中止
//   4. 零明文落盘、零密钥值打印（日志仅打印键名）
//   5. 支持 --dry-run 只读预检模式 & 可导出纯函数单测
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { repoRoot } from './lib/common.mjs';

export const SERVER_NAME = 'fyt360-api';
export const HEALTHZ_URL = 'https://mk.fyt360.cn/healthz';
export const REQUIRED_AUTH_KEYS = ['TCB_SECRET_ID', 'TCB_SECRET_KEY', 'TCB_ENV'];
export const OVERRIDABLE_KEYS = [
  'TCB_ENV',
  'TCB_SECRET_ID',
  'TCB_SECRET_KEY',
  'JWT_SECRET',
  'TCB_API_KEY',
  'TCB_STORAGE_BUCKET',
  'ALLIANCE_KEYS',
];

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 解析 .env 文本内容（纯函数，不修改 process.env）
 */
export function parseDotEnv(content) {
  const result = {};
  if (!content || typeof content !== 'string') return result;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    let val = m[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

/**
 * 读取环境变量：优先 process.env[k]，若未设置/为空再回退读取 <repoRoot>/.env（不存在不抛 ENOENT）
 */
export function loadEnvConfig({ env = process.env, envFilePath = path.join(repoRoot, '.env') } = {}) {
  let dotEnv = {};
  try {
    if (fs.existsSync(envFilePath)) {
      dotEnv = parseDotEnv(fs.readFileSync(envFilePath, 'utf8'));
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new Error(`读取 .env 失败: ${err?.message || String(err)}`);
    }
  }

  const get = (k) => {
    const fromProc = env?.[k];
    if (fromProc !== undefined && String(fromProc).trim() !== '') {
      return String(fromProc).trim();
    }
    const fromFile = dotEnv[k];
    if (fromFile !== undefined && String(fromFile).trim() !== '') {
      return String(fromFile).trim();
    }
    return undefined;
  };

  return { get };
}

/**
 * 校验 ALLIANCE_KEYS JSON 合法性（纯函数，错误信息绝不回显密钥明文）
 * 预期格式: { "<keyId>": { "secret": "<非空字符串>", "sites": ["<非空字符串>", ...] } }
 */
export function validateAllianceKeysJson(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('ALLIANCE_KEYS 必须为非空 JSON 字符串');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('ALLIANCE_KEYS 不是合法 JSON，中止部署');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ALLIANCE_KEYS 必须为 JSON 对象（非数组/非 null），中止部署');
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error('ALLIANCE_KEYS 不能为空对象，中止部署');
  }
  for (const [keyId, entry] of entries) {
    if (!keyId || keyId.trim() === '' || FORBIDDEN_PROTO_KEYS.has(keyId)) {
      throw new Error('ALLIANCE_KEYS 包含非法 key 名称，中止部署');
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`ALLIANCE_KEYS["${keyId}"] 必须为对象，中止部署`);
    }
    if (typeof entry.secret !== 'string' || entry.secret.trim() === '') {
      throw new Error(`ALLIANCE_KEYS["${keyId}"].secret 必须为非空字符串，中止部署`);
    }
    if (
      !Array.isArray(entry.sites) ||
      entry.sites.length === 0 ||
      !entry.sites.every((s) => typeof s === 'string' && s.trim() !== '')
    ) {
      throw new Error(`ALLIANCE_KEYS["${keyId}"].sites 必须为非空字符串数组，中止部署`);
    }
  }
  return parsed;
}

/**
 * 无损合并现网 EnvParams 与本次显式覆盖项（纯函数，Fail-closed，绝不打印密钥值）
 */
export function mergeEnvParams({ liveEnvParamsRaw, overrides = {} } = {}) {
  let liveEnv = {};
  if (liveEnvParamsRaw !== undefined && liveEnvParamsRaw !== null && liveEnvParamsRaw !== '') {
    if (typeof liveEnvParamsRaw === 'string') {
      let parsed;
      try {
        parsed = JSON.parse(liveEnvParamsRaw);
      } catch {
        throw new Error('现网 EnvParams 不是合法 JSON，中止部署以防覆盖线上配置');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('现网 EnvParams 必须为 JSON 对象，中止部署以防覆盖线上配置');
      }
      liveEnv = parsed;
    } else if (typeof liveEnvParamsRaw === 'object' && !Array.isArray(liveEnvParamsRaw)) {
      liveEnv = liveEnvParamsRaw;
    } else {
      throw new Error('现网 EnvParams 类型异常，中止部署以防覆盖线上配置');
    }
  }

  const mergedEnv = {};
  for (const [k, v] of Object.entries(liveEnv)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
    if (v !== undefined) {
      mergedEnv[k] = v;
    }
  }

  const overriddenKeys = [];
  for (const key of OVERRIDABLE_KEYS) {
    const rawVal = overrides?.[key];
    if (rawVal === undefined || rawVal === null) continue;
    const val = String(rawVal).trim();
    if (val === '') continue;
    if (key === 'ALLIANCE_KEYS') {
      validateAllianceKeysJson(val);
    }
    mergedEnv[key] = val;
    overriddenKeys.push(key);
  }

  // Fail-closed：严禁空 JWT_SECRET 覆盖线上
  if (typeof mergedEnv.JWT_SECRET !== 'string' || mergedEnv.JWT_SECRET.trim() === '') {
    throw new Error(
      'Fail-closed: 合并后 EnvParams 缺少非空 JWT_SECRET（现网未读到且本次未传入），中止部署'
    );
  }

  const liveKeys = Object.keys(liveEnv)
    .filter((k) => !FORBIDDEN_PROTO_KEYS.has(k))
    .sort();
  const overriddenSet = new Set(overriddenKeys);
  const preservedKeys = liveKeys.filter((k) => !overriddenSet.has(k));
  const finalKeys = Object.keys(mergedEnv).sort();

  return {
    mergedEnv,
    envParamsJson: JSON.stringify(mergedEnv),
    liveKeys,
    overriddenKeys,
    preservedKeys,
    finalKeys,
  };
}

/**
 * 部署后只读健康检查：GET https://mk.fyt360.cn/healthz 必须返回 200
 */
async function verifyHealthz(url = HEALTHZ_URL, { retries = 3, delayMs = 5000, timeoutMs = 10000 } = {}) {
  let lastErr = '';
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.status === 200) {
        console.log(`[crun] ✅ 健康检查通过: GET ${url} -> 200 (attempt ${attempt}/${retries})`);
        return;
      }
      lastErr = `HTTP ${resp.status}`;
    } catch (err) {
      lastErr = err?.message || String(err);
    }
    console.warn(`[crun] healthz 第 ${attempt}/${retries} 次未就绪: ${lastErr}`);
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`健康检查失败: GET ${url} 连续 ${retries} 次未返回 200（最后状态: ${lastErr}）`);
}

async function main() {
  const isDryRun = process.argv.includes('--dry-run');
  const { get } = loadEnvConfig();

  const missingAuth = REQUIRED_AUTH_KEYS.filter((k) => !get(k));
  if (missingAuth.length > 0) {
    console.error(`[crun] ❌ 缺少必填环境变量: ${missingAuth.join(', ')}，中止部署`);
    process.exit(1);
  }

  if (!fs.existsSync(path.join(repoRoot, 'server', 'dist', 'index.js'))) {
    console.error('[crun] ❌ server/dist/index.js 不存在，先跑 npm run build -w server');
    process.exit(1);
  }

  const require = createRequire(import.meta.url);
  const CloudBase = require(path.join(repoRoot, 'node_modules', '@cloudbase', 'manager-node'));
  const app = CloudBase.init({
    secretId: get('TCB_SECRET_ID'),
    secretKey: get('TCB_SECRET_KEY'),
    envId: get('TCB_ENV'),
  });

  // 1. 拉取现网配置并无损合并 EnvParams（仅打印键名，严禁打印任何环境变量值）
  console.log(`[crun] 读取现网 ${SERVER_NAME} 配置...`);
  const detail = await app.cloudrun.detail({ serverName: SERVER_NAME });
  const onlineVersions = Array.isArray(detail?.OnlineVersionInfos)
    ? detail.OnlineVersionInfos.map((v) => v?.VersionName || v?.versionName || 'unknown')
    : [];
  console.log(
    `[crun] 现网在线版本（回滚追踪）: ${onlineVersions.length > 0 ? onlineVersions.join(', ') : '(无/未返回)'}`
  );

  const overrides = {};
  for (const key of OVERRIDABLE_KEYS) {
    const val = get(key);
    if (val !== undefined) {
      overrides[key] = val;
    }
  }

  const { envParamsJson, liveKeys, overriddenKeys, preservedKeys, finalKeys } = mergeEnvParams({
    liveEnvParamsRaw: detail?.ServerConfig?.EnvParams,
    overrides,
  });

  console.log(`[crun] 现网 EnvParams 键名 (${liveKeys.length}): ${liveKeys.join(', ') || '(空)'}`);
  console.log(`[crun] 本次显式覆盖键名 (${overriddenKeys.length}): ${overriddenKeys.join(', ') || '(无)'}`);
  console.log(`[crun] 保留现网键名 (${preservedKeys.length}): ${preservedKeys.join(', ') || '(无)'}`);
  console.log(`[crun] 合并后 EnvParams 键名 (${finalKeys.length}): ${finalKeys.join(', ')}`);

  if (isDryRun) {
    console.log('[crun] ✅ --dry-run 预检通过：未导出小程序包、未触发云托管部署');
    return;
  }

  // 2. 决策 #48：部署前生成各站点小程序专属包（server/assets/miniprogram/<code>.zip），随镜像进容器
  console.log('[crun] 生成站点小程序包 ...');
  const rExport = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'deploy', 'scripts', 'export-miniprogram-assets.mjs')],
    { stdio: 'inherit' }
  );
  if (rExport.status !== 0) {
    console.error('[crun] ❌ 站点包生成失败，中止部署');
    process.exit(1);
  }

  // 3. 执行云托管部署
  console.log(`[crun] 开始部署 ${SERVER_NAME} ...`);
  const res = await app.cloudrun.deploy({
    serverName: SERVER_NAME,
    targetPath: path.join(repoRoot, 'server'),
    deployInfo: { ReleaseType: 'FULL' },
    serverConfig: {
      Cpu: 1,
      Mem: 2,
      MinNum: 0, // 缩容到零，空闲不产生 CPU/内存费用
      MaxNum: 5,
      Port: 9000,
      Dockerfile: 'Dockerfile',
      InstallDependency: false, // Dockerfile 内自带 npm install
      EnvParams: envParamsJson,
    },
  });
  const deploySummary = {
    RequestId: res?.RequestId,
    TaskId: res?.TaskId,
    RunId: res?.RunId,
  };
  console.log('[crun] deploy 响应摘要:', JSON.stringify(deploySummary));

  // 4. 轮询部署任务状态（最多 ~8 分钟）
  let deploySucceeded = false;
  for (let i = 0; i < 32; i++) {
    await new Promise((r) => setTimeout(r, 15000));
    try {
      const t = await app.cloudrun.describeServerManageTask({ serverName: SERVER_NAME });
      const st = t?.Task?.Status ?? t?.Task?.StatusReason ?? JSON.stringify(t?.Task ?? {});
      console.log(`[crun] poll#${i + 1} status =`, st);
      if (/success|成功|deployed|正常|finished/i.test(String(st))) {
        console.log('[crun] ✅ 云托管部署任务完成');
        deploySucceeded = true;
        break;
      }
      if (/fail|失败|error/i.test(String(st))) {
        console.error('[crun] ❌ 部署失败');
        process.exit(1);
      }
    } catch (e) {
      console.log(`[crun] poll#${i + 1} 查询失败（可能任务尚未生成）: ${e.message?.slice(0, 120)}`);
    }
  }

  if (!deploySucceeded) {
    console.error('[crun] ❌ 部署轮询超时（8 分钟内未确认成功），中止后续校验');
    process.exit(1);
  }

  // 5. 部署成功后只读健康检查
  await verifyHealthz(HEALTHZ_URL);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error('[crun] ❌ 部署中止:', err?.message || String(err));
    process.exit(1);
  });
}
