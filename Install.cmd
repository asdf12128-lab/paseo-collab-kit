@echo off
rem Installs Paseo and the collab room setup. Double-click this file.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" %*
echo.
pause
