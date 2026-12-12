'use strict';
// 健康与训练指标模块：daily_metrics（每日）/ athlete_metrics（快照）的 upsert 与查询
const { errors } = require('../../lib/http');
const { getProfile } = require('../profile');
const { hrZones } = require('../plans/engine');

// 用佳明实测静息心率校准档案（估算值与实测往往不同，直接影响心率区间准确性）
function calibrateRestingHr(db, userId, dm) {
  if (!dm || !dm.restingHr) return false;
  const profile = getProfile(db, userId);
  if (!profile) return false;
  const hr = dm.restingHr;
  if (hr < 35 || hr > 80 || profile.resting_hr === hr) return false;
  const zones = hrZones(hr, profile.max_hr || 190);
  db.prepare('UPDATE profiles SET resting_hr = ?, hr_zones_json = ? WHERE user_id = ?')
    .run(hr, JSON.stringify(zones), userId);
  return true;
}

function upsertDailyMetrics(db, userId, m) {
  if (!m || !m.date) return;
  db.prepare(`INSERT INTO daily_metrics
    (user_id, date, sleep_seconds, sleep_score, hrv, hrv_status, resting_hr, stress_avg,
     body_battery_high, body_battery_low, spo2_avg, respiration, steps,
     training_readiness, readiness_level, vo2max, training_status, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id, date) DO UPDATE SET
      sleep_seconds=excluded.sleep_seconds, sleep_score=excluded.sleep_score,
      hrv=excluded.hrv, hrv_status=excluded.hrv_status, resting_hr=excluded.resting_hr,
      stress_avg=excluded.stress_avg, body_battery_high=excluded.body_battery_high,
      body_battery_low=excluded.body_battery_low, spo2_avg=excluded.spo2_avg,
      respiration=excluded.respiration, steps=excluded.steps,
      training_readiness=excluded.training_readiness, readiness_level=excluded.readiness_level,
      vo2max=excluded.vo2max, training_status=excluded.training_status, updated_at=excluded.updated_at`)
    .run(userId, m.date, m.sleepSeconds ?? null, m.sleepScore ?? null, m.hrv ?? null,
      m.hrvStatus ?? null, m.restingHr ?? null, m.stressAvg ?? null,
      m.bodyBatteryHigh ?? null, m.bodyBatteryLow ?? null, m.spo2Avg ?? null,
      m.respiration ?? null, m.steps ?? null, m.readinessScore ?? null,
      m.readinessLevel ?? null, m.vo2max ?? null, m.trainingStatus ?? null, Date.now());
}

function upsertAthleteMetrics(db, userId, m) {
  if (!m) return;
  db.prepare(`INSERT INTO athlete_metrics
    (user_id, vo2max, vo2max_date, lactate_hr, race_predictions_json, personal_records_json,
     fitness_age, endurance_score, hr_zones_json, devices_json, gear_json, profile_json, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET
      vo2max=excluded.vo2max, vo2max_date=excluded.vo2max_date, lactate_hr=excluded.lactate_hr,
      race_predictions_json=excluded.race_predictions_json, personal_records_json=excluded.personal_records_json,
      fitness_age=excluded.fitness_age, endurance_score=excluded.endurance_score,
      hr_zones_json=excluded.hr_zones_json, devices_json=excluded.devices_json,
      gear_json=excluded.gear_json, profile_json=excluded.profile_json, updated_at=excluded.updated_at`)
    .run(userId, m.vo2max ?? null, m.vo2maxDate ?? null, m.lactateHr ?? null,
      m.racePredictions ? JSON.stringify(m.racePredictions) : null,
      m.personalRecords ? JSON.stringify(m.personalRecords) : null,
      m.fitnessAge ?? null, m.enduranceScore ?? null,
      m.hrZones ? JSON.stringify(m.hrZones) : null,
      m.devices ? JSON.stringify(m.devices) : null,
      m.gear ? JSON.stringify(m.gear) : null,
      m.profile ? JSON.stringify(m.profile) : null, Date.now());
}

function dailyToCamel(r) {
  return {
    date: r.date, sleepSeconds: r.sleep_seconds, sleepScore: r.sleep_score,
    hrv: r.hrv, hrvStatus: r.hrv_status, restingHr: r.resting_hr, stressAvg: r.stress_avg,
    bodyBatteryHigh: r.body_battery_high, bodyBatteryLow: r.body_battery_low,
    spo2Avg: r.spo2_avg, respiration: r.respiration, steps: r.steps,
    readinessScore: r.training_readiness, readinessLevel: r.readiness_level,
    vo2max: r.vo2max, trainingStatus: r.training_status, updatedAt: r.updated_at,
  };
}

function register(router, { db }) {
  // 近 N 天每日指标（默认 30 天）
  router.get('/metrics/daily', async (req, res, ctx) => {
    const days = Math.min(90, Math.max(1, Number(ctx.query.days) || 30));
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const rows = db.prepare('SELECT * FROM daily_metrics WHERE user_id = ? AND date >= ? ORDER BY date DESC')
      .all(ctx.user.id, since);
    return { items: rows.map(dailyToCamel) };
  });

  // 运动员快照（VO2max、乳酸阈值、比赛预测、PR、设备、装备等）
  router.get('/metrics/athlete', async (req, res, ctx) => {
    const r = db.prepare('SELECT * FROM athlete_metrics WHERE user_id = ?').get(ctx.user.id);
    if (!r) return { metrics: null };
    return {
      metrics: {
        vo2max: r.vo2max, vo2maxDate: r.vo2max_date, lactateHr: r.lactate_hr,
        racePredictions: r.race_predictions_json ? JSON.parse(r.race_predictions_json) : null,
        personalRecords: r.personal_records_json ? JSON.parse(r.personal_records_json) : null,
        fitnessAge: r.fitness_age, enduranceScore: r.endurance_score,
        hrZones: r.hr_zones_json ? JSON.parse(r.hr_zones_json) : null,
        devices: r.devices_json ? JSON.parse(r.devices_json) : null,
        gear: r.gear_json ? JSON.parse(r.gear_json) : null,
        profile: r.profile_json ? JSON.parse(r.profile_json) : null,
        updatedAt: r.updated_at,
      },
    };
  });
}

module.exports = { register, upsertDailyMetrics, upsertAthleteMetrics, calibrateRestingHr };
