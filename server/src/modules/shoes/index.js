'use strict';
// 跑鞋模块：装备 CRUD + 按启用时间段自动累计跑步里程 + 寿命预警
const { errors } = require('../../lib/http');
const { uuid } = require('../auth');

// 里程归属：每双鞋负责 [启用日, 下一双启用日) 时间段的跑步里程；最后一双负责至今
function shoeMileage(db, userId) {
  const shoes = db.prepare('SELECT * FROM shoes WHERE user_id = ? ORDER BY start_date').all(userId);
  return shoes.map((s, i) => {
    const from = new Date(`${s.start_date}T00:00:00`).getTime();
    const to = i + 1 < shoes.length ? new Date(`${shoes[i + 1].start_date}T00:00:00`).getTime() : Date.now() + 86400000;
    const row = db.prepare(`SELECT SUM(distance_m) AS d FROM activities
      WHERE user_id = ? AND sport = 'run' AND start_time >= ? AND start_time < ?`).get(userId, from, to);
    const km = Math.round(((row.d || 0) / 1000) * 10) / 10;
    const pct = Math.min(100, Math.round((km / s.target_km) * 100));
    return {
      id: s.id, name: s.name, brand: s.brand, startDate: s.start_date,
      targetKm: s.target_km, retired: !!s.retired, mileageKm: km, pct,
      status: km >= s.target_km ? 'replace' : pct >= 80 ? 'warning' : 'ok',
    };
  });
}

function register(router, { db }) {
  router.get('/shoes', async (req, res, ctx) => ({ items: shoeMileage(db, ctx.user.id) }));

  router.post('/shoes', async (req, res, ctx) => {
    const b = ctx.body || {};
    if (!b.name || !b.startDate) throw errors.badRequest('name / startDate 必填');
    const id = uuid();
    db.prepare(`INSERT INTO shoes (id, user_id, name, brand, start_date, target_km, created_at)
      VALUES (?,?,?,?,?,?,?)`)
      .run(id, ctx.user.id, b.name, b.brand || null, b.startDate, Number(b.targetKm) || 800, Date.now());
    return { shoe: shoeMileage(db, ctx.user.id).find((s) => s.id === id) };
  });

  router.delete('/shoes/:id', async (req, res, ctx) => {
    const r = db.prepare('DELETE FROM shoes WHERE id = ? AND user_id = ?').run(ctx.params.id, ctx.user.id);
    if (r.changes === 0) throw errors.notFound('跑鞋不存在');
    return { ok: true };
  });
}

module.exports = { register, shoeMileage };
