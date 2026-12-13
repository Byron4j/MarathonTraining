'use strict';
// 入口：加载配置、建库、启动 HTTP（docs/01-系统架构设计.md 第 3/6 节）
// 启动：node server/src/index.js（默认 :8080，DB 文件 server/data/app.db，自动建目录）
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { openDatabase } = require('./db/connection');
const { Router, errors } = require('./lib/http');
const jwt = require('./lib/jwt');

const authModule = require('./modules/auth');
const profileModule = require('./modules/profile');
const activitiesModule = require('./modules/activities');
const syncModule = require('./modules/sync');
const { startScheduler } = require('./modules/sync/scheduler');
const { serveStatic } = require('./web/static');
const plansModule = require('./modules/plans');
const metricsModule = require('./modules/metrics');
const shoesModule = require('./modules/shoes');
const statsModule = require('./modules/stats');

// 免认证路径（其余全部需 Bearer token）
const PUBLIC_PATHS = new Set([
  'GET /health',
  'GET /api/v1/health',
  'GET /',
  'GET /dashboard.html',
  'GET /favicon.ico',
  'POST /api/v1/auth/register',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/refresh',
  'GET /api/v1/sync/callback/coros',
]);

function createApp(options = {}) {
  const cfg = { ...config, ...options };
  const db = options.db || openDatabase(cfg.dbPath);
  const router = new Router();
  const deps = { db, config: cfg };

  // CORS 预检
  router.use(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      });
      res.end();
    }
  });

  // 认证中间件：Bearer JWT → ctx.user；所有查询按 user_id 隔离
  router.use(async (req, res, ctx) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (PUBLIC_PATHS.has(`${req.method} ${pathname}`)) return;
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) throw errors.unauthorized('缺少 Authorization: Bearer 令牌');
    let payload;
    try {
      payload = jwt.verify(header.slice(7), cfg.jwtSecret);
    } catch (err) {
      if (err.code === 'TOKEN_EXPIRED') throw errors.tokenExpired(err.message);
      throw errors.unauthorized(err.message || '令牌无效');
    }
    const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(payload.sub);
    if (!user) throw errors.unauthorized('用户不存在');
    ctx.user = user;
  });

  // 系统
  const health = async () => ({ status: 'ok', version: cfg.version });
  router.get('/health', health);
  router.get(`${cfg.apiBase}/health`, health);

  // Web Dashboard（零依赖单页，浏览器直接打开 http://localhost:8080/）
  const serveDashboard = async (req, res) => {
    const html = fs.readFileSync(path.join(__dirname, 'web', 'dashboard.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  };
  router.get('/', serveDashboard);
  router.get('/dashboard.html', serveDashboard);
  router.get('/favicon.ico', async (req, res) => { res.writeHead(204); res.end(); });

  // 业务模块（统一挂在 /api/v1 下）
  const api = new Router();
  // 复用同一中间件链：直接把子路由注册到主 router，路径加前缀
  for (const mod of [authModule, profileModule, activitiesModule, syncModule, plansModule, metricsModule, shoesModule, statsModule]) {
    mod.register({
      get: (p, h) => router.get(`${cfg.apiBase}${p}`, h),
      post: (p, h) => router.post(`${cfg.apiBase}${p}`, h),
      put: (p, h) => router.put(`${cfg.apiBase}${p}`, h),
      delete: (p, h) => router.delete(`${cfg.apiBase}${p}`, h),
    }, deps);
  }

  return { router, db, config: cfg };
}

function createServer(options = {}) {
  const app = createApp(options);
  // 静态托管优先：Flutter App（app/build/web 存在时）挂在根路径；
  // 未构建 Flutter 时 / 回退为轻量 dashboard（由 Router 提供）
  const server = http.createServer((req, res) => {
    if (serveStatic(req, res)) return;
    app.router.handler()(req, res);
  });
  // 定时自动同步（默认开启，SYNC_SCHEDULER_ENABLED=false 或 options 关闭；测试时不启动）
  let scheduler = null;
  if (options.scheduler !== false && app.config.syncScheduler && app.config.syncScheduler.enabled) {
    scheduler = startScheduler(app.db, app.config, options.schedulerOptions || {});
  }
  return { server, scheduler, ...app };
}

if (require.main === module) {
  const { server, config: cfg } = createServer();
  server.listen(cfg.port, () => {
    console.log(`[server] 马拉松训练后端已启动: http://localhost:${cfg.port}${cfg.apiBase} (db: ${cfg.dbPath})`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => server.close(() => process.exit(0)));
  }
}

module.exports = { createServer, createApp };
