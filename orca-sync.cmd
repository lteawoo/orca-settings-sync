@echo off
rem Run from a source checkout (no build needed on Node 22.18+).
node --disable-warning=ExperimentalWarning "%~dp0src\cli\main.ts" %*
exit /b %ERRORLEVEL%
