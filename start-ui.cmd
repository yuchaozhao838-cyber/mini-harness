@echo off
chcp 65001 > nul
rem 双击启动 mini-harness 界面（不需要 Electron：本机服务 + Edge/Chrome 的 --app 窗口）
cd /d "%~dp0"
title mini-harness

where node >nul 2>&1
if errorlevel 1 (
  echo [错误] 没找到 node。装一个 Node 22.6+（https://nodejs.org）再试。
  echo        或者直接用安装版：dist\mini-harness-0.18.1-setup.exe
  pause
  exit /b 1
)

if not exist ".env" (
  echo [提示] 没找到 .env —— 界面能开，发消息会提示缺少 API key。
  echo        复制 .env.example 为 .env，填 DEEPSEEK_API_KEY=sk-xxx 即可。
  echo.
)

echo 正在启动（窗口几秒后出现，这个黑框关掉就会退出程序）...
node src/main.ts --ui --open
if errorlevel 1 (
  echo.
  echo 启动失败，上面是原因。按任意键关闭。
  pause
)
