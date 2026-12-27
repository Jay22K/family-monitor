@echo off
cd /d "%~dp0server"
node --disable-warning=ExperimentalWarning server.js
pause
