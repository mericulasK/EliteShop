@echo off
echo Quick Starting EliteShop (Already Built)...
cd /d "%~dp0"

call pm2 start ecosystem.config.cjs --env production
if %errorlevel% neq 0 (
    echo FAILED TO START! Try running start-production.bat instead.
    pause
    exit /b 1
)

echo EliteShop is running on http://localhost:3001
echo Use 'pm2 status' to check status
pause
