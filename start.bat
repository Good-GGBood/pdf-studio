@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PDF Studio

if not exist "node_modules\vite" (
  echo [1/2] 首次运行，正在安装依赖...
  call npm ci --no-audit --no-fund
  if errorlevel 1 (
    echo 依赖安装失败，请检查网络后重试。
    pause
    exit /b 1
  )
)

echo [2/2] 启动本地服务 http://127.0.0.1:5178/tools/pdf-studio/
start "" cmd /c "timeout /t 3 >nul & start http://127.0.0.1:5178/tools/pdf-studio/"
call npx vite --host 127.0.0.1 --port 5178 --strictPort

echo.
echo 服务已退出。
pause
