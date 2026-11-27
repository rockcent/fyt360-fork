<template>
  <!-- ⑥ 京东联盟官方直连：独立于屏52五块开通凭据，不参与「站点是否开通」判定 -->
  <section class="prov-card jd-union-card">
    <header class="pc-head">
      <span class="pc-no">6</span>
      <b class="pc-title">京东联盟官方直连（选填）</b>
      <span class="badge">选填</span>
      <span class="pc-status" :class="configured ? 'ok' : 'no'">
        {{ configured ? '已配置' : '未配置' }}
      </span>
    </header>
    <p class="desc">
      用自己的京东联盟账户跑 CPS：转链与订单改走京东官方 API，佣金直接结算到本站主体。
      与蚂蚁星球聚合订单同桶去重，切换前必须先做单号交叉核对。
    </p>
    <div class="meta-row">
      <span class="meta-k">落点</span><span class="meta-v">provider_config（provider=jd_union）</span>
      <span class="meta-k">连通性测试</span><span class="meta-v ok-text">✅ 真实调订单接口</span>
    </div>

    <el-form label-width="120px" class="form">
      <el-form-item label="AppKey">
        <el-input v-model="form.app_key" :placeholder="data?.app_key_masked || '京东联盟开放平台 → 应用管理 → AppKey'" />
      </el-form-item>
      <el-form-item label="AppSecret">
        <el-input
          v-model="form.app_secret" type="password" show-password
          :placeholder="data?.has_secret ? '已配置（留空表示不修改）' : '必填，仅写入 provider_config 加密字段'"
        />
      </el-form-item>
      <el-form-item label="联盟 ID">
        <el-input v-model="form.union_id" :placeholder="data?.union_id || '如 1001889273'" />
      </el-form-item>
      <el-form-item label="PID">
        <el-input v-model="form.pid" :placeholder="data?.pid || '格式：联盟ID_网站ID_推广位ID'" />
      </el-form-item>
    </el-form>

    <div v-if="configured && data?.test_status && data.test_status !== 'untested'" class="test-result" :class="data.test_status">
      <b>{{ data.test_status === 'passed' ? '✅ 连通正常' : '❌ 连通失败' }}</b>
      <span>{{ data.test_message }}</span>
      <span v-if="data.tested_at" class="test-time">{{ String(data.tested_at).slice(0, 19).replace('T', ' ') }}</span>
    </div>

    <div class="btn-row">
      <el-button type="primary" :loading="saving" @click="save">保存并测试</el-button>
      <el-button :loading="syncing" :disabled="!configured || data?.test_status !== 'passed'" @click="sync">
        手动同步最近 2 小时
      </el-button>
      <span class="btn-note">AppSecret 只存服务端加密字段，页面仅回显掩码。</span>
    </div>
    <div v-if="syncResult" class="sync-result">
      拉取 {{ syncResult.fetched }} 行 · 入库 {{ syncResult.upserted }} 行 ·
      窗口 {{ syncResult.windows }} 个 · 无效 {{ syncResult.invalid }} 行
    </div>
  </section>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { adminApi } from '../../lib/api.js';

const props = defineProps({ siteId: { type: String, default: '' } });
const data = ref(null);
const form = reactive({ app_key: '', app_secret: '', union_id: '', pid: '' });
const saving = ref(false);
const syncing = ref(false);
const syncResult = ref(null);
const configured = computed(() => Boolean(data.value?.app_key_masked));

/** 掩码回填：含 • 的值 = 用户没改 → 发空串，服务端沿用原值 */
const fresh = (v) => {
  const s = String(v ?? '').trim();
  return s.includes('•') ? '' : s;
};

async function load() {
  if (!props.siteId) return;
  try {
    data.value = await adminApi(`/admin/jd-union/${props.siteId}`);
    form.app_key = data.value?.app_key_masked ?? '';
    form.app_secret = '';
    form.union_id = data.value?.union_id ?? '';
    form.pid = data.value?.pid ?? '';
  } catch { data.value = null; }
}

async function save() {
  saving.value = true;
  try {
    const d = await adminApi(`/admin/jd-union/${props.siteId}`, {
      method: 'PUT',
      body: JSON.stringify({
        app_key: fresh(form.app_key),
        app_secret: fresh(form.app_secret),
        union_id: form.union_id,
        pid: form.pid,
      }),
    });
    if (d.status === 'passed') ElMessage.success(`京东联盟连通正常：${d.message}`);
    else ElMessage.warning(`已保存，但测试失败：${d.message}`);
    await load();
  } catch (e) { ElMessage.error(e.message); } finally { saving.value = false; }
}

async function sync() {
  syncing.value = true;
  try {
    syncResult.value = await adminApi(`/admin/jd-union/${props.siteId}/sync`, {
      method: 'POST',
      body: JSON.stringify({ hours: 2 }),
    });
    ElMessage.success('京东订单同步完成');
  } catch (e) { ElMessage.error(e.message); } finally { syncing.value = false; }
}

watch(() => props.siteId, load);
onMounted(load);
</script>

<style scoped>
.jd-union-card { border-left: 3px solid #e6a23c; }
.sync-result { margin-top: 10px; font-size: 12px; color: #606266; }
</style>
