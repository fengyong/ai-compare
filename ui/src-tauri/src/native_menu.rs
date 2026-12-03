use std::collections::HashMap;
use std::sync::Mutex;

use tauri::menu::{MenuBuilder, MenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, State, Wry};

#[derive(Default)]
pub struct NativeMenuState(pub Mutex<HashMap<String, MenuItem<Wry>>>);

fn item(
    app: &AppHandle,
    items: &mut HashMap<String, MenuItem<Wry>>,
    id: &str,
    text: &str,
    accelerator: Option<&str>,
) -> Result<MenuItem<Wry>, String> {
    let item = MenuItem::with_id(app, id, text, true, accelerator).map_err(|e| e.to_string())?;
    items.insert(id.to_string(), item.clone());
    Ok(item)
}

pub fn build_native_menu(app: &AppHandle) -> Result<(tauri::menu::Menu<Wry>, NativeMenuState), String> {
    let mut items = HashMap::new();

    let about = item(app, &mut items, "app.about", "关于 ai-compare", None)?;
    let settings = item(app, &mut items, "app.settings", "设置…", Some("CmdOrCtrl+K"))?;
    let formats = item(app, &mut items, "app.fileFormats", "文件格式…", None)?;
    let quit = item(app, &mut items, "app.quit", "退出 ai-compare", Some("CmdOrCtrl+Q"))?;
    let app_menu = SubmenuBuilder::new(app, "ai-compare")
        .item(&about)
        .item(&settings)
        .item(&formats)
        .separator()
        .item(&quit)
        .build()
        .map_err(|e| e.to_string())?;

    let new_tab = item(app, &mut items, "app.newTab", "新建标签页", Some("CmdOrCtrl+T"))?;
    let new_window = item(app, &mut items, "app.newWindow", "新建窗口", Some("CmdOrCtrl+N"))?;
    let save_session = item(app, &mut items, "session.save", "保存会话", Some("CmdOrCtrl+S"))?;
    let save_session_as = item(app, &mut items, "session.saveAs", "会话另存为…", Some("CmdOrCtrl+Alt+S"))?;
    let session_settings = item(app, &mut items, "session.settings", "会话设置…", None)?;
    let lock = item(app, &mut items, "session.lock", "锁定/解锁会话", Some("CmdOrCtrl+Alt+L"))?;
    let swap = item(app, &mut items, "session.swapSides", "交换左右路径", None)?;
    let report = item(app, &mut items, "app.report", "会话报告…", None)?;
    let session_menu = SubmenuBuilder::new(app, "会话")
        .item(&new_tab)
        .item(&new_window)
        .separator()
        .item(&save_session)
        .item(&save_session_as)
        .item(&session_settings)
        .item(&lock)
        .item(&swap)
        .separator()
        .item(&report)
        .build()
        .map_err(|e| e.to_string())?;

    let save_file = item(app, &mut items, "file.save", "保存文件", Some("CmdOrCtrl+Shift+S"))?;
    let save_file_as = item(app, &mut items, "file.saveAs", "另存文件为…", None)?;
    let file_menu = SubmenuBuilder::new(app, "文件")
        .item(&save_file)
        .item(&save_file_as)
        .build()
        .map_err(|e| e.to_string())?;

    let copy_left = item(app, &mut items, "text.copyToLeft", "复制到左侧", Some("CmdOrCtrl+L"))?;
    let copy_right = item(app, &mut items, "text.copyToRight", "复制到右侧", Some("CmdOrCtrl+R"))?;
    let compare_clip = item(app, &mut items, "text.compareWithClipboard", "与剪贴板比较", None)?;
    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .item(&copy_left)
        .item(&copy_right)
        .separator()
        .item(&compare_clip)
        .build()
        .map_err(|e| e.to_string())?;

    let folder_left = item(app, &mut items, "folder.copyToLeft", "复制到左侧", Some("CmdOrCtrl+L"))?;
    let folder_right = item(app, &mut items, "folder.copyToRight", "复制到右侧", Some("CmdOrCtrl+R"))?;
    let mark = item(app, &mut items, "folder.markSelection", "标记选择", Some("Space"))?;
    let action_menu = SubmenuBuilder::new(app, "操作")
        .item(&folder_left)
        .item(&folder_right)
        .item(&mark)
        .build()
        .map_err(|e| e.to_string())?;

    let text_prev = item(app, &mut items, "text.prevDiff", "上一个差异部分", None)?;
    let text_next = item(app, &mut items, "text.nextDiff", "下一个差异部分", None)?;
    let folder_prev = item(app, &mut items, "folder.prevDiff", "上一个差异", None)?;
    let folder_next = item(app, &mut items, "folder.nextDiff", "下一个差异", None)?;
    let prev_file = item(app, &mut items, "search.prevDiffFile", "上一个差异文件", Some("CmdOrCtrl+Alt+Up"))?;
    let next_file = item(app, &mut items, "search.nextDiffFile", "下一个差异文件", Some("CmdOrCtrl+Alt+Down"))?;
    let search_menu = SubmenuBuilder::new(app, "搜索")
        .item(&text_prev)
        .item(&text_next)
        .item(&folder_prev)
        .item(&folder_next)
        .separator()
        .item(&prev_file)
        .item(&next_file)
        .build()
        .map_err(|e| e.to_string())?;

    let wrap = item(app, &mut items, "text.toggleWrap", "自动换行", None)?;
    let details = item(app, &mut items, "text.toggleDetails", "显示/隐藏行详细信息", None)?;
    let session_panel = item(app, &mut items, "app.showSessionPanel", "显示/隐藏会话管理", Some("F9"))?;
    let toolbar = item(app, &mut items, "app.toolbarLayout", "切换工具栏布局", None)?;
    let view_menu = SubmenuBuilder::new(app, "视图")
        .item(&wrap)
        .item(&details)
        .separator()
        .item(&session_panel)
        .item(&toolbar)
        .build()
        .map_err(|e| e.to_string())?;

    let clip_compare = item(app, &mut items, "app.clipboardCompare", "比较最近两条剪贴板", Some("CmdOrCtrl+Alt+C"))?;
    let clip_history = item(app, &mut items, "app.clipboardHistory", "剪贴板历史", None)?;
    let tools_menu = SubmenuBuilder::new(app, "工具")
        .item(&clip_compare)
        .item(&clip_history)
        .build()
        .map_err(|e| e.to_string())?;

    let next_tab = item(app, &mut items, "tab.next", "下一个标签页", Some("CmdOrCtrl+PageDown"))?;
    let prev_tab = item(app, &mut items, "tab.prev", "上一个标签页", Some("CmdOrCtrl+PageUp"))?;
    let merge = item(app, &mut items, "window.mergeAll", "合并所有窗口", Some("CmdOrCtrl+Alt+M"))?;
    let detach = item(app, &mut items, "window.detachTab", "移动标签页到新窗口", Some("CmdOrCtrl+Alt+N"))?;
    let window_menu = SubmenuBuilder::new(app, "窗口")
        .item(&next_tab)
        .item(&prev_tab)
        .separator()
        .item(&merge)
        .item(&detach)
        .build()
        .map_err(|e| e.to_string())?;

    let docs = item(app, &mut items, "app.docs", "需求与文档", None)?;
    let help_menu = SubmenuBuilder::new(app, "帮助").item(&docs).build().map_err(|e| e.to_string())?;

    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&session_menu)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&action_menu)
        .item(&search_menu)
        .item(&view_menu)
        .item(&tools_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()
        .map_err(|e| e.to_string())?;

    Ok((menu, NativeMenuState(Mutex::new(items))))
}

#[tauri::command]
pub fn native_menu_set_enabled(
    state: State<'_, NativeMenuState>,
    enabled: Vec<String>,
) -> Result<(), String> {
    let items = state.0.lock().map_err(|e| format!("原生菜单状态锁中毒: {e}"))?;
    for (id, item) in items.iter() {
        item.set_enabled(enabled.iter().any(|x| x == id)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn forward_menu_event(app: &AppHandle, id: &str) {
    let _ = app.emit("native-menu-event", id);
}
