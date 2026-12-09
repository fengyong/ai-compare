use std::collections::HashMap;
use std::sync::Mutex;

use tauri::menu::{MenuBuilder, MenuItem, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, State, Wry};

/// 原生菜单项 id → 菜单项（用于按命令可用性灰显）
pub struct NativeMenuState {
    pub items: Mutex<HashMap<String, MenuItem<Wry>>>,
    /// 当前生效的菜单档案（BC 的菜单是**上下文相关**的）
    pub profile: Mutex<MenuProfile>,
}

/// 菜单档案：BC5 的菜单栏随上下文变化。
///
/// - `folder`：文件夹比较上下文 —— `会话|操作|编辑|搜索|视图|工具|窗口|帮助`
///   （**无「文件」菜单**，与 BC 一致）；
/// - `text`：文本比较 / 文本编辑 / 主页等上下文 —— 额外有「文件」菜单
///   （保存文件 / 另存文件为）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MenuProfile {
    Folder,
    Text,
}

impl Default for MenuProfile {
    fn default() -> Self {
        MenuProfile::Text
    }
}

impl MenuProfile {
    pub fn parse(s: &str) -> MenuProfile {
        match s {
            "folder" => MenuProfile::Folder,
            _ => MenuProfile::Text,
        }
    }
}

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

