@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo 这台电脑还没装 Node.js，Arrow 跑不起来。
  echo 打开 https://nodejs.org 下载 LTS 版本装好，再双击本文件。
  echo.
  pause
  exit /b 1
)

node server.mjs --open
echo.
echo Arrow 已停止。关掉这个窗口即可。
pause
