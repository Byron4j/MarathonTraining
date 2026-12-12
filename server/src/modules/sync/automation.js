'use strict';
// 同步后自动化：新活动入库后驱动三件事（方案 2 核心）
// 1) 按日期+距离匹配 active 计划的 pending 课表 → 自动标记 done 并关联活动
// 2) 由近 28 天真实跑步量刷新 profiles.weekly_km（下次生成计划即使用真实跑量）
// 3) 对每个 active 计划执行自适应重算（近 2 周完成率 → 调整未来课表）
const { adaptPlan } = require('../plans');

const RUN_WORKOUT_TYPES = new Set(['E', 'M', 'T', 'I', 'R', 'L', 'RECOVERY', 'RACE']);
const DONE_DISTANCE_RATIO = 0.6; // 活动距离 ≥ 目标 60% 即视为完成（容忍热身冷身/提前停表）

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
  return { markedWorkouts: marked, weeklyKm, adaptations };
}

module.exports = { runAutomation, autoMarkWorkouts, updateWeeklyKm, localDateStr };