/// 按档案构建原生菜单（BC 家族：会话/操作/编辑/搜索/视图/工具/窗口/帮助）。
///
/// 顺序与 BC5 一致：**会话 → 操作 → 编辑 → 搜索 → 视图 → 工具 → 窗口 → 帮助**。
/// 「文件」菜单只在文本/编辑上下文出现（BC 文件夹比较上下文没有该菜单）。
pub fn build_native_menu(
    app: &AppHandle,
    profile: MenuProfile,
) -> Result<(tauri::menu::Menu<Wry>, HashMap<String, MenuItem<Wry>>), String> {
    let mut items: HashMap<String, MenuItem<Wry>> = HashMap::new();

    let about = item(app, &mut items, "app.about", "关于 ai-compare", None)?;
    let settings = item(
        app,
        &mut items,
        "app.settings",
        "设置…",
        Some("CmdOrCtrl+K"),
    )?;
    let formats = item(app, &mut items, "app.fileFormats", "文件格式…", None)?;
    let quit = item(
        app,
        &mut items,
        "app.quit",
        "退出 ai-compare",
        Some("CmdOrCtrl+Q"),
    )?;
    let app_menu = SubmenuBuilder::new(app, "ai-compare")
        .item(&about)
        .item(&settings)
        .item(&formats)
        .separator()
        .item(&quit)
        .build()
        .map_err(|e| e.to_string())?;

    let new_tab = item(
        app,
        &mut items,
        "app.newTab",
        "新建标签页",
        Some("CmdOrCtrl+T"),
    )?;
    let new_window = item(
        app,
        &mut items,
        "app.newWindow",
        "新建窗口",
        Some("CmdOrCtrl+N"),
    )?;
    let save_session = item(
        app,
        &mut items,
        "session.save",
        "保存会话",
        Some("CmdOrCtrl+S"),
    )?;
    let save_session_as = item(
        app,
        &mut items,
        "session.saveAs",
        "会话另存为…",
        Some("CmdOrCtrl+Alt+S"),
    )?;
    let session_settings = item(app, &mut items, "session.settings", "会话设置…", None)?;
    let lock = item(
        app,
        &mut items,
        "session.lock",
        "锁定/解锁会话",
        Some("CmdOrCtrl+Alt+L"),
    )?;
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

    // ---- 操作（BC：文件夹比较上下文的复制/同步/比较内容等动作都在这里）----
    let folder_left = item(
        app,
        &mut items,
        "folder.copyToLeft",
        "复制到左侧",
        Some("CmdOrCtrl+L"),
    )?;
    let folder_right = item(
        app,
        &mut items,
        "folder.copyToRight",
        "复制到右侧",
        Some("CmdOrCtrl+R"),
    )?;
    let mark = item(
        app,
        &mut items,
        "folder.markSelection",
        "标记选择",
        Some("Space"),
    )?;
    let folder_restart = item(app, &mut items, "folder.restartCompare", "重新比较", None)?;
    let folder_compare_content = item(app, &mut items, "folder.compareContent", "比较内容…", None)?;
    let text_prev = item(app, &mut items, "text.prevDiff", "上一个差异部分", None)?;
    let text_next = item(app, &mut items, "text.nextDiff", "下一个差异部分", None)?;
    let copy_left = item(
        app,
        &mut items,
        "text.copyToLeft",
        "复制到左侧",
        Some("CmdOrCtrl+L"),
    )?;
    let copy_right = item(
        app,
        &mut items,
        "text.copyToRight",
        "复制到右侧",
        Some("CmdOrCtrl+R"),
    )?;
    let compare_clip = item(
        app,
        &mut items,
        "text.compareWithClipboard",
        "与剪贴板比较",
        None,
    )?;
    let action_menu = SubmenuBuilder::new(app, "操作")
        .item(&folder_left)
        .item(&folder_right)
        .item(&mark)
        .separator()
        .item(&folder_restart)
        .item(&folder_compare_content)
        .separator()
        .item(&copy_left)
        .item(&copy_right)
        .item(&text_prev)
        .item(&text_next)
        .separator()
        .item(&compare_clip)
        .build()
        .map_err(|e| e.to_string())?;

    // 自定义原生菜单会替换系统默认编辑菜单。必须保留这些预定义剪贴板项，
    // 否则 macOS 会在菜单层消费 Cmd+V 等快捷键，WebView 输入框无法粘贴。
    // 不声明原生撤销/重做/全选：这些快捷键必须继续交给 CodeMirror 处理。
    let cut = PredefinedMenuItem::cut(app, Some("剪切")).map_err(|e| e.to_string())?;
    let copy = PredefinedMenuItem::copy(app, Some("复制")).map_err(|e| e.to_string())?;
    let paste = PredefinedMenuItem::paste(app, Some("粘贴")).map_err(|e| e.to_string())?;
    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .item(&cut)
        .item(&copy)
        .item(&paste)
        .build()
        .map_err(|e| e.to_string())?;

    let folder_prev = item(app, &mut items, "folder.prevDiff", "上一个差异", None)?;
    let folder_next = item(app, &mut items, "folder.nextDiff", "下一个差异", None)?;
    // 书签组（FR-TXT-023）：此前这些命令只有 Web 菜单与快捷键入口，
    // macOS 原生菜单里完全没有入口——菜单栏是 macOS 用户的唯一可见入口。
    let bm_toggle = item(
        app,
        &mut items,
        "text.toggleBookmark",
        "切换书签",
        Some("CmdOrCtrl+F2"),
    )?;
    let bm_next = item(
        app,
        &mut items,
        "text.nextBookmark",
        "转到下一个书签",
        Some("F2"),
    )?;
    let bm_prev = item(
        app,
        &mut items,
        "text.prevBookmark",
        "转到上一个书签",
        Some("Shift+F2"),
    )?;
    let bm_clear = item(app, &mut items, "text.clearBookmarks", "清除书签", None)?;
    let prev_file = item(
        app,
        &mut items,
        "search.prevDiffFile",
        "上一个差异文件",
        Some("CmdOrCtrl+Alt+Up"),
    )?;
    let next_file = item(
        app,
        &mut items,
        "search.nextDiffFile",
        "下一个差异文件",
        Some("CmdOrCtrl+Alt+Down"),
    )?;
    let copy_right_next = item(
        app,
        &mut items,
        "search.copyToRightNext",
        "复制文件到右侧并打开下一个差异",
        None,
    )?;
    let copy_left_next = item(
        app,
        &mut items,
        "search.copyToLeftNext",
        "复制文件到左侧并打开下一个差异",
        None,
    )?;
    // 文本编辑的查找替换：编辑视图自身不绑 Cmd+F，此前只靠壳级快捷键引擎；
    // 非编辑标签下该项被置灰 → macOS 不消费 Cmd+F，文本比较视图的查找不受影响。
    let edit_find = item(
        app,
        &mut items,
        "edit.find",
        "查找替换（文本编辑）",
        Some("CmdOrCtrl+F"),
    )?;
    let search_menu = SubmenuBuilder::new(app, "搜索")
        .item(&text_prev)
        .item(&text_next)
        .item(&folder_prev)
        .item(&folder_next)
        .separator()
        .item(&bm_toggle)
        .item(&bm_next)
        .item(&bm_prev)
        .item(&bm_clear)
        .separator()
        .item(&prev_file)
        .item(&next_file)
        .item(&copy_right_next)
        .item(&copy_left_next)
        .separator()
        .item(&edit_find)
        .build()
        .map_err(|e| e.to_string())?;

    let wrap = item(app, &mut items, "text.toggleWrap", "自动换行", None)?;
    let details = item(
        app,
        &mut items,
        "text.toggleDetails",
        "显示/隐藏行详细信息",
        None,
    )?;
    let edit_wrap = item(
        app,
        &mut items,
        "edit.toggleWrap",
        "自动换行（文本编辑）",
        None,
    )?;
    let session_panel = item(
        app,
        &mut items,
        "app.showSessionPanel",
        "显示/隐藏会话管理",
        Some("F9"),
    )?;
    let toolbar = item(app, &mut items, "app.toolbarLayout", "切换工具栏布局", None)?;
    let view_menu = SubmenuBuilder::new(app, "视图")
        .item(&wrap)
        .item(&details)
        .item(&edit_wrap)
        .separator()
        .item(&session_panel)
        .item(&toolbar)
        .build()
        .map_err(|e| e.to_string())?;

    let clip_compare = item(
        app,
        &mut items,
        "app.clipboardCompare",
        "比较最近两条剪贴板",
        Some("CmdOrCtrl+Alt+C"),
    )?;
    let clip_history = item(app, &mut items, "app.clipboardHistory", "剪贴板历史", None)?;
    let tools_menu = SubmenuBuilder::new(app, "工具")
        .item(&clip_compare)
        .item(&clip_history)
        .build()
        .map_err(|e| e.to_string())?;

    let next_tab = item(
        app,
        &mut items,
        "tab.next",
        "下一个标签页",
        Some("CmdOrCtrl+PageDown"),
    )?;
    let prev_tab = item(
        app,
        &mut items,
        "tab.prev",
        "上一个标签页",
        Some("CmdOrCtrl+PageUp"),
    )?;
    // 关闭标签页：此前只有 Web 菜单/快捷键入口，macOS 原生菜单里没有。
    let close_tab = item(
        app,
        &mut items,
        "app.closeTab",
        "关闭标签页",
        Some("CmdOrCtrl+W"),
    )?;
    let merge = item(
        app,
        &mut items,
        "window.mergeAll",
        "合并所有窗口",
        Some("CmdOrCtrl+Alt+M"),
    )?;
    let detach = item(
        app,
        &mut items,
        "window.detachTab",
        "移动标签页到新窗口",
        Some("CmdOrCtrl+Alt+N"),
    )?;
    let window_menu = SubmenuBuilder::new(app, "窗口")
        .item(&next_tab)
        .item(&prev_tab)
        .separator()
        .item(&close_tab)
        .item(&merge)
        .item(&detach)
        .build()
        .map_err(|e| e.to_string())?;

    let docs = item(app, &mut items, "app.docs", "需求与文档", None)?;
    let help_menu = SubmenuBuilder::new(app, "帮助")
        .item(&docs)
        .build()
        .map_err(|e| e.to_string())?;

    let mut builder = MenuBuilder::new(app).item(&app_menu).item(&session_menu);

    if profile == MenuProfile::Text {
        // 「文件」菜单只在文本/编辑上下文出现（BC 文件夹比较上下文没有）。
        let save_file = item(
            app,
            &mut items,
            "file.save",
            "保存文件",
            Some("CmdOrCtrl+Shift+S"),
        )?;
        let save_file_as = item(app, &mut items, "file.saveAs", "另存文件为…", None)?;
        let file_menu = SubmenuBuilder::new(app, "文件")
            .item(&save_file)
            .item(&save_file_as)
            .build()
            .map_err(|e| e.to_string())?;
        builder = builder.item(&file_menu);
    }

    let menu = builder
        .item(&action_menu)
        .item(&edit_menu)
        .item(&search_menu)
        .item(&view_menu)
        .item(&tools_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()
        .map_err(|e| e.to_string())?;

    Ok((menu, items))
}

/// 按命令可用性灰显/启用菜单项
fn apply_enabled(
    items: &HashMap<String, MenuItem<Wry>>,
    enabled: &[String],
) -> Result<(), String> {
    for (id, item) in items.iter() {
        item.set_enabled(enabled.iter().any(|x| x == id))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn native_menu_set_enabled(
    state: State<'_, NativeMenuState>,
    enabled: Vec<String>,
) -> Result<(), String> {
    let items = state
        .items
        .lock()
        .map_err(|e| format!("原生菜单状态锁中毒: {e}"))?;
    apply_enabled(&items, &enabled)
}

/// 切换菜单档案并重建菜单（BC 的菜单随上下文变化）。
///
/// 档案变化时重建整套菜单并重新应用 enabled 集合（菜单项是重建的，
/// 旧的 enabled 状态不随新菜单继承）。
#[tauri::command]
pub fn native_menu_set_profile(
    app: AppHandle,
    state: State<'_, NativeMenuState>,
    profile: String,
    enabled: Vec<String>,
) -> Result<(), String> {
    let target = MenuProfile::parse(&profile);
    {
        let current = state
            .profile
            .lock()
            .map_err(|e| format!("原生菜单档案锁中毒: {e}"))?;
        if *current == target {
            // 档案未变：只更新 enabled（避免每次都重建菜单）
            let items = state
                .items
                .lock()
                .map_err(|e| format!("原生菜单状态锁中毒: {e}"))?;
            return apply_enabled(&items, &enabled);
        }
    }
    let (menu, items) = build_native_menu(&app, target)?;
    apply_enabled(&items, &enabled)?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    let mut guard = state
        .items
        .lock()
        .map_err(|e| format!("原生菜单状态锁中毒: {e}"))?;
    *guard = items;
    let mut profile_guard = state
        .profile
        .lock()
        .map_err(|e| format!("原生菜单档案锁中毒: {e}"))?;
    *profile_guard = target;
    Ok(())
}

pub fn forward_menu_event(app: &AppHandle, id: &str) {
    let _ = app.emit("native-menu-event", id);
}
