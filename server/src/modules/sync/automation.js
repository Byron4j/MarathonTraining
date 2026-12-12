'use strict';
// 同步后自动化：新活动入库后驱动三件事（方案 2 核心）
// 1) 按日期+距离匹配 active 计划的 pending 课表 → 自动标记 done 并关联活动
// 2) 由近 28 天真实跑步量刷新 profiles.weekly_km（下次生成计划即使用真实跑量）
// 3) 对每个 active 计划执行自适应重算（近 2 周完成率 → 调整未来课表）
const { adaptPlan } = require('../plans');

const RUN_WORKOUT_TYPES = new Set(['E', 'M', 'T', 'I', 'R', 'L', 'RECOVERY', 'RACE']);
const QUALITY_TYPES = new Set(['T', 'I', 'M']);
const DONE_DISTANCE_RATIO = 0.6; // 活动距离 ≥ 目标 60% 即视为完成（容忍热身冷身/提前停表）
const CALIBRATION_MIN_SAMPLES = 2; // 至少 2 次质量课样本才校准，避免单次偶然过度拟合

function localDateStr(ts) {
  const d = new Date(Number(ts));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function autoMarkWorkouts(db, userId) {
  const plans = db.prepare("SELECT id FROM training_plans WHERE user_id = ? AND status = 'active'").all(userId);
  let marked = 0;
  for (const plan of plans) {
    const pending = db.prepare(`SELECT * FROM plan_workouts WHERE plan_id = ? AND status = 'pending'`)
      .all(plan.id)
      .filter((w) => RUN_WORKOUT_TYPES.has(w.workout_type));
    if (!pending.length) continue;
    const byDate = new Map();
    for (const w of pending) {
      if (!byDate.has(w.date)) byDate.set(w.date, []);
      byDate.get(w.date).push(w);
    }
    const dates = [...byDate.keys()];
    if (!dates.length) continue;
    // 取课表日期范围内的跑步活动，按本地日期对齐（用户与服务器同为 CST）
    const activities = db.prepare(`SELECT id, start_time, distance_m FROM activities
      WHERE user_id = ? AND sport = 'run'`).all(userId);
    for (const a of activities) {
      const day = localDateStr(a.start_time);
      const candidates = byDate.get(day);
      if (!candidates || !candidates.length) continue;
      // 当天多课时取目标距离与活动距离最接近的一课；一个活动只标记一课
      candidates.sort((x, y) => Math.abs((x.target_distance_m || 0) - a.distance_m)
        - Math.abs((y.target_distance_m || 0) - a.distance_m));
      const w = candidates[0];
      if (!w.target_distance_m || a.distance_m >= w.target_distance_m * DONE_DISTANCE_RATIO) {
        const r = db.prepare(`UPDATE plan_workouts SET status = 'done', activity_id = ?
          WHERE id = ? AND status = 'pending'`).run(a.id, w.id);
        if (r.changes > 0) {
          marked += 1;
          byDate.set(day, candidates.filter((c) => c.id !== w.id));
        }
      }
    }
  }
  return marked;
}

function updateWeeklyKm(db, userId) {
  const since = Date.now() - 28 * 86400000;
  const row = db.prepare(`SELECT SUM(distance_m) AS total FROM activities
    WHERE user_id = ? AND sport = 'run' AND start_time >= ?`).get(userId, since);
  const weeklyKm = Math.round(((row.total || 0) / 1000 / 4) * 10) / 10;
  db.prepare(`INSERT INTO profiles (user_id, weekly_km) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET weekly_km = excluded.weekly_km`).run(userId, weeklyKm);
  return weeklyKm;
}

function runAutomation(db, userId) {
  const marked = autoMarkWorkouts(db, userId);
  const weeklyKm = updateWeeklyKm(db, userId);
  const plans = db.prepare("SELECT * FROM training_plans WHERE user_id = ? AND status = 'active'").all(userId);
  const adaptations = plans.map((p) => ({ planId: p.id, ...adaptPlan(db, p) }));
  const calibrations = plans.map((p) => calibrateQualityPaces(db, p)).filter((c) => c.adjusted > 0);
  return { markedWorkouts: marked, weeklyKm, adaptations, calibrations };
}

// 针对性配速校准：比较近 14 天已完成质量课（T/I/M）的「实际配速+心率」与课表目标，
// 动态调整后续 pending 质量课的配速区间——
// 实际偏慢且心率高（顶不下来）→ 后续配速 +15s/km 降强度，保证课能高质量完成；
// 实际达标且心率轻松（还有余量）→ 后续配速 −10s/km 进阶；
// 样本不足或表现正常 → 不动。与 adaptPlan 的「完成率调量」互补，解决「配速是否合身」。
function calibrateQualityPaces(db, plan) {
  const since = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
  const rows = db.prepare(`SELECT w.workout_type, w.pace_min_sec, w.pace_max_sec, a.avg_pace_sec_per_km AS actualPace, a.avg_hr AS avgHr
    FROM plan_workouts w JOIN activities a ON a.id = w.activity_id
    WHERE w.plan_id = ? AND w.status = 'done' AND w.date >= ?
      AND w.workout_type IN ('T','I','M') AND a.avg_pace_sec_per_km IS NOT NULL`)
    .all(plan.id, since);
  const result = { adjusted: 0, direction: null, reason: null, samples: rows.length };
  if (rows.length < CALIBRATION_MIN_SAMPLES) return result;

  const today = new Date().toISOString().slice(0, 10);
  const upd = db.prepare(`UPDATE plan_workouts SET pace_min_sec = ?, pace_max_sec = ? WHERE id = ?`);
  const future = db.prepare(`SELECT id, workout_type, pace_min_sec, pace_max_sec FROM plan_workouts
    WHERE plan_id = ? AND date > ? AND status = 'pending' AND workout_type IN ('T','I','M')`)
    .all(plan.id, today);

  // 每次完成课的目标中值与实际差值；心率为简单平均
  let slowHard = 0;
  let fastEasy = 0;
  for (const r of rows) {
    const targetMid = ((r.pace_min_sec || 0) + (r.pace_max_sec || 0)) / 2;
    if (targetMid <= 0) continue;
    if (r.actualPace > (r.pace_max_sec || targetMid) + 15 && (r.avgHr || 0) >= 160) slowHard += 1;
    if (r.actualPace <= (r.pace_min_sec || targetMid) + 5 && (r.avgHr || 0) > 0 && (r.avgHr || 0) <= 155) fastEasy += 1;
  }

  let delta = 0;
  if (slowHard >= CALIBRATION_MIN_SAMPLES) {
    delta = 15;
    result.direction = 'slower';
    result.reason = `近 14 天 ${slowHard} 次质量课实际配速偏慢且心率 ≥160，后续质量课配速 +15s/km 降强度`;
  } else if (fastEasy >= CALIBRATION_MIN_SAMPLES) {
    delta = -10;
    result.direction = 'faster';
    result.reason = `近 14 天 ${fastEasy} 次质量课达标且心率 ≤155，后续质量课配速 −10s/km 进阶`;
  }
  if (delta !== 0) {
    for (const w of future) {
      if (!w.pace_min_sec || !w.pace_max_sec) continue;
      upd.run(Math.max(180, w.pace_min_sec + delta), Math.max(200, w.pace_max_sec + delta), w.id);
      result.adjusted += 1;
    }
  }
  return result;
}

module.exports = { runAutomation, autoMarkWorkouts, updateWeeklyKm, localDateStr, calibrateQualityPaces };
