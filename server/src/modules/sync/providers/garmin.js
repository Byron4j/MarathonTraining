'use strict';
// 佳明 Garmin Provider：复用本地 OAuth token（garmin-mcp login 缓存），增量拉取活动
// 依赖 @flow-js/garmin-connect 为可选依赖（optionalDependencies），未安装时 provider 不可用，
// 不影响 mock / 文件导入 / 其它功能（docs/05 第 3 节）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SPORT_MAP = {
  running: 'run',
  track_running: 'run',
  treadmill_running: 'run',
  trail_running: 'run',
  strength_training: 'strength',
  hiking: 'hike',
  walking: 'walk',
};

function tokenDirOf(config) {
  const dir = (config.garmin && config.garmin.tokenDir)
    || path.join(os.homedir(), '.garmin-mcp', 'tokens');
  return dir;
}

function hasStoredTokens(config) {
  const dir = tokenDirOf(config);
  return fs.existsSync(path.join(dir, 'oauth1_token.json'))
    && fs.existsSync(path.join(dir, 'oauth2_token.json'));
}

// startTimeGMT 形如 "2026-12-04 22:10:08"（UTC 但无 Z 后缀）→ 必须补 Z 按 UTC 解析，
// 避免被当成本地时区。startTimeLocal 仅作展示，不参与时间戳计算。
function startTimeOf(raw) {
  if (raw.startTimeGMT) {
    const ts = Date.parse(`${String(raw.startTimeGMT).replace(' ', 'T')}Z`);
    if (!Number.isNaN(ts)) return ts;
  }
  const ts = Date.parse(String(raw.startTimeLocal || '').replace(' ', 'T'));
  return Number.isNaN(ts) ? null : ts;
}

async function createClient(config) {
  let GarminConnect;
  try {
    ({ GarminConnect } = await import('@flow-js/garmin-connect'));
  } catch {
    throw new Error('缺少可选依赖，请先在 server 目录执行 npm install（@flow-js/garmin-connect）');
  }
  const domain = (config.garmin && config.garmin.domain) || 'garmin.cn';
  const client = new GarminConnect({ username: '', password: '' }, domain);
  // 加载 garmin-mcp login 缓存的 OAuth1/OAuth2 token（~/.garmin-mcp/tokens）
  client.loadTokenByFile(tokenDirOf(config));
  return client;
}

const provider = {
  key: 'garmin',
  name: '佳明 Garmin（本地 token 自动同步）',
  capabilities: ['connect', 'fetchSince'],
  available: (config) => hasStoredTokens(config),
  unavailableReason: () => '未发现佳明 token：请先执行 GARMIN_DOMAIN=garmin.cn npx -y @duongtungls/garmin-mcp login 完成授权',

  // 本地 token 直连：无需账号密码，accessToken 仅记录 token 目录标记
  async connect(body, config) {
    return {
      accessToken: `local-token@${tokenDirOf(config)}`,
      refreshToken: null,
      expiresAt: null,
      externalUserId: 'garmin-local',
      scopes: 'activities:read',
    };
  },

  // 增量拉取：始终取最新一页，按 cursor（最大 startTime）过滤，边界条目由唯一索引去重
  async fetchSince(cursor, ctx = {}) {
    const client = await createClient(ctx.config || {});
    const pageSize = (ctx.config && ctx.config.garmin && ctx.config.garmin.pageSize) || 50;
    const items = await client.getActivities(0, pageSize);
    const out = [];
    for (const raw of items || []) {
      const ts = startTimeOf(raw);
      if (!ts) continue;
      if (cursor && ts < Number(cursor)) continue;
      out.push(raw);
    }
    return out;
  },

  // Garmin 原始活动 → 统一活动模型（docs/02）
  normalize(raw) {
    const typeKey = raw.activityType && raw.activityType.typeKey;
    const ts = startTimeOf(raw);
    const speed = Number(raw.averageSpeed) || 0; // m/s
    const cadence = raw.averageRunningCadenceInStepsPerMinute;
    return {
      externalId: raw.activityId != null ? String(raw.activityId) : null,
      sport: SPORT_MAP[typeKey] || typeKey || 'run',
      startTime: ts,
      // 力量训练等活动无 distance 字段，统一模型 distance_m/duration_sec 为 NOT NULL → 归零
      durationSec: Math.round(raw.duration || 0),
      distanceM: Math.round(raw.distance || 0),
      elevationGainM: raw.elevationGain ?? null,
      avgPaceSecPerKm: speed > 0 ? Math.round(1000 / speed) : null,
      avgHr: raw.averageHR ?? null,
      maxHr: raw.maxHR ?? null,
      avgCadence: cadence != null ? Math.round(cadence) : null,
      calories: raw.calories ?? null,
      trainingEffect: raw.aerobicTrainingEffect ?? null,
    };
  },
};

module.exports = provider;
