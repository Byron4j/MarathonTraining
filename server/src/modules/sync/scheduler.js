'use strict';
// 定时同步调度器：每 N 分钟对所有 garmin connected 连接执行增量同步。
// 新活动入库后的课表标记 / weekly_km 刷新 / 计划重算由 runSync 内部的 runAutomation 完成。
const { runSync } = require('./index');

function startScheduler(db, config, options = {}) {
  const intervalMin = options.intervalMin || (config.syncScheduler && config.syncScheduler.intervalMin) || 60;
  const firstDelayMs = options.firstDelayMs != null ? options.firstDelayMs : 20000;
  const running = new Set();
  let timer = null;
  let lastRunAt = null;

  async function tick() {
    const conns = db.prepare("SELECT * FROM sync_connections WHERE provider = 'garmin' AND status = 'connected'").all();
    for (const conn of conns) {
      if (running.has(conn.id)) continue; // 防重入：上次未完成则跳过本轮
      running.add(conn.id);
      try {
        const r = await runSync(db, config, conn);
        if (r.added > 0) {
          console.log(`[scheduler] 佳明同步 user=${conn.user_id} 新增 ${r.added} 条，已触发计划自动重算`);
        }
      } catch (err) {
        console.error(`[scheduler] 佳明同步失败 conn=${conn.id}: ${err.message}`);
      } finally {
        running.delete(conn.id);
      }
    }
    lastRunAt = Date.now();
  }

  const first = setTimeout(() => {
    tick().catch(() => {});
    timer = setInterval(() => tick().catch(() => {}), intervalMin * 60000);
    if (timer.unref) timer.unref();
  }, firstDelayMs);
  if (first.unref) first.unref();

  return {
    stop() {
      clearTimeout(first);
      if (timer) clearInterval(timer);
    },
    status() {
      return { enabled: true, intervalMin, lastRunAt, running: running.size };
    },
  };
}

module.exports = { startScheduler };
