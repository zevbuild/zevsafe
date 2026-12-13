@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0history.ps1" %*
exit /b %ERRORLEVEL%
