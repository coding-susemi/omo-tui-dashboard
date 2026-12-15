@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo Error: Node.js ^>= 24 is required on PATH.
  exit /b 1
)
node "%~dp0install-mod.mjs" %*
exit /b %ERRORLEVEL%
