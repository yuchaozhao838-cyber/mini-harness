@echo off
chcp 65001 > nul
setlocal enabledelayedexpansion
cd /d "%~dp0"
title mini-harness 桌面版（调试启动）

set "LOG=%~dp0desktop-start.log"
echo ===== %DATE% %TIME% ===== > "%LOG%"

if not exist ".env" (
  echo [提示] 没找到 .env —— 界面能开，但发消息会报「还没配置 API key」。
  echo        需要真模型：复制 .env.example 为 .env，填 DEEPSEEK_API_KEY=sk-xxx
  echo.
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo [错误] 没找到 Electron 运行时：node_modules\electron\dist\electron.exe
  echo        先跑一次：npm install
  echo        再跑：npm run desktop
  echo.
  echo 临时替代方案（不需要 Electron，直接用 Edge 开窗口）：
  echo    start-ui.cmd
  pause
  exit /b 1
)

echo 正在启动桌面版……如果窗口没出现，这个窗口里会显示原因。
echo 日志同时写到：%LOG%
echo.

set ELECTRON_ENABLE_LOGGING=1
set MINI_HARNESS_DEBUG=1
set ELECTRON_RUN_AS_NODE=
"node_modules\electron\dist\electron.exe" . --no-sandbox 2>&1 | powershell -NoProfile -Command "$input | Tee-Object -FilePath '%LOG%' -Append"
set "CODE=%ERRORLEVEL%"

echo.
echo 退出码：!CODE!
if not "!CODE!"=="0" (
  echo.
  echo Electron 起不来。请把这个窗口的截图或 desktop-start.log 发给作者。
  echo 另外：%%APPDATA%%\mini-harness\desktop.log 里是外壳自己写的启动日志。
  echo.
  echo 现在就能用的替代方案：
  echo    start-ui.cmd    （用 Edge 开一个独立窗口，不需要 Electron）
)
pause
