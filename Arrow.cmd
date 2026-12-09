@echo off
chcp 65001 >nul
cd /d "%~dp0app"

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed.
  pause
  exit /b 1
)

netstat -ano | findstr ":4930" | findstr "LISTENING" >nul
if errorlevel 1 start "Tongzhou" /min cmd /c "cd /d \"%~dp0app\" && node server.mjs"

timeout /t 2 /nobreak >nul
start "" "http://localhost:4930"
exit /b 0
