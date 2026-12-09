@echo off
rem Starts the Paseo daemon of this install without the app window and opens its web page.
powershell -NoProfile -ExecutionPolicy Bypass -Command ". '%~dp0env.ps1'; paseo daemon start --home $env:PASEO_HOME --timeout 120; Start-Process 'http://127.0.0.1:6769/'"
pause
