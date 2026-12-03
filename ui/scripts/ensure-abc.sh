#!/bin/bash
# 确保系统输入源为 ABC（中文输入法会吞掉/篡改合成按键）
ensure_abc() {
  local cur
  cur=$(defaults read com.apple.HIToolbox AppleSelectedInputSources 2>/dev/null)
  if ! echo "$cur" | grep -q 'KeyboardLayout Name" = ABC'; then
    osascript -e 'tell application "System Events" to key code 49 using {control down}' 2>/dev/null
    sleep 0.8
  fi
}
ensure_abc
