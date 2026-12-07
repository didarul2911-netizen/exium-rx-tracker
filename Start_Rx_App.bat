@echo off
title Exium Rx Tracker Server
cd /d "%~dp0"
echo ========================================================
echo   Exium Rx Tracker - Webapp ^& Mobile PWA Server
echo ========================================================
echo.
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /C:"IPv4 Address"') do (
    for /f "tokens=1" %%b in ("%%a") do echo   Mobile Wi-Fi URL : http://%%b:8090
)
echo   Local Desktop URL: http://localhost:8090
echo.
start "" "http://localhost:8090"
python app.py
pause
