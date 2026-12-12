'use strict';
// 佳明 Provider 与同步后自动化的单元测试（不依赖网络，全部本地构造数据）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const garmin = require('../src/modules/sync/providers/garmin');
const { autoMarkWorkouts, updateWeeklyKm, localDateStr, calibrateQualityPaces } = require('../src/modules/sync/automation');
const { startScheduler } = require('../src/modules/sync/scheduler');
const { openDatabase } = require('../src/db/connection');
const { uuid } = require('../src/modules/auth');

const RUN_SAMPLE = {
  activityId: 669325286,
  startTimeLocal: '2026-12-05 06:10:08',
  startTimeGMT: '2026-12-04 22:10:08',
  activityType: { typeKey: 'running' },
  distance: 10165.759765625,
  duration: 4142.12890625,
  elevationGain: 12,
  averageSpeed: 2.454,
  averageHR: 148,
  maxHR: 163,
  averageRunningCadenceInStepsPerMinute: 171.53,
  calories: 698,
};

test('normalize：跑步活动完整映射', () => {
  const a = garmin.normalize(RUN_SAMPLE);
  assert.equal(a.externalId, '669325286');
  assert.equal(a.sport, 'run');
  assert.equal(a.distanceM, 10166);
  assert.equal(a.durationSec, 4142);
  assert.equal(a.avgPaceSecPerKm, Math.round(1000 / 2.454));
  assert.equal(a.avgHr, 148);
  assert.equal(a.avgCadence, 172);
  // startTimeGMT 必须按 UTC 解析：2026-12-04T22:10:08Z
  assert.equal(a.startTime, Date.parse('2026-12-04T22:10:08Z'));
  // 本地（CST）日期应为 12/5 早晨
  assert.equal(localDateStr(a.startTime), '2026-12-05');
});

test('normalize：力量训练无距离归零，不产生 null 约束错误', () => {
  const a = garmin.normalize({
    activityId: 668952332,
    startTimeGMT: '2026-12-03 11:00:00',
    activityType: { typeKey: 'strength_training' },
    duration: 1380,
  });
  assert.equal(a.sport, 'strength');
  assert.equal(a.distanceM, 0);
  assert.equal(a.avgPaceSecPerKm, null);
});

test('normalize：startTimeGMT 缺失时回退 startTimeLocal', () => {
  const a = garmin.normalize({ activityId: 1, startTimeLocal: '2026-12-05 06:10:08', activityType: { typeKey: 'running' }, distance: 1000, duration: 400 });
  assert.ok(Number.isFinite(a.startTime));
});

function seedUser(db) {
  db.prepare("INSERT INTO users (id,email,password_hash,created_at,updated_at) VALUES ('u1','t@t.com','x',1,1)").run();
}

function insertRun(db, id, startTime, distanceM) {
  db.prepare(`INSERT INTO activities (id,user_id,provider,external_id,sport,start_time,duration_sec,distance_m,created_at)
    VALUES (?,?,?,?,?,?,?,?,1)`).run(id, 'u1', 'garmin', id, 'run', startTime, 3600, distanceM);
}

test('autoMarkWorkouts：按日期与 60% 距离阈值标记并关联活动', () => {
  const db = openDatabase(':memory:');
  seedUser(db);
  const planId = uuid();
  db.prepare(`INSERT INTO training_plans (id,user_id,name,race_type,start_date,weeks,sessions_per_week,status,created_at)
    VALUES (?,?,?,?,?,?,?,'active',1)`).run(planId, 'u1', 'p', 'half', '2026-12-07', 4, 5);
  const wid = uuid();
  db.prepare(`INSERT INTO plan_workouts (id,plan_id,date,week_no,day_of_week,workout_type,title,target_distance_m,status)
    VALUES (?,?,?,?,?,?,?,?,'pending')`).run(wid, planId, '2026-12-05', 1, 6, 'L', '长距离', 12000);
  // 12/5 本地早晨 6:10（UTC 12/4 22:10）的 10.2km 跑步：10.2/12 = 85% ≥ 60% → 标记
  insertRun(db, 'a1', Date.parse('2026-12-04T22:10:08Z'), 10166);  const marked = autoMarkWorkouts(db, 'u1');
  assert.equal(marked, 1);
  const w = db.prepare('SELECT status, activity_id FROM plan_workouts WHERE id = ?').get(wid);
  assert.equal(w.status, 'done');
  assert.equal(w.activity_id, 'a1');
  // 重复执行不重复标记
  assert.equal(autoMarkWorkouts(db, 'u1'), 0);
});

