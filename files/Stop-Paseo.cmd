@echo off
rem Stops the Paseo daemon of this install. Agents can be resumed after the next start.
powershell -NoProfile -ExecutionPolicy Bypass -Command ". '%~dp0env.ps1'; paseo daemon stop --home $env:PASEO_HOME"
pause
