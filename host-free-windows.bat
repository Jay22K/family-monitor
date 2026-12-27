@echo off
cd /d "%~dp0cloudflare"
node deploy.mjs %*
pause
