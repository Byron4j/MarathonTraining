'use strict';
// 统计模块：仪表盘、周跑量、心率区间分布、ATL/CTL/TSB（docs/03 第 6 节、docs/04 第 8 节）
const { hrZones, vdotFromRace } = require('../plans/engine');
const { getProfile } = require('../profile');

// TRIMP ≈ duration(min) × HR储备比 × 性别系数（Banister 简化）
function trimp(a, restingHr, maxHr, gender) {
  if (!a.avg_hr || !restingHr || !maxHr || maxHr <= restingHr) {
    return a.duration_sec / 60 * 0.5; // 无心率时按低强度估计
  }
  const ratio = Math.max(0, Math.min(1, (a.avg_hr - restingHr) / (maxHr - restingHr)));
  const k = gender === 'female' ? 1.67 : 1.92;
  return (a.duration_sec / 60) * ratio * 0.64 * Math.exp(k * ratio);
}

// ATL = 近 7 天 TRIMP 指数加权；CTL = 近 42 天指数加权；TSB = CTL − ATL
// 返回当前值 + 逐日趋势序列（App 负荷趋势图用 loadTrend）
function fitnessLoad(activities, restingHr, maxHr, gender, days = 60) {
  const now = Date.now();
  const dayMs = 86400000;
  const daily = new Map();
  for (const a of activities) {
    const dayIdx = Math.floor((now - a.start_time) / dayMs);
    if (dayIdx < 0 || dayIdx >= days) continue;
    daily.set(dayIdx, (daily.get(dayIdx) || 0) + trimp(a, restingHr, maxHr, gender));
  }
  let atl = 0;
  let ctl = 0;
  const series = [];
  // 从远到近做指数加权，逐日记录趋势点
  for (let d = days - 1; d >= 0; d -= 1) {
    const t = daily.get(d) || 0;
    atl += (t - atl) / 7;
    ctl += (t - ctl) / 42;
    series.push({ date: now - d * dayMs, atl: Math.round(atl * 10) / 10, ctl: Math.round(ctl * 10) / 10, tsb: Math.round((ctl - atl) * 10) / 10 });
  }
  const r1 = (x) => Math.round(x * 10) / 10;
  return { atl: r1(atl), ctl: r1(ctl), tsb: r1(ctl - atl), series };
}

function mondayOfWeek(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  const dow = d.getDay() || 7;
  d.setDate(d.getDate() - (dow - 1));
  return d.getTime();
}

// 基于最新佳明健康指标生成当日训练建议（恢复驱动的针对性指导）
function todayAdvice(db, userId) {
  const m = db.prepare('SELECT * FROM daily_metrics WHERE user_id = ? ORDER BY date DESC LIMIT 1').get(userId);
  if (!m) return null;
  const tips = [];
  let level = 'normal';
  if (m.training_readiness != null) {
    if (m.training_readiness < 40) {
      level = 'rest';
      tips.push(`训练准备度 ${m.training_readiness}（低）：建议休息或极轻松恢复跑`);
    } else if (m.training_readiness < 65) {
      level = 'caution';
      tips.push(`训练准备度 ${m.training_readiness}（中等）：轻松跑为主，避免强度课`);
    } else {
      tips.push(`训练准备度 ${m.training_readiness}（高）：身体就绪，可按计划执行质量课`);
    }
  }
  if (m.hrv_status === 'UNBALANCED') {
    if (level === 'normal') level = 'caution';
    tips.push('HRV 不平衡：恢复欠佳，强度请保守');
  }
  if (m.sleep_seconds && m.sleep_seconds < 6 * 3600) {
    if (level === 'normal') level = 'caution';
    tips.push(`睡眠仅 ${(m.sleep_seconds / 3600).toFixed(1)}h：睡眠不足，避免高强度`);
  }
  return {
    level,
    tips,
    readinessScore: m.training_readiness,
    hrvStatus: m.hrv_status,
    restingHr: m.resting_hr,
    sleepSeconds: m.sleep_seconds,
  };
}

