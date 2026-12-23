@echo off
chcp 65001 >nul
title chat-soul-bridge - 可视化配置台
cd /d "%~dp0"
echo Starting chat-soul-bridge Config UI...
node scripts/config-ui.mjs %*
pause
