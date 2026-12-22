@echo off
chcp 65001 >nul
set "TARGET=%~1"
if "%TARGET%"=="" set "TARGET=D:\Argentina02\argetina02 Dropbox\TeamG Store"
echo Extrayendo subtitulos SRT en: "%TARGET%"
node "%~dp0extract-subtitles.js" "%TARGET%"
echo.
pause
