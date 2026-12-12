#!/usr/bin/env bash
# PaceForge 一键启动脚本（macOS / Linux）
# 用法：终端执行 ./start.sh；macOS 也可直接双击 start.command
set -e
cd "$(dirname "$0")/server"

echo "======================================"
echo "  🏃 PaceForge 马拉松训练 · 一键启动"
echo "======================================"

# 1. 检查 Node.js（需要 v22+，内置 node:sqlite）
if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未检测到 Node.js"
  echo "   请先安装：https://nodejs.org/zh-cn （下载 LTS 版，双击安装即可）"
  echo "   或用 Homebrew：brew install node"
  exit 1
fi
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "❌ Node.js 版本过低：$(node -v)，需要 v22 或更高版本"
  exit 1
fi
echo "✅ Node.js $(node -v)"

# 2. 首次运行安装可选依赖（佳明同步用；失败也不影响网页版基本功能）
if [ ! -d node_modules ]; then
  echo "📦 首次运行，安装依赖（约 10 秒）…"
  npm install --no-audit --no-fund || echo "⚠️  依赖安装失败，网页版仍可启动，佳明同步不可用"
fi

# 3. 启动服务
PORT="${PORT:-8080}"
echo "🚀 启动中…"
echo "   启动完成后，用浏览器打开：http://localhost:${PORT}/"
echo "   登录账号：runner@paceforge.local  密码：Runner2026!"
echo "   停止服务：在此窗口按 Ctrl + C"
echo "--------------------------------------"
node src/index.js
