# PaceForge · 马拉松训练平台

汇聚高驰 / 佳明 / 华为多平台数据，基于训练数据智能生成 5K / 10K / 半马 / 全马周期化训练计划的跨端应用。

## 仓库结构

```
├── docs/        # 完整方案文档（PRD / 架构 / 数据模型 / API / 算法 / 平台接入 / UI规范 / 路线图）
├── server/      # Node.js 后端（零依赖：node:http + node:sqlite，开箱即跑）
└── app/         # Flutter 客户端（iOS / Android / 平板 / 折叠屏自适应）
```

## 文档导航

| 文档 | 内容 |
|---|---|
| [00-PRD](docs/00-产品需求文档-PRD.md) | 产品定位、功能需求、验收标准 |
| [01-架构](docs/01-系统架构设计.md) | 总体架构、技术选型、目录结构 |
| [02-数据模型](docs/02-数据模型设计.md) | 表结构、统一活动模型、迁移策略 |
| [03-API](docs/03-API接口规范.md) | 全部 REST 端点与错误约定 |
| [04-算法](docs/04-训练计划算法.md) | VDOT、配速区间、周期化、自适应 |
| [05-平台接入](docs/05-第三方平台接入.md) | 高驰 OAuth、佳明自动同步、文件导入、华为预留 |
| [06-UI规范](docs/06-UI-UX设计规范.md) | 视觉系统、响应式断点、页面体验 |
| [07-路线图](docs/07-路线图与安全.md) | 迭代计划、生产化、安全合规 |
| [08-启动手册](docs/08-启动部署与操作手册.md) | **零基础启动指南**（三种方案 + FAQ） |

## 快速开始

> 📖 **零基础用户请直接阅读：[启动部署与操作手册](docs/08-启动部署与操作手册.md)**（三种启动方案：网页版 / Flutter App / 纯 API）

### 一键启动（macOS / Linux）

```bash
./start.sh          # 或双击 start.command，然后浏览器打开 http://localhost:8080/
```

### 后端（Node ≥ 22）

```bash
cd server
npm install              # 可选依赖（佳明同步），失败也不影响基本功能
node src/index.js        # http://localhost:8080（/ 为网页版界面，/api/v1 为接口）
node --test test/        # 测试
```

可选环境变量：`PORT` `DB_PATH` `JWT_SECRET` `TOKEN_SECRET` `COROS_CLIENT_ID` `COROS_CLIENT_SECRET` `COROS_REDIRECT_URI` `GARMIN_DOMAIN` `GARMIN_TOKEN_DIR` `SYNC_INTERVAL_MIN` `SYNC_SCHEDULER_ENABLED`

### 客户端（需 Flutter SDK 3.x）

```bash
cd app
flutter pub get
flutter run --dart-define=API_BASE=http://localhost:8080/api/v1
```

## 当前状态：v0.2

- ✅ 方案文档全套
- ✅ 后端：认证 / 档案 / 活动 / GPX 导入 / Mock 同步 / 高驰 OAuth 链路 / 计划引擎 / 统计
- ✅ **佳明自动同步**：本地 token 直连（garmin.cn/com），定时调度 + 课表自动标记 + 周跑量刷新 + 计划自适应重算
- ✅ 客户端：全页面源码（自适应三断点）
- ⏳ 华为官方 API：架构预留，下一迭代

### 佳明自动同步使用

```bash
# 1. 一次性授权（token 缓存 ~/.garmin-mcp/tokens，约半年有效）
GARMIN_DOMAIN=garmin.cn npx -y @duongtungls/garmin-mcp login

# 2. 安装可选依赖并启动
cd server && npm install && node src/index.js

# 3. 建立佳明连接后，每 60 分钟自动同步；新活动自动标记课表并重算计划
#    环境变量：SYNC_INTERVAL_MIN / SYNC_SCHEDULER_ENABLED / GARMIN_DOMAIN / GARMIN_TOKEN_DIR
```
