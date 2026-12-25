@echo off
rem Neueste Version holen und bauen
cd /d "%~dp0"
git pull
call mvnw.cmd -DskipTests package
pause
