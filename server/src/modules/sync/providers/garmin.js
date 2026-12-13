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

// 单个接口容错调用：失败返回 null 而非中断全量同步
async function safeCall(fn) {
  try {
    return await fn();
  } catch {
    return null;
  }
}

// 分圈（lapDTOs）→ activity_laps 统一结构
function mapLaps(splits) {
  const laps = (splits && splits.lapDTOs) || [];
  return laps.map((l) => ({
    distanceM: l.distance != null ? Math.round(l.distance) : null,
    durationSec: l.duration != null ? Math.round(l.duration) : null,
    avgHr: l.averageHR ?? null,
    avgPace: l.averageSpeed > 0 ? Math.round(1000 / l.averageSpeed) : null,
  }));
}

// 详情时间序列（activityDetailMetrics + metricDescriptors）→ activity_streams
// 指标值按 metricDescriptors 顺序对齐；心率/配速/步频/海拔四条曲线
function mapStreams(details) {
  const points = (details && details.activityDetailMetrics) || [];
  const descs = (details && details.metricDescriptors) || [];
  if (!points.length || !descs.length) return null;
  const idx = {};
  descs.forEach((d, i) => { idx[d.key] = i; });
  const hr = [];
  const pace = [];
  const cadence = [];
  const alt = [];
  const lat = [];
  const lon = [];
  const timestamps = [];
  for (const p of points) {
    const m = p.metrics || [];
    hr.push(m[idx.directHeartRate] ?? null);
    const speed = m[idx.directSpeed];
    // 配速异常点过滤：<100s（异常快）或 >900s/km（GPS 漂移/停表/步行）一律记 null，
    // 避免极端值拉伸曲线 Y 轴（此前出现 52'27" 等荒谬配速）
    const paceVal = speed > 0 ? Math.round(1000 / speed) : null;
    pace.push(paceVal != null && paceVal >= 100 && paceVal <= 900 ? paceVal : null);
    cadence.push(m[idx.directRunCadence] != null ? Math.round(m[idx.directRunCadence]) : null);
    alt.push(m[idx.directElevation] != null ? Math.round(m[idx.directElevation] * 10) / 10 : null);
    lat.push(m[idx.directLatitude] ?? null);
    lon.push(m[idx.directLongitude] ?? null);
    if (m[idx.directTimestamp]) timestamps.push(m[idx.directTimestamp]);
  }
  let sampleSec = 15;
  if (timestamps.length >= 2) {
    sampleSec = Math.max(1, Math.round((timestamps[timestamps.length - 1] - timestamps[0]) / 1000 / (timestamps.length - 1)));
  }
  return { sampleSec, hr, pace, cadence, alt, lat, lon };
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

  // 拉取单条活动细项：分圈（每公里配速/心率）+ 心率/配速/步频/海拔时间序列
  async fetchDetails(externalId, ctx = {}) {
    const client = await createClient(ctx.config || {});
    const id = Number(externalId);
    const splits = await client.getActivitySplits(id);
    const details = await client.getActivityDetails(id);
    return { laps: mapLaps(splits), streams: mapStreams(details) };
  },

  // 当日健康 + 训练指标全量拉取（每个接口独立容错，失败项为 null 不阻塞整体）
  async fetchDailyMetrics(ctx = {}) {
    const client = await createClient(ctx.config || {});
    const [sleep, hrv, heartRate, stress, bodyBattery, readiness, vo2max, trainingStatus, summary, spo2, respiration] = await Promise.all([
      safeCall(() => client.getSleep()),
      safeCall(() => client.getHrv()),
      safeCall(() => client.getHeartRate()),
      safeCall(() => client.getStress()),
      safeCall(() => client.getBodyBattery()),
      safeCall(() => client.getTrainingReadiness()),
      safeCall(() => client.getVo2Max()),
      safeCall(() => client.getTrainingStatus()),
      safeCall(() => client.getDailySummary()),
      safeCall(() => client.getSpO2()),
      safeCall(() => client.getRespiration()),
    ]);
    const r0 = Array.isArray(readiness) ? readiness[0] : readiness;
    const tsData = trainingStatus && trainingStatus.mostRecentTrainingStatus
      && trainingStatus.mostRecentTrainingStatus.latestTrainingStatusData;
    const tsFirst = tsData ? Object.values(tsData)[0] : null;
    return {
      date: (heartRate && heartRate.calendarDate) || (sleep && sleep.calendarDate) || new Date().toISOString().slice(0, 10),
      sleepSeconds: sleep && sleep.sleepTimeSeconds,
      sleepScore: r0 && r0.sleepScore,
      hrv: hrv && hrv.hrvSummary && hrv.hrvSummary.lastNightAvg,
      hrvStatus: hrv && hrv.hrvSummary && hrv.hrvSummary.status,
      restingHr: heartRate && heartRate.restingHeartRate,
      stressAvg: stress && stress.avgStressLevel,
      bodyBatteryHigh: bodyBattery && bodyBattery.bodyBatteryValuesArray && bodyBattery.bodyBatteryValuesArray.length
        ? Math.max(...bodyBattery.bodyBatteryValuesArray.map((x) => x[1] || 0)) : null,
      bodyBatteryLow: bodyBattery && bodyBattery.bodyBatteryValuesArray && bodyBattery.bodyBatteryValuesArray.length
        ? Math.min(...bodyBattery.bodyBatteryValuesArray.map((x) => x[1] || 0)) : null,
      spo2Avg: spo2 && (spo2.averageSpO2 ?? spo2.avgSpO2 ?? null),
      respiration: respiration && (respiration.avgRespirationValue ?? respiration.averageRespiration ?? null),
      steps: summary && summary.steps,
      readinessScore: r0 && r0.score,
      readinessLevel: r0 && r0.level,
      vo2max: vo2max && vo2max.generic && vo2max.generic.vo2MaxValue,
      trainingStatus: tsFirst && tsFirst.trainingStatusFeedbackPhrase,
    };
  },

  // 运动员长期指标快照：VO2max、乳酸阈值、比赛预测、个人纪录、体能年龄、设备、装备、资料
  async fetchAthleteMetrics(ctx = {}) {
    const client = await createClient(ctx.config || {});
    const [vo2max, lactate, predictions, prs, fitnessAge, endurance, devices, gear, profile, hrZones] = await Promise.all([
      safeCall(() => client.getVo2Max()),
      safeCall(() => client.getLactateThreshold()),
      safeCall(() => client.getRacePredictions()),
      safeCall(() => client.getPersonalRecords()),
      safeCall(() => client.getFitnessAge()),
      safeCall(() => client.getEnduranceScore()),
      safeCall(() => client.getDevices()),
      safeCall(() => client.getGear()),
      safeCall(() => client.getUserProfile()),
      safeCall(() => client.getHeartRateZones()),
    ]);
    const lt = Array.isArray(lactate) ? lactate.find((x) => x && x.hearRate) : null;
    return {
      vo2max: vo2max && vo2max.generic && vo2max.generic.vo2MaxValue,
      vo2maxDate: vo2max && vo2max.generic && vo2max.generic.calendarDate,
      lactateHr: lt && lt.hearRate,
      racePredictions: predictions ? {
        time5K: predictions.time5K, time10K: predictions.time10K,
        timeHalf: predictions.timeHalfMarathon, timeFull: predictions.timeMarathon,
        calendarDate: predictions.calendarDate,
      } : null,
      personalRecords: prs || null,
      fitnessAge: fitnessAge && (fitnessAge.fitnessAge ?? fitnessAge.chronologicalFitnessAge ?? null),
      enduranceScore: endurance && (endurance.enduranceScore ?? endurance.totalScore ?? null),
      devices: devices || null,
      gear: gear || null,
      profile: profile || null,
      hrZones: hrZones || null,
    };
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
module.exports.mapLaps = mapLaps;
module.exports.mapStreams = mapStreams;
