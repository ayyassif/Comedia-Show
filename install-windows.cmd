@echo off
rem Double-click this file to install or update the standup bot.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1" %*
echo.
pause
