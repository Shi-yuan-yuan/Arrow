@echo off
chcp 65001 >nul
cd /d "%~dp0"
start "" /wait "%~dp0启动Arrow.cmd"
