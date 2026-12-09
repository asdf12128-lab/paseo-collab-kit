@echo off
rem Signs Claude Code in again (opens the browser). Use it when agents report "Failed to authenticate".
powershell -NoProfile -ExecutionPolicy Bypass -Command ". '%~dp0env.ps1'; claude auth login"
pause
