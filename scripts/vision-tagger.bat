@echo off
chcp 65001 >nul
setlocal
if "%~1"=="" (
  echo 用法：把【图片文件】或【表情包文件夹】直接拖到本脚本图标上即可开始安全识图（只生成清单，不改原文件名）！
  echo.
  echo 命令行进阶用法：
  echo   node "%~dp0vision-tagger.mjs" "你的表情包目录" --limit 5
  echo   node "%~dp0vision-tagger.mjs" "你的表情包目录" --rename --dry-run
  echo   node "%~dp0vision-tagger.mjs" "你的表情包目录" --rename
  echo   node "%~dp0vision-tagger.mjs" "你的表情包目录" --undo-rename
  echo.
  pause
  exit /b 0
)
node "%~dp0vision-tagger.mjs" "%~1"
echo.
pause
