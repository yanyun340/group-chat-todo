@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title 话里有事 · 群聊自动长截屏伴侣
echo.
echo ==================================================
echo   话里有事 · 群聊自动长截屏伴侣（纯原生零依赖）
echo ==================================================
echo.
echo 说明：不碰微信/QQ数据库，仅通过框选区域自动滚屏截帧。
echo       若本机 http://127.0.0.1:3000 已启动，将直推入库；
echo       否则自动拼接长图并复制到剪贴板，去网页 Ctrl+V 即可。
echo.
set "DIR=up"
set "DIR_IN="
set /p "DIR_IN=滚屏方向 [直接回车=向上翻历史 / 输入 d=向下滚]: "
if /i "!DIR_IN!"=="d" set "DIR=down"

set "PAGES=6"
set "PAGES_IN="
set /p "PAGES_IN=最大抓取页数 [直接回车默认 6 页，范围 1-12]: "
if not "!PAGES_IN!"=="" (
  echo(!PAGES_IN!| findstr /r "^[0-9][0-9]*$" >nul
  if !errorlevel! equ 0 (
    set /a "PAGES=!PAGES_IN!"
    if !PAGES! lss 1 set "PAGES=1"
    if !PAGES! gtr 12 set "PAGES=12"
  ) else (
    echo 输入不是有效数字，已回退默认 6 页。
  )
)

echo.
echo 请在弹出的遮罩上拖拽框选群聊消息区（按 Esc 可随时取消/停止）...
powershell -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0scripts\scroll-capture.ps1" -Direction !DIR! -MaxPages !PAGES!
echo.
pause
