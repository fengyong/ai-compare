#!/bin/bash
# 真机验收：冷启动后首个引擎动作 = 「文本编辑」，必须能正常打开。
#
# 回归背景（2026-12 命令审计）：引擎是首个 RPC 才惰性连接的 → 能力位在
# 「开标签」时还是 null（按旧引擎语义双开），视图挂载后读到 true（单开），
# 同一句柄两次打开参数不同 → 引擎 411「会话已存在且打开参数不同」，
# 文本编辑视图一片空白。修复后本脚本应输出「打开文件失败」为空。
#
# 前置：/Applications/ai-compare.app 为最新构建；系统输入源需为 ABC
#（中文输入法会篡改合成按键，见 ensure-abc.sh）。
set -u
bash "$(dirname "$0")/ensure-abc.sh"
pkill -f "ai-compare-ui" 2>/dev/null
sleep 1
open -a /Applications/ai-compare.app
sleep 5

osascript <<'EOF'
tell application "System Events"
  tell process "ai-compare-ui"
    set frontmost to true
    delay 0.6
    set elems to {}
    set bFill to missing value
    set bEdit to missing value
    set targetField to missing value
    repeat 8 times
      set elems to entire contents of window 1
      set bFill to missing value
      set bEdit to missing value
      set targetField to missing value
      repeat with e in elems
        try
          set r to role of e
          if r is "AXButton" then
            set nm to name of e
            if nm is not "missing value" then
              if nm contains "填充示例路径" then set bFill to e
              if nm contains "文本编辑" then set bEdit to e
            end if
          else if r is "AXTextField" then
            if targetField is missing value then set targetField to e
          end if
        end try
      end repeat
      if bFill is not missing value and bEdit is not missing value and targetField is not missing value then exit repeat
      delay 1
    end repeat
    if bFill is missing value then return "NO 填充示例路径"
    if bEdit is missing value then return "NO 文本编辑"
    if targetField is missing value then return "NO TEXTFIELD"
    perform action "AXPress" of bFill
    delay 3
    perform action "AXPress" of targetField
    delay 0.4
    keystroke "a" using {command down}
    delay 0.2
    -- 空格用 key code 49 单独发
    keystroke "/Users/ola/Library/Application"
    key code 49
    keystroke "Support/ai-compare/demo/project-v1/README.md"
    delay 1.2
    set out to ""
    set elems2 to entire contents of window 1
    repeat with e in elems2
      try
        if (role of e) is "AXTextField" then
          set out to out & "field=[" & (value of e) & "]" & linefeed
        end if
      end try
    end repeat
    perform action "AXPress" of bEdit
    return out & "clicked 文本编辑"
  end tell
end tell
EOF
sleep 5
echo "=== 结果 ==="
osascript <<'EOF'
tell application "System Events"
  tell process "ai-compare-ui"
    set out to ""
    set elems2 to entire contents of window 1
    repeat with e in elems2
      try
        if (role of e) is "AXStaticText" then
          set v to value of e
          if v contains "失败" or v contains "已保存" or v contains "引擎" or v contains "engine" or v contains "未保存" or v contains "个字符" then set out to out & v & " ⏎ "
        end if
      end try
    end repeat
    return out
  end tell
end tell
EOF
screencapture -x -o /tmp/cmd-audit/real-edit7.png
sips -c 1600 2560 --cropOffset 310 1280 /tmp/cmd-audit/real-edit7.png --out /tmp/cmd-audit/real-edit7-crop.png >/dev/null 2>&1
