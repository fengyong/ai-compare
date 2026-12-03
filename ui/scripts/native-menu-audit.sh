#!/bin/bash
# 原生菜单层验证：枚举 macOS 原生菜单全部项 + enabled 状态，并逐项点击观察应用是否存活
set -u
APP="/Applications/ai-compare.app"

echo "=== 启动应用 ==="
open -a "$APP"
sleep 6

echo "=== 进程检查 ==="
pgrep -fl "ai-compare" | head -5

echo "=== 菜单栏顶级项 ==="
osascript -e 'tell application "System Events" to tell process "ai-compare-ui" to get name of every menu bar item of menu bar 1' 2>&1

echo
echo "=== 逐子菜单枚举（名称 + enabled） ==="
for idx in 1 2 3 4 5 6 7 8 9 10 11; do
  out=$(osascript <<EOF 2>&1
tell application "System Events"
  tell process "ai-compare-ui"
    set mb to menu bar item $idx of menu bar 1
    set mName to name of mb
    set res to "=== [" & mName & "] ===" & linefeed
    try
      set mi to menu 1 of mb
      repeat with i from 1 to (count of menu items of mi)
        set itm to menu item i of mi
        set nm to name of itm
        if nm is "missing value" then set nm to "-"
        set res to res & nm & " | enabled=" & ((enabled of itm) as string) & linefeed
      end repeat
    end try
    return res
  end tell
end tell
EOF
)
  echo "$out"
done
