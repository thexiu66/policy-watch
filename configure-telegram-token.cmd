@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\configure-telegram-token.ps1"
if errorlevel 1 (
  echo.
  echo Telegram token was not saved.
  pause
  exit /b 1
)
pause