test('autoMarkWorkouts：距离不足 60% 不标记', () => {
  const db = openDatabase(':memory:');
  seedUser(db);
  const planId = uuid();
  db.prepare(`INSERT INTO training_plans (id,user_id,name,race_type,start_date,weeks,sessions_per_week,status,created_at)
    VALUES (?,?,?,?,?,?,?,'active',1)`).run(planId, 'u1', 'p', 'half', '2026-12-07', 4, 5);
  const wid = uuid();
  db.prepare(`INSERT INTO plan_workouts (id,plan_id,date,week_no,day_of_week,workout_type,title,target_distance_m,status)
    VALUES (?,?,?,?,?,?,?,?,'pending')`).run(wid, planId, '2026-12-05', 1, 6, 'L', '长距离', 12000);
  insertRun(db, 'a1', Date.parse('2026-12-04T22:10:08Z'), 3000); // 3km/12km = 25% < 60%  assert.equal(autoMarkWorkouts(db, 'u1'), 0);
  assert.equal(db.prepare('SELECT status FROM plan_workouts WHERE id = ?').get(wid).status, 'pending');
});

test('updateWeeklyKm：近 28 天跑量均值写入档案', () => {
  const db = openDatabase(':memory:');
  seedUser(db);
  insertRun(db, 'a1', Date.now() - 86400000, 10000);
  insertRun(db, 'a2', Date.now() - 2 * 86400000, 10000);
  const km = updateWeeklyKm(db, 'u1');
  assert.equal(km, 5); // 20km / 4 周
  assert.equal(db.prepare('SELECT weekly_km FROM profiles WHERE user_id = ?').get('u1').weekly_km, 5);
});

test('scheduler：无连接时启动/状态/停止安全', () => {
  const db = openDatabase(':memory:');
  const config = { syncScheduler: { enabled: true, intervalMin: 60 } };
  const s = startScheduler(db, config, { firstDelayMs: 60000 });
  assert.equal(s.status().enabled, true);
  assert.equal(s.status().intervalMin, 60);
  s.stop();
});

