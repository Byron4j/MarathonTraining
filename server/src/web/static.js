'use strict';
// Flutter Web 静态托管：将 app/build/web 挂载到根路径（默认界面为 Flutter App）。
// 轻量 dashboard 保留在 /dashboard.html；API 与系统路径仍走 Router。
const fs = require('node:fs');
const path = require('node:path');

const WEB_ROOT = path.resolve(__dirname, '../../../app/build/web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.otf': 'font/otf', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

// 这些路径不走静态托管（交给 Router：API、系统、轻量 dashboard）
const ROUTER_PREFIXES = ['/api/', '/health', '/dashboard.html', '/sync/'];

function available() {
  return fs.existsSync(path.join(WEB_ROOT, 'index.html'));
}

function send(res, status, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(status, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  res.end(fs.readFileSync(filePath));
}

// 返回 true=已处理；false=应交给 Router
function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (!available()) return false;
  const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (ROUTER_PREFIXES.some((p) => pathname.startsWith(p))) return false;
  if (pathname === '/favicon.ico') return false;

  // 防目录穿越：规范化后必须仍在 WEB_ROOT 内
  const filePath = path.normalize(path.join(WEB_ROOT, pathname));
  if (!filePath.startsWith(WEB_ROOT)) return false;

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    send(res, 200, filePath);
    return true;
  }
  // SPA fallback：无扩展名的前端路由一律回退 index.html
  if (!path.extname(pathname)) {
    send(res, 200, path.join(WEB_ROOT, 'index.html'));
    return true;
  }
  return false;
}

module.exports = { serveStatic, available };
