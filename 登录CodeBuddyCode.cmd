@echo off
chcp 65001 >nul
title CodeBuddy Code Login
cd /d "%~dp0"
echo.
echo Step 1: Type /login and finish sign-in with WeChat, iOA or GitHub.
echo Step 2: Close this window, then send a message in Tongzhou again.
echo.
"C:\Users\hzy\.workbuddy\binaries\node\versions\22.23.4-6\node.exe" "%~dp0tools\codebuddy-probe\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy"
pause
