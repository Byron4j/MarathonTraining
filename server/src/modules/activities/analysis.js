'use strict';
// 单活动训练分析引擎：从摘要 + 分圈 + 心率/配速流提炼训练细节与改善建议
const { hrZones } = require('../plans/engine');

function avg(arr) { return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0; }

function cv(arr) {
  const vals = arr.filter((v) => v != null && v > 0);
  if (vals.length < 2) return null;
  const m = avg(vals);
  if (!m) return null;
  const variance = vals.reduce((s, x) => s + (x - m) * (x - m), 0) / vals.length;
  return Math.sqrt(variance) / m;
}

// 心率区间时间分布（优先用心率流逐点归属，无流则按平均心率估算）
function hrDistribution(activity, streams, zones) {
  const seconds = [0, 0, 0, 0, 0];
  if (streams && streams.hr && streams.hr.length > 10) {
    const step = streams.sampleSec || 15;
    for (const hr of streams.hr) {
      if (hr == null) continue;
      let idx = zones.findIndex((z) => hr >= z.hrLo && hr <= z.hrHi);
      if (idx === -1) idx = hr < zones[0].hrLo ? 0 : 4;
      seconds[idx] += step;
    }
  } else if (activity.avg_hr) {
    let idx = zones.findIndex((z) => activity.avg_hr >= z.hrLo && activity.avg_hr <= z.hrHi);
    if (idx === -1) idx = activity.avg_hr < zones[0].hrLo ? 0 : 4;
    seconds[idx] = activity.duration_sec;
  }
  const total = seconds.reduce((s, x) => s + x, 0);
  return zones.map((z, i) => ({
    zone: z.zone, name: z.name, hrLo: z.hrLo, hrHi: z.hrHi,
    seconds: seconds[i], pct: total ? Math.round((seconds[i] / total) * 1000) / 10 : 0,
  }));
}

// 前后半程对比：配速与心率变化（判断后程掉速/心率漂移）
function halvesCompare(streams) {
  if (!streams || !streams.hr || !streams.pace) return null;
  const n = Math.min(streams.hr.length, streams.pace.length);
  if (n < 20) return null;
  const half = Math.floor(n / 2);
  const valid = (a) => a.filter((v) => v != null && v > 0 && v < 1500);
  const firstPace = avg(valid(streams.pace.slice(0, half)));
  const secondPace = avg(valid(streams.pace.slice(half)));
  const firstHr = avg(valid(streams.hr.slice(0, half)));
  const secondHr = avg(valid(streams.hr.slice(half)));
  if (!firstPace || !secondPace || !firstHr || !secondHr) return null;
  return {
    paceFadePct: Math.round((secondPace / firstPace - 1) * 1000) / 10, // >0 后程变慢
    hrDriftPct: Math.round((secondHr / firstHr - 1) * 1000) / 10, // >0 后程心率升高
    firstPace: Math.round(firstPace), secondPace: Math.round(secondPace),
    firstHr: Math.round(firstHr), secondHr: Math.round(secondHr),
  };
}

function decouplingOf(streams) {
  const h = halvesCompare(streams);
  if (!h) return null;
  const r1 = h.firstPace / h.firstHr;
  const r2 = h.secondPace / h.secondHr;
  return Math.round(((r1 - r2) / r1) * 1000) / 10;
}

// 训练效果解读（Garmin aerobic Training Effect）
function trainingEffectText(te) {
  if (te == null) return null;
  if (te < 1.5) return { level: '低', text: '刺激较轻，主要促进恢复' };
  if (te < 2.5) return { level: '维持', text: '有氧维持强度，保持现有有氧能力' };
  if (te < 3.5) return { level: '提升', text: '有效有氧刺激，有助于提升有氧基础' };
  if (te < 4.5) return { level: '强化', text: '较高强度刺激，注意恢复' };
  return { level: '高强', text: '高强度训练，需充分恢复 48h' };
}

// 改善建议生成（规则引擎：基于数据的可执行建议）
function buildSuggestions(activity, streams, halves, decoupling, zones, dist) {
  const out = [];
  const z2 = zones[1];
  const z2plus = dist.slice(2).reduce((s, z) => s + z.pct, 0);

  if (activity.avg_cadence && activity.avg_cadence < 168) {
    out.push({ type: 'cadence', level: 'improve', text: `步频 ${activity.avg_cadence} 偏低（建议 170–180）。缩短步幅、加快步频，可做 4–6 组 20 秒快步频练习` });
  } else if (activity.avg_cadence >= 175) {
    out.push({ type: 'cadence', level: 'good', text: `步频 ${activity.avg_cadence} 处于理想区间，跑步经济性良好` });
  }
  if (decoupling != null && decoupling > 8) {
    out.push({ type: 'drift', level: 'improve', text: `心率漂移 ${decoupling}%（>8%）：后程心率明显升高，提示有氧基础待加强或补给不足。前半程配速再保守些，长跑注意补水补糖` });
  } else if (decoupling != null && decoupling <= 5) {
    out.push({ type: 'drift', level: 'good', text: `心率漂移 ${decoupling}%（<5%）：全程心率稳定，有氧质量高` });
  }
  if (halves && halves.paceFadePct > 5) {
    out.push({ type: 'fade', level: 'improve', text: `后程配速下降 ${halves.paceFadePct}%：前半程起跑偏快。采用负分割策略，前 1/3 路程主动压速` });
  }
  const paceCv = streams && streams.pace ? cv(streams.pace) : null;
  if (paceCv != null && paceCv > 0.12) {
    out.push({ type: 'pace', level: 'improve', text: `配速波动较大（变异系数 ${(paceCv * 100).toFixed(0)}%）：注意匀速节奏，避免忽快忽慢增加无谓消耗` });
  }
  if (z2plus > 40 && activity.avg_hr && z2 && activity.avg_hr > z2.hrHi) {
    out.push({ type: 'intensity', level: 'improve', text: `平均心率 ${activity.avg_hr} 超有氧区间上限（${z2.hrHi}）：若本意是轻松跑，强度偏高，应再慢 15–30 秒/km 把心率压回 Z2` });
  }
  const z2pct = dist[1] ? dist[1].pct : 0;
  if (z2pct >= 60) {
    out.push({ type: 'aerobic', level: 'good', text: `Z2 有氧区间占比 ${z2pct}%：强度控制到位，是高质量的有氧训练` });
  }
  if (!out.some((s) => s.level === 'improve')) {
    out.push({ type: 'overall', level: 'good', text: '本次训练各项指標均在合理范围，无显著问题，保持当前节奏' });
  }
  return out;
}

function analyzeActivity(activity, laps, streams, profile) {
  const zones = hrZones(profile.resting_hr || 49, profile.max_hr || 188);
  const dist = hrDistribution(activity, streams, zones);
  const halves = halvesCompare(streams);
  const decoupling = decouplingOf(streams);
  return {
    hrDistribution: dist,
    halves,
    decoupling,
    paceCv: streams && streams.pace ? cv(streams.pace) : null,
    trainingEffect: trainingEffectText(activity.training_effect),
    suggestions: buildSuggestions(activity, streams, halves, decoupling, zones, dist),
    lapsCount: laps ? laps.length : 0,
  };
}

module.exports = { analyzeActivity, hrDistribution, halvesCompare, decouplingOf, trainingEffectText };