// 构造配速校准场景：plan + 已完成的 T 课（关联活动）+ 未来 pending T 课
function seedCalibration(db, { actualPace, avgHr, samples }) {
  seedUser(db);
  const planId = uuid();
  db.prepare(`INSERT INTO training_plans (id,user_id,name,race_type,start_date,weeks,sessions_per_week,status,created_at)
    VALUES (?,?,?,?,?,?,?,'active',1)`).run(planId, 'u1', 'p', 'half', '2026-12-07', 4, 5);
  const insW = db.prepare(`INSERT INTO plan_workouts (id,plan_id,date,week_no,day_of_week,workout_type,title,target_distance_m,pace_min_sec,pace_max_sec,status,activity_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (let i = 0; i < samples; i += 1) {
    const actId = `act-${i}`;
    db.prepare(`INSERT INTO activities (id,user_id,provider,external_id,sport,start_time,duration_sec,distance_m,avg_pace_sec_per_km,avg_hr,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,1)`).run(actId, 'u1', 'garmin', actId, 'run', Date.now() - (i + 1) * 86400000, 2400, 6000, actualPace, avgHr);
    const date = new Date(Date.now() - (i + 1) * 86400000).toISOString().slice(0, 10);
    insW.run(uuid(), planId, date, 1, 2, 'T', '节奏课', 6000, 355, 365, 'done', actId);
  }
  const futureDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const futureId = uuid();
  insW.run(futureId, planId, futureDate, 2, 2, 'T', '未来节奏课', 6000, 355, 365, 'pending', null);
  return { planId, futureId };
}

test('配速校准：样本不足 2 次不调整', () => {
  const db = openDatabase(':memory:');
  const { planId, futureId } = seedCalibration(db, { actualPace: 420, avgHr: 165, samples: 1 });
  const r = calibrateQualityPaces(db, db.prepare('SELECT * FROM training_plans WHERE id = ?').get(planId));
  assert.equal(r.adjusted, 0);
  assert.equal(db.prepare('SELECT pace_min_sec FROM plan_workouts WHERE id = ?').get(futureId).pace_min_sec, 355);
});

test('配速校准：偏慢且心率高 → 后续质量课 +15s/km', () => {
  const db = openDatabase(':memory:');
  const { planId, futureId } = seedCalibration(db, { actualPace: 420, avgHr: 165, samples: 2 });
  const r = calibrateQualityPaces(db, db.prepare('SELECT * FROM training_plans WHERE id = ?').get(planId));
  assert.equal(r.direction, 'slower');
  assert.equal(r.adjusted, 1);
  const w = db.prepare('SELECT pace_min_sec, pace_max_sec FROM plan_workouts WHERE id = ?').get(futureId);
  assert.equal(w.pace_min_sec, 370);
  assert.equal(w.pace_max_sec, 380);
});

test('配速校准：达标且心率轻松 → 后续质量课 −10s/km 进阶', () => {
  const db = openDatabase(':memory:');
  const { planId, futureId } = seedCalibration(db, { actualPace: 350, avgHr: 150, samples: 2 });
  const r = calibrateQualityPaces(db, db.prepare('SELECT * FROM training_plans WHERE id = ?').get(planId));
  assert.equal(r.direction, 'faster');
  const w = db.prepare('SELECT pace_min_sec, pace_max_sec FROM plan_workouts WHERE id = ?').get(futureId);
  assert.equal(w.pace_min_sec, 345);
  assert.equal(w.pace_max_sec, 355);
});

test('配速校准：表现正常（达标但心率偏高）→ 不调整', () => {
  const db = openDatabase(':memory:');
  const { planId, futureId } = seedCalibration(db, { actualPace: 350, avgHr: 170, samples: 2 });
  const r = calibrateQualityPaces(db, db.prepare('SELECT * FROM training_plans WHERE id = ?').get(planId));
  assert.equal(r.adjusted, 0);
  assert.equal(db.prepare('SELECT pace_min_sec FROM plan_workouts WHERE id = ?').get(futureId).pace_min_sec, 355);
});

test('mapLaps：分圈映射为统一结构', () => {
  const laps = garmin.mapLaps({ lapDTOs: [{ distance: 1000, duration: 417.3, averageHR: 128, averageSpeed: 2.396 }] });
  assert.equal(laps.length, 1);
  assert.equal(laps[0].distanceM, 1000);
  assert.equal(laps[0].durationSec, 417);
  assert.equal(laps[0].avgHr, 128);
  assert.equal(laps[0].avgPace, Math.round(1000 / 2.396));
});

test('mapStreams：按 metricDescriptors 对齐提取心率/配速/步频/海拔', () => {
  const details = {
    metricDescriptors: [{ key: 'directTimestamp' }, { key: 'directHeartRate' }, { key: 'directSpeed' }, { key: 'directRunCadence' }, { key: 'directElevation' }],
    activityDetailMetrics: [
      { metrics: [1796422208000, 120, 2.5, 171, 10] },
      { metrics: [1796422215000, 130, 2.4, 172, 11] },
      { metrics: [1796422222000, 140, 2.3, 173, 12] },
    ],
  };
  const s = garmin.mapStreams(details);
  assert.deepEqual(s.hr, [120, 130, 140]);
  assert.deepEqual(s.cadence, [171, 172, 173]);
  assert.deepEqual(s.alt, [10, 11, 12]);
  assert.equal(s.pace[0], Math.round(1000 / 2.5));
  assert.equal(s.sampleSec, 7); // 相邻时间戳差 7000ms
  assert.equal(garmin.mapStreams({}), null);
});
