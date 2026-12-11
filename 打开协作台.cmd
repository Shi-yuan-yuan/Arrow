@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem Front-end build is not committed any more: build it once if missing.
if not exist "app\public\index.html" (
  echo Front-end build not found, running npm run build ...
  where npm >nul 2>&1
  if errorlevel 1 (
    echo npm is not available. Open a terminal with Node.js and run: cd web ^&^& npm run build
    pause
    exit /b 1
  )
  pushd "%~dp0web"
  call npm run build
  if errorlevel 1 (
    echo Front-end build failed.
    popd
    pause
    exit /b 1
  )
  popd
)

start "" /wait "%~dp0Arrow.cmd"