function register(router, { db }) {
  // 本周跑量、计划完成度、ATL/CTL/TSB、最近活动
  router.get('/stats/dashboard', async (req, res, ctx) => {
    const userId = ctx.user.id;
    const profile = getProfile(db, userId) || {};
    const all = db.prepare('SELECT * FROM activities WHERE user_id = ? ORDER BY start_time DESC').all(userId);

    const weekStart = mondayOfWeek(Date.now());
    const thisWeek = all.filter((a) => a.start_time >= weekStart);
    const weekDistanceM = thisWeek.reduce((s, a) => s + a.distance_m, 0);

    const plan = db.prepare(`SELECT * FROM training_plans WHERE user_id = ? AND status = 'active'
      ORDER BY created_at DESC LIMIT 1`).get(userId);
    let planProgress = null;
    if (plan) {
      const today = new Date().toISOString().slice(0, 10);
      const rows = db.prepare(`SELECT status, COUNT(*) c FROM plan_workouts
        WHERE plan_id = ? AND date <= ? AND workout_type != 'REST' GROUP BY status`).all(plan.id, today);
      const done = rows.find((r) => r.status === 'done')?.c || 0;
      const total = rows.reduce((s, r) => s + r.c, 0);
      planProgress = {
        planId: plan.id, name: plan.name, done, total,
        completionRate: total ? Math.round((done / total) * 100) / 100 : null,
      };
    }

    const load = fitnessLoad(all, profile.resting_hr, profile.max_hr, profile.gender);

    // 今日课表（App 仪表盘今日课表卡）
    const todayStr = new Date().toISOString().slice(0, 10);
    let todayWorkout = null;
    if (plan) {
      const w = db.prepare(`SELECT * FROM plan_workouts WHERE plan_id = ? AND date = ? LIMIT 1`).get(plan.id, todayStr);
      if (w) {
        todayWorkout = {
          id: w.id, date: w.date, workoutType: w.workout_type, title: w.title,
          description: w.description, targetDistanceM: w.target_distance_m,
          paceMinSec: w.pace_min_sec, paceMaxSec: w.pace_max_sec, hrZone: w.hr_zone, status: w.status,
        };
      }
    }

    return {
      weekDistanceM: Math.round(weekDistanceM),
      weekKm: Math.round(weekDistanceM / 100) / 10, // App 端直接消费公里
      weekCount: thisWeek.length,
      totalActivities: all.length,
      atl: load.atl, ctl: load.ctl, tsb: load.tsb,
      loadTrend: load.series,
      planCompletion: planProgress ? planProgress.completionRate : null,
      planProgress,
      todayWorkout,
      todayAdvice: todayAdvice(db, userId),
      recentActivities: all.slice(0, 5).map((a) => ({
        id: a.id, provider: a.provider, sport: a.sport, startTime: a.start_time,
        distanceM: a.distance_m, durationSec: a.duration_sec,
        avgPaceSecPerKm: a.avg_pace_sec_per_km, avgHr: a.avg_hr,
      })),
    };
  });

  // 周跑量/次数/均配速
  router.get('/stats/weekly', async (req, res, ctx) => {
    const weeks = Math.min(52, Math.max(1, Number(ctx.query.weeks) || 12));
    const since = mondayOfWeek(Date.now()) - (weeks - 1) * 7 * 86400000;
    const rows = db.prepare(`SELECT * FROM activities WHERE user_id = ? AND start_time >= ?
      ORDER BY start_time`).all(ctx.user.id, since);
    const buckets = new Map();
    for (let w = weeks - 1; w >= 0; w -= 1) {
      const start = mondayOfWeek(Date.now()) - w * 7 * 86400000;
      buckets.set(start, { weekStart: start, distanceM: 0, count: 0, durationSec: 0 });
    }
    for (const a of rows) {
      const key = mondayOfWeek(a.start_time);
      const b = buckets.get(key);
      if (!b) continue;
      b.distanceM += a.distance_m;
      b.count += 1;
      b.durationSec += a.duration_sec;
    }
    return {
      weeks: [...buckets.values()].map((b) => ({
        weekStart: b.weekStart,
        distanceM: Math.round(b.distanceM),
        count: b.count,
        avgPaceSecPerKm: b.distanceM > 0 ? Math.round(b.durationSec / (b.distanceM / 1000)) : null,
      })),
    };
  });

  // 训练周报：本周跑量/强度分布/课表完成率/环比/建议
  router.get('/stats/weekly-report', async (req, res, ctx) => {
    const userId = ctx.user.id;
    const profile = getProfile(db, userId) || {};
    const weekStart = mondayOfWeek(Date.now());
    const lastWeekStart = weekStart - 7 * 86400000;
    const thisWeek = db.prepare('SELECT * FROM activities WHERE user_id = ? AND start_time >= ?').all(userId, weekStart);
    const lastWeek = db.prepare('SELECT * FROM activities WHERE user_id = ? AND start_time >= ? AND start_time < ?')
      .all(userId, lastWeekStart, weekStart);
    const runs = thisWeek.filter((a) => a.sport === 'run');
    const lastRuns = lastWeek.filter((a) => a.sport === 'run');
    const sum = (arr, k) => arr.reduce((s, a) => s + (a[k] || 0), 0);
    const km = sum(runs, 'distance_m') / 1000;
    const lastKm = sum(lastRuns, 'distance_m') / 1000;

    // 心率区间分布（强度构成）
    const zones = hrZones(profile.resting_hr, profile.max_hr);
    const sec = [0, 0, 0, 0, 0];
    for (const a of runs) {
      if (!a.avg_hr) continue;
      let idx = zones.findIndex((z) => a.avg_hr >= z.hrLo && a.avg_hr <= z.hrHi);
      if (idx === -1) idx = a.avg_hr < zones[0].hrLo ? 0 : 4;
      sec[idx] += a.duration_sec;
    }
    const totalSec = sec.reduce((s, x) => s + x, 0) || 1;
    const easyPct = Math.round(((sec[0] + sec[1]) / totalSec) * 1000) / 10;
    const hardPct = Math.round(((sec[2] + sec[3] + sec[4]) / totalSec) * 1000) / 10;

    // 课表完成率
    const plan = db.prepare("SELECT * FROM training_plans WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1").get(userId);
    let planCompletion = null;
    if (plan) {
      const w = db.prepare(`SELECT status, COUNT(*) c FROM plan_workouts
        WHERE plan_id = ? AND date >= ? AND workout_type != 'REST' GROUP BY status`).all(plan.id, new Date(weekStart).toISOString().slice(0, 10));
      const done = w.find((r) => r.status === 'done')?.c || 0;
      const total = w.reduce((s, r) => s + r.c, 0);
      planCompletion = { done, total, rate: total ? Math.round((done / total) * 100) : 0 };
    }

    // 周建议
    const tips = [];
    const kmDeltaPct = lastKm > 0 ? Math.round(((km - lastKm) / lastKm) * 100) : null;
    if (kmDeltaPct != null && kmDeltaPct > 30) tips.push(`跑量环比 +${kmDeltaPct}%，增幅偏大，注意伤病风险（建议周增幅 ≤10–20%）`);
    if (hardPct > 30) tips.push(`中高强度占比 ${hardPct}%，超过 80/20 原则建议，下周多安排轻松跑`);
    if (easyPct >= 75) tips.push(`低强度占比 ${easyPct}%，强度结构健康，符合 80/20 原则`);
    if (planCompletion && planCompletion.rate < 60 && planCompletion.total > 0) tips.push(`课表完成率 ${planCompletion.rate}%，偏低，可适当降低计划强度或次数`);
    if (!runs.some((a) => a.distance_m >= 10000)) tips.push('本周尚无 10km 以上长距离，周末建议安排一次有氧长跑');
    if (!tips.length) tips.push('本周训练结构合理，保持节奏');

    return {
      weekStart,
      km: Math.round(km * 10) / 10,
      lastKm: Math.round(lastKm * 10) / 10,
      kmDeltaPct,
      count: runs.length,
      durationSec: sum(runs, 'duration_sec'),
      easyPct, hardPct,
      hrZones: zones.map((z, i) => ({ zone: z.zone, name: z.name, pct: Math.round((sec[i] / totalSec) * 1000) / 10 })),
      planCompletion,
      tips,
    };
  });

  // VDOT 能力趋势：按周取该周最佳跑步表现反推 VDOT，追踪能力变化
  router.get('/stats/vdot-trend', async (req, res, ctx) => {
    const weeks = Math.min(26, Math.max(4, Number(ctx.query.weeks) || 12));
    const since = mondayOfWeek(Date.now()) - (weeks - 1) * 7 * 86400000;
    const rows = db.prepare(`SELECT id, distance_m, duration_sec, start_time FROM activities
      WHERE user_id = ? AND sport = 'run' AND distance_m >= 3000 AND start_time >= ?
      ORDER BY start_time`).all(ctx.user.id, since);
    const buckets = new Map();
    for (const a of rows) {
      const wk = mondayOfWeek(a.start_time);
      const v = vdotFromRace(a.distance_m, a.duration_sec);
      const cur = buckets.get(wk);
      if (!cur || v > cur.vdot) {
        buckets.set(wk, { weekStart: wk, vdot: Math.round(v * 10) / 10, activityId: a.id });
      }
    }
    return {
      items: [...buckets.values()].sort((a, b) => a.weekStart - b.weekStart),
    };
  });

  // 心率区间时间分布（按 avg_hr 归属区间聚合时长；有 streams 时按样本）
  router.get('/stats/hr-distribution', async (req, res, ctx) => {
    const userId = ctx.user.id;
    const profile = getProfile(db, userId) || {};
    const zones = hrZones(profile.resting_hr, profile.max_hr);
    const conds = ['user_id = ?', 'avg_hr IS NOT NULL'];
    const args = [userId];
    if (ctx.query.from) { conds.push('start_time >= ?'); args.push(Number(ctx.query.from)); }
    if (ctx.query.to) { conds.push('start_time <= ?'); args.push(Number(ctx.query.to)); }
    const rows = db.prepare(`SELECT * FROM activities WHERE ${conds.join(' AND ')}`).all(...args);

    const seconds = [0, 0, 0, 0, 0];
    for (const a of rows) {
      let idx = zones.findIndex((z) => a.avg_hr >= z.hrLo && a.avg_hr <= z.hrHi);
      if (idx === -1) idx = a.avg_hr < zones[0].hrLo ? 0 : 4;
      seconds[idx] += a.duration_sec;
    }
    const total = seconds.reduce((s, x) => s + x, 0);
    return {
      from: ctx.query.from ? Number(ctx.query.from) : null,
      to: ctx.query.to ? Number(ctx.query.to) : null,
      totalSec: total,
      zones: zones.map((z, i) => ({
        zone: z.zone, name: z.name, hrLo: z.hrLo, hrHi: z.hrHi,
        seconds: seconds[i],
        pct: total ? Math.round((seconds[i] / total) * 1000) / 10 : 0,
      })),
    };
  });
}

module.exports = { register, trimp, fitnessLoad };
