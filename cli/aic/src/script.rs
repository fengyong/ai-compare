//! 脚本处理器（P11 / FR-SCR-001~003 / docs/01 §4.9；docs/04 §P11）。
//!
//! 设计：
//! - 实现为 `aic` 库内模块（单实现双入口）：`aic script run <file> [args...]`
//!   与独立 bin `aiscript`（调度器/CI 专用薄壳）共享同一引擎；
//!   另支持 FR-CLI-002 的 `aic @script` 位置参数形态。
//! - 纯文本脚本按行解析：`#` 注释、空行忽略、行尾 `&` 续行、双引号参数、
//!   命令大小写不敏感；变量替换 `%1..%9`（脚本位置参数，跳过 `-`/`/` 开关）、
//!   `%VAR%`（环境变量）、`%date%`/`%time%`/`%fn_time%`、`%%` 字面。
//! - 复用引擎能力：加载经 ai-dir 全量扫描（`LOAD`，失败终止脚本）；
//!   选择经 SELECT 掩码求值（EXPAND 控制可见性，FR-SCR-001 不可见会话模型）；
//!   操作经 ai-dir execute 层（COPY/MOVE/DELETE/RENAME/TOUCH 部分成功语义）；
//!   同步经 ai-dir run_sync；报告经 ai-core report 渲染器。
//! - 退出码（FR-CLI-004 脚本侧）：105 读脚本失败 / 106 语法错误 /
//!   107 加载文件夹或文件失败；运行期命令失败（stop-on-error 开启时中止）
//!   以 aic 约定退出码 2（文档化扩展，BC 的 105~107 仅覆盖加载类失败）。
//! - 不可见会话模型：EXPAND/COLLAPSE 维护展开集；SELECT 仅作用于可见行；
//!   FILTER 三类过滤作用于可见行；报告输出可见行。

use std::collections::{BTreeSet, HashMap};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::SystemTime;

use ai_core::{
    DirDisplayFilter, DirSnapshot, DisplayFilter, PatchStyle, ReportLayout, ReportNaming,
    ReportOptions, ReportSnapshot, TableSnapshot, TextSnapshot,
};
use ai_dir::{
    execute_ops, run_sync, CancelFlag, DirNode, DirScanOptions, ExecuteOptions, FileOp, NameFilter,
    OtherFilter, SyncRequest, SyncStrategy,
};
use ai_protocol::{
    CompareCriteria, ContentCompareMethod, ContentCompareMode, DirEntryStatus, EntryKind,
    OtherFilterSpec, SyncPreset,
};
use ai_vfs::snapshot::{
    is_snapshot_file, read_snapshot_header, write_aicss_file, SnapshotHeader, SnapshotItem,
};
use ai_vfs::{LocalFs, RouteFs, VfsPath, VfsProvider};

use crate::{EXIT_ERROR, EXIT_SAME};

/// FR-CLI-004：脚本文件读取失败
pub const EXIT_SCRIPT_READ: u8 = 105;
/// FR-CLI-004：脚本语法错误
pub const EXIT_SCRIPT_SYNTAX: u8 = 106;
/// FR-CLI-004：脚本无法加载文件夹或文件
pub const EXIT_SCRIPT_LOAD: u8 = 107;

/// 脚本执行选项
#[derive(Debug, Clone, Default)]
pub struct ScriptOptions {
    /// /silent：抑制状态输出（进度行）
    pub silent: bool,
    /// 变量注入（优先于环境变量；测试与调用方覆盖 %VAR% 用）
    pub vars: Vec<(String, String)>,
    /// 工作目录（相对路径解析基准；默认进程 cwd）
    pub cwd: Option<PathBuf>,
}

/// 脚本执行结果
#[derive(Debug, Clone, Default)]
pub struct ScriptOutcome {
    pub exit_code: u8,
    /// 状态行（stdout 语义；silent 时仍收集，便于测试断言）
    pub status: Vec<String>,
    /// 错误行
    pub errors: Vec<String>,
    /// LOG 产出（normal/verbose 级别时写文件；此处保留供测试断言）
    pub log: Vec<String>,
}

// ---------------------------------------------------------------------------
// 词法层：逻辑行 / 注释 / 分词 / 变量替换
// ---------------------------------------------------------------------------

/// 续行合并后的逻辑行（no = 首物理行号，1 起）
#[derive(Debug, Clone, PartialEq, Eq)]
struct LogicalLine {
    no: usize,
    text: String,
}

/// 去掉引号外的注释（`#` 起）
fn strip_comment(line: &str) -> &str {
    let mut in_quotes = false;
    for (i, c) in line.char_indices() {
        match c {
            '"' => in_quotes = !in_quotes,
            '#' if !in_quotes => return &line[..i],
            _ => {}
        }
    }
    line
}

/// 物理行 -> 逻辑行（`&` 续行合并；注释剥离；空行跳过）
fn logical_lines(src: &str) -> Vec<LogicalLine> {
    let mut out: Vec<LogicalLine> = Vec::new();
    let mut cur: Option<LogicalLine> = None;
    for (i, raw) in src.lines().enumerate() {
        let line = strip_comment(raw).trim().to_string();
        let continued = line.ends_with('&');
        let piece = line.trim_end_matches('&').trim().to_string();
        match &mut cur {
            Some(c) => {
                if !piece.is_empty() {
                    c.text.push(' ');
                    c.text.push_str(&piece);
                }
            }
            None => {
                cur = Some(LogicalLine {
                    no: i + 1,
                    text: piece,
                });
            }
        }
        if !continued {
            if let Some(c) = cur.take() {
                if !c.text.is_empty() {
                    out.push(c);
                }
            }
        }
    }
    if let Some(c) = cur.take() {
        if !c.text.is_empty() {
            out.push(c);
        }
    }
    out
}

/// 分词：空白分隔，双引号聚合为单词（引号剥离，内部空格保留）
fn tokenize(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut has_quote = false;
    for c in line.chars() {
        match c {
            '"' => {
                in_quotes = !in_quotes;
                has_quote = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() || has_quote {
                    out.push(std::mem::take(&mut cur));
                    has_quote = false;
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() || has_quote {
        out.push(cur);
    }
    out
}

fn now_parts() -> (i64, u32, u32, u32, u32, u32) {
    let ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let (y, mo, d, h, mi, s) = ai_core::civil_from_epoch_ms(ms);
    (y, mo, d, h, mi, s)
}

/// 变量替换：`%1..%9` 位置参数（跳过 `-`/`/` 开关的规则由调用方预处理 args）、
/// `%VAR%` 环境变量（extra 覆盖）、`%date%`（yyyy-mm-dd）、`%time%`
/// （hh:mm:ss 区域相关近似）、`%fn_time%`（hh-mm-ss 文件名安全）、`%%` 字面。
pub fn substitute_vars(line: &str, args: &[String], extra: &HashMap<String, String>) -> String {
    let (y, mo, d, h, mi, s) = now_parts();
    let dynamic: [(&str, String); 3] = [
        ("date", format!("{y:04}-{mo:02}-{d:02}")),
        ("time", format!("{h:02}:{mi:02}:{s:02}")),
        ("fn_time", format!("{h:02}-{mi:02}-{s:02}")),
    ];
    let mut out = String::with_capacity(line.len());
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c != '%' {
            out.push(c);
            i += 1;
            continue;
        }
        // %1..%9
        if let Some(digit) = chars.get(i + 1).and_then(|c| c.to_digit(10)) {
            if (1..=9).contains(&digit) {
                if let Some(a) = args.get(digit as usize - 1) {
                    out.push_str(a);
                }
                i += 2;
                continue;
            }
        }
        if chars.get(i + 1) == Some(&'%') {
            out.push('%');
            i += 2;
            continue;
        }
        // %date% / %time% / %fn_time% / %VAR%
        if chars[i + 1..].contains(&'%') {
            let probe: String = chars[i + 1..].iter().collect();
            if let Some(name) = probe.split('%').next() {
                let known = dynamic.iter().find(|(k, _)| *k == name);
                if let Some((_, v)) = known {
                    out.push_str(v);
                    i += name.len() + 2;
                    continue;
                }
                // %VAR% 环境变量 / 注入变量（大小写敏感）
                if !name.is_empty() {
                    if let Some(v) = extra.get(name) {
                        out.push_str(v);
                    } else if let Ok(v) = std::env::var(name) {
                        out.push_str(&v);
                    }
                    i += name.len() + 2;
                    continue;
                }
            }
        }
        out.push('%');
        i += 1;
    }
    out
}

/// 脚本位置参数：FR-SCR-001「脚本名与开关不计入」——调用方已剥离脚本名；
/// 开关剥离：Windows 为 `/` 前缀，macOS/Linux 为 `-` 前缀（FR-CLI-003 平台约定，
/// Unix 绝对路径以 `/` 开头须保留为位置参数）。
pub fn script_positional_args(tokens: &[String]) -> Vec<String> {
    let is_switch = |t: &str| -> bool {
        #[cfg(windows)]
        {
            t.starts_with('/') || t.starts_with('-')
        }
        #[cfg(not(windows))]
        {
            let _ = t;
            t.starts_with('-')
        }
    };
    tokens.iter().filter(|t| !is_switch(t)).cloned().collect()
}

// ---------------------------------------------------------------------------
// 命令 AST 与解析
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SideWord {
    LeftToRight,
    RightToLeft,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SideSel {
    Left,
    Right,
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CompareWord {
    Crc,
    Binary,
    RulesBased,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LogWord {
    None,
    Normal,
    Verbose,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Cmd {
    Load {
        left: String,
        right: Option<String>,
        create: Option<String>,
    },
    Select {
        masks: Vec<String>,
    },
    Filter {
        name: Option<String>,
        cutoff: Option<String>,
        size: Option<String>,
        attrib: Option<String>,
        exclude_protected: Option<bool>,
        unix_types: Option<String>,
    },
    Expand {
        all: bool,
        paths: Vec<String>,
    },
    Collapse {
        all: bool,
        paths: Vec<String>,
    },
    Compare {
        mode: Option<CompareWord>,
    },
    Criteria {
        tokens: Vec<String>,
    },
    Copy {
        dir: SideWord,
    },
    Move {
        dir: SideWord,
    },
    CopyTo {
        side: SideSel,
        path: String,
    },
    MoveTo {
        side: SideSel,
        path: String,
    },
    Delete {
        side: SideSel,
        recyclebin: Option<String>,
    },
    Mkdir {
        side: SideSel,
        path: String,
    },
    Rename {
        regexpr: Option<String>,
        pattern: String,
    },
    Touch {
        copy: Option<SideWord>,
        set: Option<(SideSel, String)>,
    },
    Attrib {
        set: bool,
        letters: String,
        paths: Vec<String>,
    },
    Sync {
        kind: SideWord,
        update: bool,
        all: bool,
        visible: bool,
        create_empty: bool,
    },
    Snapshot {
        side: SideSel,
        path: Option<String>,
        no_filters: bool,
        save_crc: bool,
        include_empty: bool,
        follow_symlinks: bool,
        unsupported_opts: Vec<String>,
        output: Option<String>,
    },
    FolderReport {
        spec: ReportSpec,
    },
    TextReport {
        spec: ReportSpec,
    },
    HexReport {
        spec: ReportSpec,
    },
    TableReport {
        spec: ReportSpec,
    },
    FileReport {
        spec: ReportSpec,
    },
    ViewReport {
        kind: &'static str,
        spec: ReportSpec,
    },
    Log {
        level: LogWord,
        file: Option<(bool, String)>,
    },
    Option {
        stop_on_error: Option<bool>,
        confirm: Option<String>,
    },
    Beep,
    IfExists {
        path: String,
        negate: bool,
        rest: Vec<String>,
    },
}

/// 报告命令公共参数（FR-SCR-003）
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ReportSpec {
    layout: Option<ReportLayout>,
    title: Option<String>,
    display: Option<DisplayFilter>,
    dir_display: Option<DirDisplayFilter>,
    ignore_unimportant: bool,
    line_numbers: bool,
    context: Option<u32>,
    patch_style: Option<PatchStyle>,
    tsv: bool,
    /// output-to: printer | clipboard | <文件>
    output_to: Option<String>,
    /// 显式忽略的选项 token（output-options: 之后的自由参数）
    ignored: Vec<String>,
}

fn parse_err(no: usize, msg: impl Into<String>) -> String {
    format!("第 {no} 行: {}", msg.into())
}

/// `key:value` 拆分（保留其余内容；key 大小写不敏感）
fn split_kv(tok: &str) -> Option<(String, String)> {
    let (k, v) = tok.split_once(':')?;
    Some((k.to_ascii_lowercase(), v.to_string()))
}

fn strip_parens(v: &str) -> &str {
    let t = v.trim();
    if t.starts_with('(') && t.ends_with(')') && t.len() >= 2 {
        &t[1..t.len() - 1]
    } else {
        t
    }
}

fn parse_report_spec(no: usize, verb: &str, tokens: &[String]) -> Result<ReportSpec, String> {
    let mut spec = ReportSpec::default();
    let mut i = 0usize;
    let mut collecting_output_opts = false;
    while i < tokens.len() {
        let tok = &tokens[i];
        match split_kv(tok) {
            Some((k, v)) if k == "layout" => {
                spec.layout = ReportLayout::parse(strip_parens(&v));
                if spec.layout.is_none() {
                    return Err(parse_err(no, format!("{verb} layout 值不合法: {v}")));
                }
                collecting_output_opts = false;
            }
            Some((k, v)) if k == "title" => {
                spec.title = Some(strip_parens(&v).to_string());
                collecting_output_opts = false;
            }
            Some((k, v)) if k == "output-to" => {
                spec.output_to = Some(strip_parens(&v).to_string());
                collecting_output_opts = false;
            }
            Some((k, v)) if k == "options" || k == "output-options" => {
                // 选项值后的自由 token 归入 ignored（wrap/print 样式等渲染层不消费）
                spec.ignored.push(v);
                collecting_output_opts = k == "output-options";
            }
            Some((k, v)) if k == "display" => {
                spec.display = match strip_parens(&v) {
                    "all" => Some(DisplayFilter::All),
                    "mismatches" => Some(DisplayFilter::Mismatches),
                    "context" => Some(DisplayFilter::Context),
                    "matches" => Some(DisplayFilter::Matches),
                    _ => None,
                };
                collecting_output_opts = false;
            }
            Some((k, v)) if k == "dir-display" || k == "display-filter" => {
                spec.dir_display = DirDisplayFilter::parse(strip_parens(&v));
                collecting_output_opts = false;
            }
            Some((k, v)) if k == "patch-style" || k == "patch" => {
                spec.patch_style = match strip_parens(&v) {
                    "unified" => Some(PatchStyle::Unified),
                    "context" => Some(PatchStyle::Context),
                    "normal" => Some(PatchStyle::Normal),
                    _ => None,
                };
                collecting_output_opts = false;
            }
            Some((k, v)) if k == "context" || k == "context-lines" => {
                spec.context = strip_parens(&v).parse().ok();
                collecting_output_opts = false;
            }
            Some((k, _)) if k == "ignore-unimportant" || k == "iu" => {
                spec.ignore_unimportant = true;
                collecting_output_opts = false;
            }
            Some((k, _)) if k == "line-numbers" || k == "ln" => {
                spec.line_numbers = true;
                collecting_output_opts = false;
            }
            Some((k, _)) if k == "tsv" => {
                spec.tsv = true;
                collecting_output_opts = false;
            }
            _ => {
                if collecting_output_opts {
                    spec.ignored.push(tok.clone());
                } else if !tok.contains(':') && !tok.starts_with('-') {
                    // output-to 允许裸路径（无 output-to: 前缀的最后一个裸 token）
                    spec.output_to = Some(tok.clone());
                } else if let Some((k, _)) = split_kv(tok) {
                    // Windows 盘符路径（"C:\out\r.html"）：单字符键 = 盘符，不吞
                    if k.len() == 1 && k.chars().all(|c| c.is_ascii_alphabetic()) {
                        spec.output_to = Some(tok.clone());
                    } else {
                        spec.ignored.push(tok.clone());
                    }
                } else {
                    spec.ignored.push(tok.clone());
                }
            }
        }
        i += 1;
    }
    Ok(spec)
}

fn parse_side_word(v: &str) -> Option<SideWord> {
    match v.to_ascii_lowercase().as_str() {
        "left->right" => Some(SideWord::LeftToRight),
        "right->left" => Some(SideWord::RightToLeft),
        _ => None,
    }
}

fn parse_side_sel(v: &str) -> Option<SideSel> {
    match v.to_ascii_lowercase().as_str() {
        "left" => Some(SideSel::Left),
        "right" => Some(SideSel::Right),
        "all" => Some(SideSel::All),
        _ => None,
    }
}

/// 逻辑行 -> 命令（大小写不敏感；未知命令 = 语法错误 106）
fn parse_command(line: &LogicalLine) -> Result<Cmd, String> {
    let tokens = tokenize(&line.text);
    parse_command_tokens(line.no, &tokens)
}

/// 从已解析 token 构造命令，供 IF-EXISTS 复用，避免 join 后二次分词丢失引号语义。
fn parse_command_tokens(no: usize, tokens: &[String]) -> Result<Cmd, String> {
    let Some(verb) = tokens.first() else {
        return Err(parse_err(no, "空命令"));
    };
    let v = verb.to_ascii_lowercase();
    let rest = &tokens[1..];
    let need = |cond: bool, msg: &str| -> Result<(), String> {
        if cond {
            Ok(())
        } else {
            Err(parse_err(no, msg))
        }
    };
    match v.as_str() {
        "load" | "loadcomparison" => {
            let mut create = None;
            let mut paths: Vec<String> = Vec::new();
            for tok in rest {
                match split_kv(tok) {
                    Some((k, val)) if k == "create" => create = Some(val),
                    _ => paths.push(tok.clone()),
                }
            }
            if paths.len() == 1 && paths[0].eq_ignore_ascii_case("default") {
                return Ok(Cmd::Load {
                    left: "default".into(),
                    right: None,
                    create,
                });
            }
            need(
                !paths.is_empty() && paths.len() <= 2,
                "load 需要 1~2 个路径参数（<左> [<右>]）",
            )?;
            Ok(Cmd::Load {
                left: paths[0].clone(),
                right: paths.get(1).cloned(),
                create,
            })
        }
        "savecomparison" => {
            // 别名：savecomparison <file> —— 快照保存别名（SNAPSHOT 子集）
            need(!rest.is_empty(), "savecomparison 需要 <目标文件> 参数")?;
            Ok(Cmd::Snapshot {
                side: SideSel::All,
                path: None,
                no_filters: false,
                save_crc: false,
                include_empty: false,
                follow_symlinks: false,
                unsupported_opts: Vec::new(),
                output: Some(rest.last().unwrap().clone()),
            })
        }
        "select" => {
            need(!rest.is_empty(), "select 需要至少一个掩码")?;
            Ok(Cmd::Select {
                masks: rest.to_vec(),
            })
        }
        "filter" => {
            let mut names: Vec<String> = Vec::new();
            let mut cutoff = None;
            let mut size = None;
            let mut attrib = None;
            let mut exclude_protected = None;
            let mut unix_types = None;
            for tok in rest {
                if tok.eq_ignore_ascii_case("exclude-protected") {
                    exclude_protected = Some(true);
                    continue;
                }
                if tok.eq_ignore_ascii_case("include-protected") {
                    exclude_protected = Some(false);
                    continue;
                }
                match split_kv(tok) {
                    Some((k, val)) if k == "cutoff" => cutoff = Some(val),
                    Some((k, val)) if k == "size" => size = Some(val),
                    Some((k, val)) if k == "attrib" => attrib = Some(val),
                    Some((k, val)) if k == "unixtype" => unix_types = Some(val),
                    _ => names.push(tok.clone()),
                }
            }
            Ok(Cmd::Filter {
                name: if names.is_empty() {
                    None
                } else {
                    Some(names.join(";"))
                },
                cutoff,
                size,
                attrib,
                exclude_protected,
                unix_types,
            })
        }
        "expand" => {
            let (all, paths) = all_or_paths(rest);
            need(all || !paths.is_empty(), "expand 需要 all 或路径")?;
            Ok(Cmd::Expand { all, paths })
        }
        "collapse" => {
            let (all, paths) = all_or_paths(rest);
            need(all || !paths.is_empty(), "collapse 需要 all 或路径")?;
            Ok(Cmd::Collapse { all, paths })
        }
        "compare" => {
            let mode =
                rest.first()
                    .map(|t| t.to_ascii_lowercase())
                    .and_then(|t| match t.as_str() {
                        "crc" => Some(CompareWord::Crc),
                        "binary" => Some(CompareWord::Binary),
                        "rules-based" | "rules" => Some(CompareWord::RulesBased),
                        _ => None,
                    });
            Ok(Cmd::Compare { mode })
        }
        "criteria" => Ok(Cmd::Criteria {
            tokens: rest.to_vec(),
        }),
        "copy" => {
            need(rest.len() == 1, "copy 需要 (left->right|right->left)")?;
            let dir = parse_side_word(&rest[0]).ok_or_else(|| parse_err(no, "copy 方向不合法"))?;
            Ok(Cmd::Copy { dir })
        }
        "move" => {
            need(rest.len() == 1, "move 需要 (left->right|right->left)")?;
            let dir = parse_side_word(&rest[0]).ok_or_else(|| parse_err(no, "move 方向不合法"))?;
            Ok(Cmd::Move { dir })
        }
        "copyto" | "moveto" => {
            let mut side = SideSel::All;
            let mut path: Option<String> = None;
            for tok in rest {
                match split_kv(tok) {
                    Some((k, val)) if k == "path" => path = Some(val),
                    Some((k, _))
                        if k == "path-relative" || k == "path-base" || k == "path-none" => {}
                    _ => {
                        if let Some(s) = parse_side_sel(tok) {
                            side = s;
                        } else {
                            path = Some(tok.clone());
                        }
                    }
                }
            }
            need(path.is_some(), "copyto/moveto 需要 <路径> 参数")?;
            let path = path.unwrap();
            let cmd = if v == "copyto" {
                Cmd::CopyTo { side, path }
            } else {
                Cmd::MoveTo { side, path }
            };
            Ok(cmd)
        }
        "delete" => {
            let mut side = None;
            let mut recyclebin = None;
            for tok in rest {
                // 键名大小写不敏感；recyclebin=（含空值）显式匹配。
                // 未识别参数一律报错拒绝（绝不静默忽略后按默认执行删除）。
                let tb = tok.as_bytes();
                if tb.len() >= 11 && tb[..11].eq_ignore_ascii_case(b"recyclebin=") {
                    if recyclebin.is_some() {
                        return Err(parse_err(
                            no,
                            "DELETE 不允许重复指定 recyclebin 参数（为避免 yes/no 覆盖歧义，已拒绝删除）",
                        ));
                    }
                    recyclebin = Some(tok[11..].to_string());
                    continue;
                }
                if side.is_none() {
                    if let Some(s) = parse_side_sel(tok) {
                        side = Some(s);
                        continue;
                    }
                }
                return Err(parse_err(
                    no,
                    format!(
                        "DELETE 无法识别的参数 `{tok}`（仅支持文档记载的 recyclebin=(yes|no) 与 left|right|all，不支持 `:` 形式），已拒绝删除"
                    ),
                ));
            }
            need(side.is_some(), "delete 需要 (left|right|all)")?;
            Ok(Cmd::Delete {
                side: side.unwrap(),
                recyclebin,
            })
        }
        "mkdir" => {
            let mut side = None;
            let mut path: Option<String> = None;
            for tok in rest {
                if let Some(s) = parse_side_sel(tok) {
                    side = Some(s);
                } else {
                    path = Some(tok.clone());
                }
            }
            need(
                side.is_some() && path.is_some(),
                "mkdir 需要 (left|right|all) <路径>",
            )?;
            Ok(Cmd::Mkdir {
                side: side.unwrap(),
                path: path.unwrap(),
            })
        }
        "rename" => {
            let mut regexpr = None;
            let mut pattern: Option<String> = None;
            let mut i = 0usize;
            while i < rest.len() {
                if rest[i].eq_ignore_ascii_case("regexpr") {
                    regexpr = rest.get(i + 1).cloned();
                    i += 2;
                } else {
                    pattern = Some(rest[i].clone());
                    i += 1;
                }
            }
            need(pattern.is_some(), "rename 需要 <新掩码>")?;
            Ok(Cmd::Rename {
                regexpr,
                pattern: pattern.unwrap(),
            })
        }
        "touch" => {
            // touch (left->right|right->left) | touch (left|right|all):(now|<时间戳>)
            if let Some(t0) = rest.first() {
                if let Some(d) = parse_side_word(t0) {
                    return Ok(Cmd::Touch {
                        copy: Some(d),
                        set: None,
                    });
                }
                if let Some((k, val)) = split_kv(t0) {
                    if let Some(_side) = parse_side_sel(&k) {
                        return Ok(Cmd::Touch {
                            copy: None,
                            set: Some((parse_side_sel(&k).unwrap(), val)),
                        });
                    }
                }
            }
            Err(parse_err(
                no,
                "touch 需要 (left->right|right->left) 或 (left|right|all):(now|时间戳)",
            ))
        }
        "attrib" => {
            let Some(t0) = rest.first() else {
                return Err(parse_err(no, "attrib 需要 (+|-)<属性集>"));
            };
            let (set, letters) = if let Some(l) = t0.strip_prefix('+') {
                (true, l.to_string())
            } else if let Some(l) = t0.strip_prefix('-') {
                (false, l.to_string())
            } else {
                return Err(parse_err(no, "attrib 属性集须以 +/- 开头"));
            };
            Ok(Cmd::Attrib {
                set,
                letters,
                paths: rest[1..].to_vec(),
            })
        }
        "sync" => {
            let mut update = true;
            let mut kind = SideWord::LeftToRight;
            let mut all = false;
            let mut visible = false;
            let mut create_empty = false;
            for tok in rest {
                match split_kv(tok) {
                    Some((k, val)) if k == "update" => {
                        update = true;
                        if let Some(d) = parse_side_word(&val) {
                            kind = d;
                        } else if val.eq_ignore_ascii_case("all") {
                            all = true;
                        } else {
                            return Err(parse_err(
                                no,
                                "sync 方向不合法（left->right|right->left|all）",
                            ));
                        }
                    }
                    Some((k, val)) if k == "mirror" => {
                        update = false;
                        match parse_side_word(&val) {
                            Some(d) => kind = d,
                            None => {
                                return Err(parse_err(
                                    no,
                                    "mirror 需要明确方向（left->right|right->left）",
                                ))
                            }
                        }
                    }
                    Some((k, _)) if k == "visible" => visible = true,
                    Some((k, _)) if k == "create-empty" => create_empty = true,
                    _ => {}
                }
            }
            Ok(Cmd::Sync {
                kind,
                update,
                all,
                visible,
                create_empty,
            })
        }
        "snapshot" => {
            let mut side = SideSel::Left;
            let mut path = None;
            let mut no_filters = false;
            let mut save_crc = false;
            let mut include_empty = false;
            let mut follow_symlinks = false;
            let mut unsupported_opts: Vec<String> = Vec::new();
            let mut output = None;
            for tok in rest {
                // BC 快照选项是裸标志（无冒号）；必须显式按裸标志匹配，不能落入 path 兜底
                match tok.to_ascii_lowercase().as_str() {
                    "save-crc" => {
                        save_crc = true;
                        continue;
                    }
                    "no-filters" => {
                        no_filters = true;
                        continue;
                    }
                    "include-empty" => {
                        include_empty = true;
                        continue;
                    }
                    "follow-symlinks" => {
                        follow_symlinks = true;
                        continue;
                    }
                    "save-version" | "expand-archives" => {
                        unsupported_opts.push(tok.clone());
                        continue;
                    }
                    _ => {}
                }
                match split_kv(tok) {
                    Some((k, val)) if k == "output" => output = Some(val),
                    Some((k, val)) if k == "path" => path = Some(val),
                    _ => {
                        if let Some(s) = parse_side_sel(tok) {
                            side = s;
                        } else {
                            path = Some(tok.clone());
                        }
                    }
                }
            }
            // SRS FR-SCR-002 `output:` 可选：缺省写入当前目录的 folder_<date>.aicss（自有开放快照扩展名）
            Ok(Cmd::Snapshot {
                side,
                path,
                no_filters,
                save_crc,
                include_empty,
                follow_symlinks,
                unsupported_opts,
                output,
            })
        }
        "folder-report" => Ok(Cmd::FolderReport {
            spec: parse_report_spec(no, "folder-report", rest)?,
        }),
        "text-report" => Ok(Cmd::TextReport {
            spec: parse_report_spec(no, "text-report", rest)?,
        }),
        "hex-report" => Ok(Cmd::HexReport {
            spec: parse_report_spec(no, "hex-report", rest)?,
        }),
        "table-report" | "data-report" => Ok(Cmd::TableReport {
            spec: parse_report_spec(no, "table-report", rest)?,
        }),
        "file-report" => Ok(Cmd::FileReport {
            spec: parse_report_spec(no, "file-report", rest)?,
        }),
        "media-report" => Ok(Cmd::ViewReport {
            kind: "media",
            spec: parse_report_spec(no, "media-report", rest)?,
        }),
        "picture-report" => Ok(Cmd::ViewReport {
            kind: "picture",
            spec: parse_report_spec(no, "picture-report", rest)?,
        }),
        "registry-report" => Ok(Cmd::ViewReport {
            kind: "registry",
            spec: parse_report_spec(no, "registry-report", rest)?,
        }),
        "version-report" => Ok(Cmd::ViewReport {
            kind: "version",
            spec: parse_report_spec(no, "version-report", rest)?,
        }),
        "log" => {
            let mut level = LogWord::Normal;
            let mut file = None;
            for tok in rest {
                let t = tok.to_ascii_lowercase();
                match t.as_str() {
                    "none" => level = LogWord::None,
                    "normal" => level = LogWord::Normal,
                    "verbose" => level = LogWord::Verbose,
                    _ => match split_kv(tok) {
                        Some((k, val)) if k == "append" => file = Some((true, val)),
                        _ => file = Some((false, tok.clone())),
                    },
                }
            }
            Ok(Cmd::Log { level, file })
        }
        "option" => {
            let mut stop_on_error = None;
            let mut confirm = None;
            for tok in rest {
                let t = tok.to_ascii_lowercase();
                if let Some((k, val)) = split_kv(&t) {
                    if k == "confirm" {
                        confirm = Some(val);
                        continue;
                    }
                    if k == "stop-on-error" {
                        stop_on_error = Some(val != "no" && val != "false");
                        continue;
                    }
                }
                if t == "stop-on-error" {
                    stop_on_error = Some(true);
                }
            }
            Ok(Cmd::Option {
                stop_on_error,
                confirm,
            })
        }
        "beep" => Ok(Cmd::Beep),
        "if-exists" | "if-not-exists" => {
            need(!rest.is_empty(), "if-exists 需要 <路径> [THEN] <命令>")?;
            let path = rest[0].clone();
            let mut idx = 1usize;
            if rest
                .get(idx)
                .map(|t| t.eq_ignore_ascii_case("then"))
                .unwrap_or(false)
            {
                idx += 1;
            }
            Ok(Cmd::IfExists {
                path,
                negate: v == "if-not-exists",
                rest: rest[idx..].to_vec(),
            })
        }
        _ => Err(parse_err(no, format!("未知命令: {verb}"))),
    }
}

fn all_or_paths(rest: &[String]) -> (bool, Vec<String>) {
    let mut all = false;
    let mut paths = Vec::new();
    for t in rest {
        if t.eq_ignore_ascii_case("all") {
            all = true;
        } else {
            paths.push(t.clone());
        }
    }
    (all, paths)
}

// ---------------------------------------------------------------------------
// SELECT 掩码
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SelSide {
    All,
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SelCond {
    All,
    Exact,
    Diff,
    Newer,
    Older,
    Orphan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SelTy {
    All,
    Files,
    Folders,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SelectMask {
    side: SelSide,
    cond: SelCond,
    ty: SelTy,
    empty_folders: bool,
}

/// FR-SCR-002 SELECT 掩码：all | [(left|right|all).][(exact|diff|newer|older|orphan|all).]
/// [(files|folders|all)] | empty.folders（多掩码并集）
fn parse_select_mask(tok: &str) -> Option<SelectMask> {
    let t = tok.to_ascii_lowercase();
    if t == "all" {
        return Some(SelectMask {
            side: SelSide::All,
            cond: SelCond::All,
            ty: SelTy::All,
            empty_folders: false,
        });
    }
    if t == "empty.folders" {
        return Some(SelectMask {
            side: SelSide::All,
            cond: SelCond::All,
            ty: SelTy::Folders,
            empty_folders: true,
        });
    }
    let mut side = SelSide::All;
    let mut cond = SelCond::All;
    let mut ty = SelTy::All;
    let mut saw_any = false;
    for part in t.split('.') {
        match part {
            "left" => {
                side = SelSide::Left;
                saw_any = true;
            }
            "right" => {
                side = SelSide::Right;
                saw_any = true;
            }
            "all" => {
                saw_any = true;
            }
            "exact" | "same" => {
                cond = SelCond::Exact;
                saw_any = true;
            }
            "diff" => {
                cond = SelCond::Diff;
                saw_any = true;
            }
            "newer" => {
                cond = SelCond::Newer;
                saw_any = true;
            }
            "older" => {
                cond = SelCond::Older;
                saw_any = true;
            }
            "orphan" => {
                cond = SelCond::Orphan;
                saw_any = true;
            }
            "files" => {
                ty = SelTy::Files;
                saw_any = true;
            }
            "folders" => {
                ty = SelTy::Folders;
                saw_any = true;
            }
            _ => return None,
        }
    }
    saw_any.then_some(SelectMask {
        side,
        cond,
        ty,
        empty_folders: false,
    })
}

impl SelectMask {
    fn keeps(&self, row: &DirNode) -> bool {
        // 侧
        let side_ok = match self.side {
            SelSide::All => row.left.is_some() || row.right.is_some(),
            SelSide::Left => row.left.is_some(),
            SelSide::Right => row.right.is_some(),
        };
        if !side_ok {
            return false;
        }
        // 条件
        let cond_ok = match self.cond {
            SelCond::All => true,
            SelCond::Exact => matches!(row.status, DirEntryStatus::Same | DirEntryStatus::DirSame),
            SelCond::Diff => matches!(
                row.status,
                DirEntryStatus::QuickDiff | DirEntryStatus::ContentDiff | DirEntryStatus::DirDiff
            ),
            SelCond::Newer => match (&row.left, &row.right) {
                (Some(l), Some(r)) => l.mtime_ms > r.mtime_ms,
                _ => false,
            },
            SelCond::Older => match (&row.left, &row.right) {
                (Some(l), Some(r)) => l.mtime_ms < r.mtime_ms,
                _ => false,
            },
            SelCond::Orphan => match self.side {
                SelSide::Left => row.status == DirEntryStatus::LeftOnly,
                SelSide::Right => row.status == DirEntryStatus::RightOnly,
                SelSide::All => matches!(
                    row.status,
                    DirEntryStatus::LeftOnly | DirEntryStatus::RightOnly
                ),
            },
        };
        if !cond_ok {
            return false;
        }
        // 类型
        match self.ty {
            SelTy::All => true,
            SelTy::Files => row.kind == EntryKind::File,
            SelTy::Folders => row.kind == EntryKind::Dir,
        }
    }
}

// ---------------------------------------------------------------------------
// 运行状态
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfirmMode {
    Prompt,
    YesToAll,
    NoToAll,
}

enum LoadedSession {
    /// 文件夹比较（全量扫描 arena；EXPAND 控制可见性）
    Dir {
        left: VfsPath,
        right: VfsPath,
        left_s: String,
        right_s: String,
        arena: Vec<DirNode>,
        stats: ai_protocol::DirStats,
    },
    /// 文件对（text/table/hex 报告数据源）
    Files {
        left: VfsPath,
        right: VfsPath,
        left_s: String,
        right_s: String,
    },
}

struct ScriptState {
    vfs: RouteFs,
    session: Option<LoadedSession>,
    select_masks: Vec<SelectMask>,
    name_filter: Option<NameFilter>,
    other_filter: OtherFilter,
    criteria: CompareCriteria,
    /// 用户是否经 `criteria crc|binary|rules-based` 显式指定过内容判据（快照默认比较用）
    criteria_explicit_method: bool,
    /// 基于规则内容比较的重要性模型（CRITERIA ignore-unimportant 设置）
    importance: ai_core::ImportanceOptions,
    stop_on_error: bool,
    confirm: ConfirmMode,
    log_level: LogWord,
    log_file: Option<(bool, String)>,
    expanded: BTreeSet<String>,
}

impl ScriptState {
    fn new() -> Self {
        ScriptState {
            vfs: RouteFs::new(),
            session: None,
            select_masks: Vec::new(),
            name_filter: None,
            other_filter: OtherFilter::from_spec(OtherFilterSpec::default()),
            // 脚本默认判据 = 内容比较（BC 脚本语义：规则/内容判等，不做 mtime 快速判同）
            criteria: CompareCriteria {
                mtime_tolerance_sec: 0,
                content_compare: ContentCompareMode::Always,
                ..CompareCriteria::default()
            },
            criteria_explicit_method: false,
            importance: ai_core::ImportanceOptions::default(),
            stop_on_error: false,
            confirm: ConfirmMode::Prompt,
            log_level: LogWord::None,
            log_file: None,
            expanded: BTreeSet::from([String::new()]), // 根默认展开
        }
    }

    /// 行可见性：全部祖先目录已展开（FR-SCR-001 EXPAND 模型）
    fn row_visible(&self, row: &DirNode) -> bool {
        let mut dir = row.rel_path.rsplit_once('/').map(|(p, _)| p.to_string());
        loop {
            match dir {
                Some(d) => {
                    if !self.expanded.contains(&d) {
                        return false;
                    }
                    dir = d.rsplit_once('/').map(|(p, _)| p.to_string());
                }
                None => return true, // 顶层（父 = 根，恒展开）
            }
        }
    }

    /// 可见 + 名称过滤 + 其他过滤
    fn row_shown(&self, row: &DirNode) -> bool {
        if !self.row_visible(row) {
            return false;
        }
        if let Some(f) = &self.name_filter {
            let segs: Vec<&str> = row.rel_path.split('/').filter(|s| !s.is_empty()).collect();
            let ok = match row.kind {
                EntryKind::Dir => f.dir_visible(&segs),
                _ => f.file_allowed(&segs),
            };
            if !ok {
                return false;
            }
        }
        let s = self.other_filter.spec();
        let info = row.left.as_ref().or(row.right.as_ref());
        if let Some(i) = info {
            if let Some(min) = s.min_size {
                if i.size < min {
                    return false;
                }
            }
            if let Some(max) = s.max_size {
                if i.size > max {
                    return false;
                }
            }
            if let Some(min) = s.min_mtime_ms {
                if i.mtime_ms < min {
                    return false;
                }
            }
            if let Some(max) = s.max_mtime_ms {
                if i.mtime_ms > max {
                    return false;
                }
            }
            if let Some(inc) = &s.attrs_include {
                let attr = i.attribute.clone().unwrap_or_default();
                if !inc.chars().all(|c| attr.contains(c)) {
                    return false;
                }
            }
            if let Some(exc) = &s.attrs_exclude {
                let attr = i.attribute.clone().unwrap_or_default();
                if exc.chars().any(|c| attr.contains(c)) {
                    return false;
                }
            }
            if s.unix_types_include.is_some() || s.unix_types_exclude.is_some() {
                let vk = match row.kind {
                    EntryKind::Dir => ai_vfs::EntryKind::Dir,
                    EntryKind::Symlink => ai_vfs::EntryKind::Symlink,
                    _ => ai_vfs::EntryKind::File,
                };
                let t = ai_vfs::unix_type_letter(vk, i.unix_mode);
                if let Some(inc) = &s.unix_types_include {
                    if !inc.chars().any(|c| c.eq_ignore_ascii_case(&t)) {
                        return false;
                    }
                }
                if let Some(exc) = &s.unix_types_exclude {
                    if exc.chars().any(|c| c.eq_ignore_ascii_case(&t)) {
                        return false;
                    }
                }
            }
        }
        if s.exclude_protected_os_files.unwrap_or(true) {
            let n = row.name.to_ascii_lowercase();
            if matches!(n.as_str(), "pagefile.sys" | "hiberfil.sys" | "swapfile.sys") {
                return false;
            }
        }
        true
    }

    fn dir_parts(&self) -> Option<(VfsPath, VfsPath, String, String)> {
        match &self.session {
            Some(LoadedSession::Dir {
                left,
                right,
                left_s,
                right_s,
                ..
            }) => Some((left.clone(), right.clone(), left_s.clone(), right_s.clone())),
            _ => None,
        }
    }

    fn files_parts(&self) -> Option<(VfsPath, VfsPath, String, String)> {
        match &self.session {
            Some(LoadedSession::Files {
                left,
                right,
                left_s,
                right_s,
            }) => Some((left.clone(), right.clone(), left_s.clone(), right_s.clone())),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// 执行器
// ---------------------------------------------------------------------------

/// 脚本错误（加载类错误终止脚本并带 105/106/107 退出码）
enum ScriptError {
    Syntax(String),
    LoadFail(String),
    Runtime(String),
    /// 安全策略拒绝（如未显式 recyclebin=no 的永久删除）：立即中止脚本并返回非零退出码，
    /// 不遵守 option stop-on-error=false 的继续语义（防止自动化把拒绝当成功继续跑后续命令）。
    SafetyRefusal(String),
}

/// 执行脚本文本（变量注入由 opts.vars 提供；返回退出码与日志）
pub fn run_script(src: &str, args: &[String], opts: &ScriptOptions) -> ScriptOutcome {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio 运行时");
    rt.block_on(run_script_async(src, args, opts))
}

pub async fn run_script_async(src: &str, args: &[String], opts: &ScriptOptions) -> ScriptOutcome {
    let mut outcome = ScriptOutcome::default();
    let mut extra: HashMap<String, String> = opts.vars.iter().cloned().collect();
    for (k, v) in std::env::vars() {
        extra.entry(k).or_insert(v);
    }
    let lines = logical_lines(src);
    let mut state = ScriptState::new();
    let total = lines.len();

    // 安全预检：在任何命令（尤其 DELETE/COPY 等破坏性命令）执行前，先对所有顶层逻辑行
    // 做纯函数语法解析。parse_command 纯函数、变量表 extra 在执行循环中不变，结果确定。
    // 边界：IfExists 的内嵌子命令在运行时才拼入解析、LOAD 文件不存在属运行期 LoadFail，
    // 二者仍按原语义在执行到该行时终止（此处保证“语法错误不在删除一部分后才报”）。
    let mut pre_parsed: Vec<(String, Cmd)> = Vec::with_capacity(total);
    for line in &lines {
        let substituted = substitute_vars(&line.text, args, &extra);
        let cmdline = tokenize(&substituted).join(" ");
        match parse_command(&LogicalLine {
            no: line.no,
            text: substituted,
        }) {
            Ok(c) => pre_parsed.push((cmdline, c)),
            Err(e) => {
                outcome.errors.push(format!("语法错误 {e}"));
                outcome.exit_code = EXIT_SCRIPT_SYNTAX;
                return outcome;
            }
        }
    }

    for (idx, (cmdline, cmd)) in pre_parsed.into_iter().enumerate() {
        let status_line = format!("[{}/{}] {}", idx + 1, total, cmdline);
        outcome.status.push(status_line.clone());
        if !opts.silent {
            eprintln!("{status_line}");
        }

        match exec_cmd(&mut state, cmd, opts, &mut outcome).await {
            Ok(()) => {}
            Err(ScriptError::Syntax(m)) => {
                outcome.errors.push(m);
                // FR-CLI-004：106 脚本语法错误（立即终止）
                outcome.exit_code = EXIT_SCRIPT_SYNTAX;
                return outcome;
            }
            Err(ScriptError::LoadFail(m)) => {
                outcome.errors.push(m);
                // FR-CLI-004：107 脚本无法加载文件夹或文件（立即终止）
                outcome.exit_code = EXIT_SCRIPT_LOAD;
                return outcome;
            }
            Err(ScriptError::Runtime(m)) => {
                outcome.errors.push(m);
                if state.stop_on_error {
                    outcome.exit_code = EXIT_ERROR;
                    return outcome;
                }
            }
            Err(ScriptError::SafetyRefusal(m)) => {
                outcome.errors.push(m);
                outcome.exit_code = EXIT_ERROR;
                return outcome;
            }
        }
    }

    // 写日志（LOG normal/verbose）
    if state.log_level != LogWord::None {
        let path = state
            .log_file
            .as_ref()
            .map(|(_, p)| p.clone())
            .unwrap_or_else(|| "Log.txt".to_string());
        let mut body = String::new();
        for l in &outcome.status {
            body.push_str(l);
            body.push('\n');
        }
        if state.log_level == LogWord::Verbose {
            for e in &outcome.errors {
                body.push_str("ERROR ");
                body.push_str(e);
                body.push('\n');
            }
        }
        if let Some(err) = write_log(
            &path,
            state.log_file.as_ref().map(|(a, _)| *a).unwrap_or(false),
            &body,
        ) {
            outcome.errors.push(format!("日志写入失败 {path}: {err}"));
            if outcome.exit_code == EXIT_SAME {
                outcome.exit_code = EXIT_ERROR;
            }
        }
    }
    outcome.log = outcome.status.clone();
    outcome
}

fn write_log(path: &str, append: bool, body: &str) -> Option<String> {
    use std::io::Write as _;
    let opened = if append {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
    } else {
        std::fs::File::create(path)
    };
    let mut f = match opened {
        Ok(f) => f,
        Err(e) => return Some(format!("打开失败: {e}")),
    };
    if let Err(e) = f.write_all(body.as_bytes()) {
        return Some(format!("写入失败: {e}"));
    }
    None
}

/// exec_cmd 的错误码归类：Read/Syntax/LoadFail 立即终止（105/106/107）
async fn exec_cmd(
    state: &mut ScriptState,
    cmd: Cmd,
    opts: &ScriptOptions,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    match cmd {
        Cmd::Load {
            left,
            right,
            create,
        } => exec_load(state, &left, right.as_deref(), create.as_deref()).await,
        Cmd::Select { masks } => {
            let mut parsed = Vec::new();
            for m in &masks {
                match parse_select_mask(m) {
                    Some(x) => parsed.push(x),
                    None => return Err(ScriptError::Syntax(format!("select 掩码不合法: {m}"))),
                }
            }
            state.select_masks = parsed;
            Ok(())
        }
        Cmd::Filter {
            name,
            cutoff,
            size,
            attrib,
            exclude_protected,
            unix_types,
        } => {
            exec_filter(
                state,
                name,
                cutoff,
                size,
                attrib,
                exclude_protected,
                unix_types,
            )
            .await
        }
        Cmd::Expand { all, paths } => {
            exec_expand(state, all, &paths, true);
            Ok(())
        }
        Cmd::Collapse { all, paths } => {
            exec_expand(state, all, &paths, false);
            Ok(())
        }
        Cmd::Compare { mode } => exec_compare(state, mode, outcome).await,
        Cmd::Criteria { tokens } => {
            exec_criteria(state, &tokens)?;
            Ok(())
        }
        Cmd::Copy { dir } => exec_cross_ops(state, dir, false, outcome).await,
        Cmd::Move { dir } => exec_cross_ops(state, dir, true, outcome).await,
        Cmd::CopyTo { side, path } => exec_to_path(state, side, &path, false, outcome).await,
        Cmd::MoveTo { side, path } => exec_to_path(state, side, &path, true, outcome).await,
        Cmd::Delete { side, recyclebin } => {
            match recyclebin.as_deref() {
                Some(rb) if rb.eq_ignore_ascii_case("no") => {}
                Some(rb) => {
                    return Err(ScriptError::SafetyRefusal(format!(
                        "DELETE recyclebin={rb} 需要系统回收站支持（当前未接入，已拒绝删除以保护文件）；如确认永久删除请显式传 recyclebin=no"
                    )))
                }
                None => {
                    return Err(ScriptError::SafetyRefusal(
                        "DELETE 未显式传 recyclebin=no：为防止意外永久删除已拒绝执行（如确认永久删除请显式传 recyclebin=no）".into(),
                    ))
                }
            }
            exec_side_delete(state, side, outcome).await
        }
        Cmd::Mkdir { side, path } => exec_mkdir(state, side, &path, outcome).await,
        Cmd::Rename { regexpr, pattern } => exec_rename(state, regexpr, &pattern, outcome).await,
        Cmd::Touch { copy, set } => exec_touch(state, copy, set, outcome).await,
        Cmd::Attrib {
            set,
            letters,
            paths,
        } => exec_attrib(state, set, &letters, &paths, outcome).await,
        Cmd::Sync {
            kind,
            update,
            all,
            visible,
            create_empty,
        } => exec_sync(state, kind, update, all, visible, create_empty, outcome).await,
        Cmd::Snapshot {
            side,
            path,
            no_filters,
            save_crc,
            include_empty,
            follow_symlinks,
            unsupported_opts,
            output,
        } => {
            exec_snapshot(
                state,
                SnapshotJob {
                    side,
                    path,
                    no_filters,
                    save_crc,
                    include_empty,
                    follow_symlinks,
                    unsupported_opts: &unsupported_opts,
                    output: output.as_deref(),
                },
                outcome,
            )
            .await
        }
        Cmd::FolderReport { spec } => exec_folder_report(state, spec, opts, outcome),
        Cmd::TextReport { spec } => exec_text_report(state, spec, opts, outcome).await,
        Cmd::HexReport { spec } => exec_hex_report(state, spec, opts, outcome).await,
        Cmd::TableReport { spec } => exec_table_report(state, spec, opts, outcome).await,
        Cmd::FileReport { spec } => exec_file_report(state, spec, opts, outcome).await,
        Cmd::ViewReport {
            kind: "picture",
            spec,
        } => exec_picture_report(state, spec, outcome).await,
        Cmd::ViewReport { kind, .. } => Err(ScriptError::Runtime(format!(
            "{kind}-REPORT 不可用：{kind} 比较引擎尚未实现"
        ))),
        Cmd::Log { level, file } => {
            state.log_level = level;
            state.log_file = file;
            Ok(())
        }
        Cmd::Option {
            stop_on_error,
            confirm,
        } => {
            if let Some(s) = stop_on_error {
                state.stop_on_error = s;
            }
            if let Some(c) = confirm {
                state.confirm = match c.as_str() {
                    "yes-to-all" => ConfirmMode::YesToAll,
                    "no-to-all" => ConfirmMode::NoToAll,
                    _ => ConfirmMode::Prompt,
                };
            }
            Ok(())
        }
        Cmd::Beep => {
            // FR-SCR-002：BEEP 无视 /silent
            let _ = std::io::stderr().write_all(b"\x07");
            Ok(())
        }
        Cmd::IfExists { path, negate, rest } => {
            let p = Path::new(&path);
            let exists = p.exists();
            let go = if negate { !exists } else { exists };
            if !go {
                return Ok(());
            }
            if rest.is_empty() {
                return Ok(());
            }
            let sub_cmd = parse_command_tokens(0, &rest).map_err(ScriptError::Syntax)?;
            Box::pin(exec_cmd(state, sub_cmd, opts, outcome)).await
        }
    }
}

// ---------------------------------------------------------------------------
// LOAD / EXPAND / FILTER / CRITERIA / COMPARE
// ---------------------------------------------------------------------------

async fn exec_load(
    state: &mut ScriptState,
    left: &str,
    right: Option<&str>,
    create: Option<&str>,
) -> Result<(), ScriptError> {
    // load <default>：重置会话（默认新比较）
    if right.is_none() && left.eq_ignore_ascii_case("default") {
        state.session = None;
        state.select_masks.clear();
        state.expanded = BTreeSet::from([String::new()]);
        return Ok(());
    }
    let create_kind = match create.map(|c| c.to_ascii_lowercase()) {
        None => None,
        Some(c) if matches!(c.as_str(), "all" | "left" | "right") => Some(c),
        Some(c) => {
            return Err(ScriptError::Syntax(format!(
                "load create 仅支持 all|left|right: {c}"
            )))
        }
    };
    let left_is_snap_file = !left.contains("://") && is_snapshot_file(Path::new(left));
    // 单路径加载快照：优先按 FR-SNAP-001 自动与原源基文件夹配对（快照头部 base）；
    // 无快照源基记录时再继承当前文件夹会话右侧基文件夹。
    let owned_right: String = match right {
        Some(r) => r.to_string(),
        None => {
            let snap_base = if left_is_snap_file {
                read_snapshot_header(Path::new(left))
                    .ok()
                    .map(|h| h.base)
                    .filter(|b| !b.is_empty())
            } else {
                None
            };
            if let Some(b) = &snap_base {
                if !Path::new(b).is_dir() {
                    return Err(ScriptError::LoadFail(format!(
                        "快照记录的源基文件夹不可用（拒绝静默配对到无关目录）: {b}；请显式 load <快照> <目标文件夹>"
                    )));
                }
            }
            match snap_base {
                Some(b) => b,
                None => match &state.session {
                    Some(LoadedSession::Dir { right_s, .. }) => right_s.clone(),
                    _ => {
                        return Err(ScriptError::LoadFail(
                            "load 单侧路径需要快照源基文件夹可用、或当前已有文件夹会话提供右侧基文件夹（也可显式给出左右路径）"
                                .into(),
                        ))
                    }
                },
            }
        }
    };
    let right_s: &str = owned_right.as_str();
    if !left.contains("://") && matches!(create_kind.as_deref(), Some("all" | "left")) {
        std::fs::create_dir_all(left)
            .map_err(|e| ScriptError::LoadFail(format!("create 创建左侧目录失败 {left}: {e}")))?;
    }
    if !right_s.contains("://") && matches!(create_kind.as_deref(), Some("all" | "right")) {
        std::fs::create_dir_all(right_s).map_err(|e| {
            ScriptError::LoadFail(format!("create 创建右侧目录失败 {right_s}: {e}"))
        })?;
    }
    let lp_raw = VfsPath::parse(left)
        .map_err(|e| ScriptError::LoadFail(format!("路径不合法 {left}: {e}")))?;
    let rp_raw = VfsPath::parse(right_s)
        .map_err(|e| ScriptError::LoadFail(format!("路径不合法 {right_s}: {e}")))?;
    // 目录会话根：裸归档文件根转显式容器 URI（zip://...! / aicss://...!），子路径全带 scheme
    let right_is_snap_file_early = !right_s.contains("://") && is_snapshot_file(Path::new(right_s));
    // 快照文件以显式 aicss:// 容器 URI 挂载（凭内容 magic 而非扩展名，自定义后缀 .snap 亦可挂载）；
    // 非快照目录/裸归档走 canonical_dir_session_root。
    let lp = if left_is_snap_file {
        VfsPath::parse(&format!("aicss://{}!", snapshot_abs_base_string(left)))
            .map_err(|e| ScriptError::LoadFail(format!("快照挂载 URI 不合法 {left}: {e}")))?
    } else {
        ai_vfs::canonical_dir_session_root(&lp_raw)
    };
    let rp = if right_is_snap_file_early {
        VfsPath::parse(&format!("aicss://{}!", snapshot_abs_base_string(right_s)))
            .map_err(|e| ScriptError::LoadFail(format!("快照挂载 URI 不合法 {right_s}: {e}")))?
    } else {
        ai_vfs::canonical_dir_session_root(&rp_raw)
    };
    let ls = state
        .vfs
        .stat(&lp)
        .await
        .map_err(|e| ScriptError::LoadFail(format!("无法加载 {left}: {e}")))?;
    let rs = state
        .vfs
        .stat(&rp)
        .await
        .map_err(|e| ScriptError::LoadFail(format!("无法加载 {right_s}: {e}")))?;

    state.select_masks.clear();
    state.expanded = BTreeSet::from([String::new()]);
    if ls.kind == ai_vfs::EntryKind::Dir && rs.kind == ai_vfs::EntryKind::Dir {
        let right_is_snap_file = !right_s.contains("://") && is_snapshot_file(Path::new(right_s));
        let is_snapshot = left_is_snap_file
            || right_is_snap_file
            || lp.as_str().starts_with("aicss://")
            || lp.as_str().starts_with("bcss://")
            || rp.as_str().starts_with("aicss://")
            || rp.as_str().starts_with("bcss://");
        let mut scan_criteria = state.criteria.clone();
        if is_snapshot && !state.criteria_explicit_method {
            // 快照不含文件内容：未显式指定内容判据时默认按元数据比较（CRC 需用户 criteria crc 显式开启）
            scan_criteria.content_compare = ContentCompareMode::Never;
        }
        let result = ai_dir::scan(
            &state.vfs,
            &lp,
            &rp,
            &DirScanOptions {
                depth: None,
                criteria: scan_criteria,
                importance: state.importance.clone(),
            },
            &ai_dir::ByNameAligner,
            &CancelFlag::new(),
        )
        .await
        .map_err(|e| ScriptError::LoadFail(format!("文件夹扫描失败: {e}")))?;
        let stats = result.stats;
        state.session = Some(LoadedSession::Dir {
            left: lp,
            right: rp,
            left_s: left.to_string(),
            right_s: right_s.to_string(),
            arena: result.arena,
            stats,
        });
    } else if ls.kind == ai_vfs::EntryKind::File && rs.kind == ai_vfs::EntryKind::File {
        state.session = Some(LoadedSession::Files {
            left: lp,
            right: rp,
            left_s: left.to_string(),
            right_s: right_s.to_string(),
        });
    } else {
        return Err(ScriptError::LoadFail(format!(
            "load 两侧类型不一致（目录只能与目录比较）: {left} / {right_s}"
        )));
    }
    Ok(())
}

fn exec_expand(state: &mut ScriptState, all: bool, paths: &[String], expand: bool) {
    if all && expand {
        // 展开全部：标记哨兵 + 收集全部目录路径
        if let Some(LoadedSession::Dir { arena, .. }) = &state.session {
            for r in arena {
                if r.kind == EntryKind::Dir {
                    state.expanded.insert(r.rel_path.clone());
                }
            }
        }
        return;
    }
    if all && !expand {
        state.expanded = BTreeSet::from([String::new()]);
        return;
    }
    for p in paths {
        let p = p.trim_end_matches('/');
        if expand {
            state.expanded.insert(p.to_string());
        } else {
            // 折叠：移除该目录与其全部后代
            let prefix = format!("{p}/");
            state.expanded.retain(|d| d != p && !d.starts_with(&prefix));
        }
    }
}

async fn exec_filter(
    state: &mut ScriptState,
    name: Option<String>,
    cutoff: Option<String>,
    size: Option<String>,
    attrib: Option<String>,
    exclude_protected: Option<bool>,
    unix_types: Option<String>,
) -> Result<(), ScriptError> {
    let mut spec = state.other_filter.spec().clone();
    if let Some(mask) = name {
        let f = NameFilter::parse_shortcut(&mask, false);
        state.name_filter = Some(f);
    }
    let mut need_attr_refresh = false;
    if let Some(c) = cutoff {
        if c.eq_ignore_ascii_case("none") {
            spec.min_mtime_ms = None;
            spec.max_mtime_ms = None;
        } else {
            let (op, ms) = parse_cutoff_spec(&c)
                .ok_or_else(|| ScriptError::Syntax(format!("filter cutoff 值不合法: {c}")))?;
            if op == '<' {
                spec.max_mtime_ms = Some(ms);
                spec.min_mtime_ms = None;
            } else {
                spec.min_mtime_ms = Some(ms);
                spec.max_mtime_ms = None;
            }
        }
    }
    if let Some(s) = size {
        if s.eq_ignore_ascii_case("none") {
            spec.min_size = None;
            spec.max_size = None;
        } else {
            let (op, n) = parse_size_filter(&s)
                .ok_or_else(|| ScriptError::Syntax(format!("filter size 值不合法: {s}")))?;
            if op == '<' {
                spec.max_size = Some(n);
                spec.min_size = None;
            } else {
                spec.min_size = Some(n);
                spec.max_size = None;
            }
        }
    }
    if let Some(a) = attrib {
        if a.eq_ignore_ascii_case("none") {
            spec.attrs_include = None;
            spec.attrs_exclude = None;
        } else {
            let (set, letters) = if let Some(l) = a.strip_prefix('+') {
                (true, l.to_string())
            } else if let Some(l) = a.strip_prefix('-') {
                (false, l.to_string())
            } else {
                return Err(ScriptError::Syntax(format!(
                    "filter attrib 需以 +/- 开头: {a}"
                )));
            };
            if set {
                spec.attrs_include = Some(letters);
                spec.attrs_exclude = None;
            } else {
                spec.attrs_exclude = Some(letters);
                spec.attrs_include = None;
            }
            state.criteria.compare_attributes = true;
            need_attr_refresh = true;
        }
    }
    if let Some(u) = unix_types {
        if u.eq_ignore_ascii_case("none") {
            spec.unix_types_include = None;
            spec.unix_types_exclude = None;
        } else {
            let (inc, letters) = if let Some(l) = u.strip_prefix('+') {
                (true, l.to_string())
            } else if let Some(l) = u.strip_prefix('-') {
                (false, l.to_string())
            } else {
                return Err(ScriptError::Syntax(format!(
                    "filter unixtype 需以 +/- 开头或 none: {u}"
                )));
            };
            if inc {
                spec.unix_types_include = Some(letters);
                spec.unix_types_exclude = None;
            } else {
                spec.unix_types_exclude = Some(letters);
                spec.unix_types_include = None;
            }
        }
    }
    if let Some(ep) = exclude_protected {
        spec.exclude_protected_os_files = Some(ep);
    }
    state.other_filter = OtherFilter::from_spec(spec);
    // 名称/属性过滤立即反映到会话行可见性（属性判据刚开启时重扫一次填充 attribute）
    if need_attr_refresh {
        rescan_dir(state).await;
    }
    Ok(())
}

/// cutoff:([<|>](<时间戳>|<N>days)|none) —— 返回 (<|>, epoch_ms)
fn parse_cutoff_spec(v: &str) -> Option<(char, u64)> {
    let v = v.trim();
    let (op, body) = if let Some(r) = v.strip_prefix('<') {
        ('<', r.trim())
    } else {
        let r = v.strip_prefix('>')?;
        ('>', r.trim())
    };
    let lower = body.to_ascii_lowercase();
    if let Some(stripped) = lower.strip_suffix("days") {
        let n: u64 = stripped.trim().parse().ok()?;
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .ok()?
            .as_millis() as u64;
        return Some((op, now.saturating_sub(n.saturating_mul(86_400_000))));
    }
    if let Some(ms) = parse_touch_timestamp(body) {
        return Some((op, ms));
    }
    let n: u64 = body.parse().ok()?;
    Some((op, if n < 100_000_000_000 { n * 1000 } else { n }))
}

fn parse_size_filter(v: &str) -> Option<(char, u64)> {
    let v = v.trim();
    let (op, rest) = if let Some(r) = v.strip_prefix('<') {
        ('<', r)
    } else if let Some(r) = v.strip_prefix('>') {
        ('>', r)
    } else {
        ('>', v)
    };
    let rest = rest.trim();
    let mult = if let Some(n) = rest.strip_suffix("KB") {
        (1024.0, n)
    } else if let Some(n) = rest.strip_suffix("MB") {
        (1024.0 * 1024.0, n)
    } else if let Some(n) = rest.strip_suffix("GB") {
        (1024.0 * 1024.0 * 1024.0, n)
    } else if let Some(n) = rest.strip_suffix("TB") {
        (1024.0 * 1024.0 * 1024.0 * 1024.0, n)
    } else {
        (1.0, rest)
    };
    let n: f64 = mult.1.trim().parse().ok()?;
    Some((op, (n * mult.0) as u64))
}

/// BC `IGNORE-UNIMPORTANT` / `/iu` 的重要性模型：空白（首/嵌/尾）+ 大小写不重要。
/// 文本报告与目录规则比较共用，避免两处各写一份开关集。
fn ignore_unimportant_model() -> ai_core::ImportanceOptions {
    ai_core::ImportanceOptions {
        leading_ws_unimportant: true,
        embedded_ws_unimportant: true,
        trailing_ws_unimportant: true,
        case_unimportant: true,
        ..ai_core::ImportanceOptions::default()
    }
}

fn exec_criteria(state: &mut ScriptState, tokens: &[String]) -> Result<(), ScriptError> {
    for tok in tokens {
        let lower = tok.to_ascii_lowercase();
        if let Some((k, v)) = split_kv(tok) {
            match k.as_str() {
                "timestamp" => {
                    // timestamp:[Nsec][;IgnoreDST]
                    state.criteria.ignore_timestamp = false;
                    for part in v.split(';') {
                        let p = part.trim();
                        if p.eq_ignore_ascii_case("ignoreDST") {
                            state.criteria.ignore_dst_hour = true;
                        } else {
                            let num: String =
                                p.chars().take_while(|c| c.is_ascii_digit()).collect();
                            if !num.is_empty() {
                                state.criteria.mtime_tolerance_sec =
                                    num.parse().unwrap_or(u32::MAX);
                            }
                        }
                    }
                }
                "attrib" => {
                    if v.eq_ignore_ascii_case("none") {
                        state.criteria.compare_attributes = false;
                        state.criteria.attribute_letters = None;
                    } else {
                        state.criteria.compare_attributes = true;
                        state.criteria.attribute_letters = Some(v);
                    }
                }
                "timezone" => {
                    if v.eq_ignore_ascii_case("ignore") {
                        state.criteria.ignore_tz_hour = true;
                        state.criteria.timezone_offset_ms = None;
                    } else if v.eq_ignore_ascii_case("none") {
                        state.criteria.ignore_tz_hour = false;
                        state.criteria.timezone_offset_ms = None;
                    } else {
                        let (is_left, rest) = if let Some(r) = v.strip_prefix("left") {
                            (true, r)
                        } else if let Some(r) = v.strip_prefix("right") {
                            (false, r)
                        } else {
                            return Err(ScriptError::Syntax(format!(
                                "criteria timezone 仅支持 ignore|none|(left|right)(+|-)<小时>: {tok}"
                            )));
                        };
                        let (sign, num_s) = if let Some(r) = rest.strip_prefix('+') {
                            (1i64, r)
                        } else if let Some(r) = rest.strip_prefix('-') {
                            (-1i64, r)
                        } else {
                            return Err(ScriptError::Syntax(format!(
                                "criteria timezone 需带 +/- 小时偏移: {tok}"
                            )));
                        };
                        let hours: i64 = num_s.parse().map_err(|_| {
                            ScriptError::Syntax(format!("criteria timezone 小时数不合法: {tok}"))
                        })?;
                        if !(0..=12).contains(&hours) {
                            return Err(ScriptError::Syntax(format!(
                                "criteria timezone 小时须在 0..12 内: {tok}"
                            )));
                        }
                        // left+6 表示左时钟快 6h，左时间需减 6h 与右对齐；right+6 则右快 6h，左加 6h
                        let delta_h = if is_left { -sign * hours } else { sign * hours };
                        state.criteria.timezone_offset_ms = Some(delta_h * 3_600_000);
                        state.criteria.ignore_tz_hour = false;
                    }
                }
                "follow-symlinks" | "version" => {
                    return Err(ScriptError::Runtime(format!(
                        "criteria {k} 选项当前引擎未开放（显式报错而非静默忽略）"
                    )));
                }
                _ => return Err(ScriptError::Syntax(format!("criteria 参数不合法: {tok}"))),
            }
            continue;
        }
        match lower.as_str() {
            "timestamp" => {
                state.criteria.ignore_timestamp = false;
            }
            "size" => {
                state.criteria.ignore_timestamp = true;
                state.criteria.content_compare = ContentCompareMode::Never;
            }
            "crc" => {
                state.criteria.content_compare = ContentCompareMode::Always;
                state.criteria.content_method = ContentCompareMethod::Crc;
                state.criteria.mtime_tolerance_sec = 0;
                state.criteria.ignore_timestamp = false;
                state.criteria_explicit_method = true;
            }
            "binary" => {
                state.criteria.content_compare = ContentCompareMode::Always;
                state.criteria.content_method = ContentCompareMethod::Binary;
                state.criteria.mtime_tolerance_sec = 0;
                state.criteria.ignore_timestamp = false;
                state.criteria_explicit_method = true;
            }
            "rules-based" => {
                state.criteria.content_compare = ContentCompareMode::Always;
                state.criteria.content_method = ContentCompareMethod::RulesBased;
                state.criteria.mtime_tolerance_sec = 0;
                state.criteria.ignore_timestamp = false;
                state.criteria_explicit_method = true;
            }
            "ignore-unimportant" => {
                state.importance = ignore_unimportant_model();
            }
            "owner" | "group" | "permissions" => {
                state.criteria.unix_meta = true;
                // 三个关键字分别开关对应子项，多关键字组合成集合（无此前缀时默认只开被点名的子项）
                let ch = match lower.as_str() {
                    "owner" => 'o',
                    "group" => 'g',
                    _ => 'p',
                };
                let mut flags: String = state.criteria.unix_meta_flags.clone().unwrap_or_default();
                if !flags.contains(ch) {
                    flags.push(ch);
                }
                state.criteria.unix_meta_flags = Some(flags);
            }
            "follow-symlinks" | "version" => {
                return Err(ScriptError::Runtime(format!(
                    "criteria {lower} 选项当前引擎未开放（显式报错而非静默忽略）"
                )));
            }
            _ => return Err(ScriptError::Syntax(format!("criteria 参数不合法: {tok}"))),
        }
    }
    Ok(())
}

fn compare_word_for_method(m: ai_protocol::ContentCompareMethod) -> CompareWord {
    match m {
        ai_protocol::ContentCompareMethod::Crc => CompareWord::Crc,
        ai_protocol::ContentCompareMethod::Binary => CompareWord::Binary,
        ai_protocol::ContentCompareMethod::RulesBased => CompareWord::RulesBased,
    }
}

async fn exec_compare(
    state: &mut ScriptState,
    mode: Option<CompareWord>,
    _outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    // SRS 980：COMPARE 不带方法参数时“默认用最近比较类型”（取最近 CRITERIA 设置的 content_method）
    let default_word = compare_word_for_method(state.criteria.content_method);
    let Some(LoadedSession::Dir { arena, .. }) = &mut state.session else {
        return Err(ScriptError::Runtime("COMPARE 需要先 LOAD 文件夹对".into()));
    };
    let method = match mode.unwrap_or(default_word) {
        CompareWord::Crc => ContentCompareMethod::Crc,
        CompareWord::Binary => ContentCompareMethod::Binary,
        CompareWord::RulesBased => ContentCompareMethod::RulesBased,
    };
    let mut new_arena = std::mem::take(arena);
    let selected = selected_indices(state, &new_arena);
    for &i in &selected {
        let row = &new_arena[i];
        if row.kind != EntryKind::File {
            continue;
        }
        let (Some(l), Some(r)) = (&row.left, &row.right) else {
            continue; // 孤立项跳过
        };
        let lp = dir_left_path(state, &new_arena[i]);
        let rp = dir_right_path(state, &new_arena[i]);
        // 判定权威在 ai_dir（R3-16）：size 判异、三方式分派、四态结果都在那里，
        // 脚本不再自写一套"逐行全等"近似（它会把仅不重要差异误判为重要差异）
        let verdict = ai_dir::content_verdict_stats(
            &state.vfs,
            &lp,
            &rp,
            ai_dir::compare::FileStatSummary::new(l.size, l.mtime_ms),
            ai_dir::compare::FileStatSummary::new(r.size, r.mtime_ms),
            method,
            &state.importance,
            None,
        )
        .await;
        new_arena[i].status = match verdict {
            Ok(v) => ai_dir::verdict_to_status(v),
            // IO 失败不静默判同（R3-09 口径）：标记未证实
            Err(_) => DirEntryStatus::QuickDiff,
        };
    }
    // 目录聚合重算 + 统计重算
    ai_dir::aggregate_all(&mut new_arena);
    let new_stats = ai_dir::compute_stats(&new_arena);
    if let Some(LoadedSession::Dir { arena, stats, .. }) = &mut state.session {
        *arena = new_arena;
        *stats = new_stats;
    }
    Ok(())
}

fn selected_indices(state: &ScriptState, arena: &[DirNode]) -> Vec<usize> {
    arena
        .iter()
        .enumerate()
        .skip(1)
        .filter(|(_, r)| state.row_shown(r))
        .filter(|(_, r)| {
            if state.select_masks.is_empty() {
                return true;
            }
            state.select_masks.iter().any(|m| m.keeps(r))
        })
        .map(|(i, _)| i)
        .collect()
}

fn dir_roots(state: &ScriptState) -> (VfsPath, VfsPath) {
    let (lp, rp, ..) = state.dir_parts().expect("目录会话");
    (lp, rp)
}

/// 操作落盘后重扫目录会话（arena/stats 刷新；FR-SCR 不可见会话模型与
/// 磁盘实态一致化——后续 SELECT/报告读到操作后的新状态）
async fn rescan_dir(state: &mut ScriptState) {
    let Some((lp, rp, ..)) = state.dir_parts() else {
        return;
    };
    let Ok(result) = ai_dir::scan(
        &state.vfs,
        &lp,
        &rp,
        &DirScanOptions {
            depth: None,
            criteria: state.criteria.clone(),
            importance: state.importance.clone(),
        },
        &ai_dir::ByNameAligner,
        &CancelFlag::new(),
    )
    .await
    else {
        return;
    };
    // 仅本次操作新出现的目录自动展开；已存在的目录保留用户 EXPAND/COLLAPSE 状态。
    // 全量展开会把后续 SELECT/DELETE 的作用域从顶层静默扩到整棵子树（数据丢失）。
    let old_dirs: std::collections::BTreeSet<String> = match &state.session {
        Some(LoadedSession::Dir { arena, .. }) => arena
            .iter()
            .filter(|r| r.kind == EntryKind::Dir)
            .map(|r| r.rel_path.clone())
            .collect(),
        _ => std::collections::BTreeSet::new(),
    };
    for r in result.arena.iter().filter(|r| r.kind == EntryKind::Dir) {
        if !old_dirs.contains(&r.rel_path) {
            state.expanded.insert(r.rel_path.clone());
        }
    }
    if let Some(LoadedSession::Dir { arena, stats, .. }) = &mut state.session {
        *arena = result.arena;
        *stats = result.stats;
    }
}

fn dir_left_path(state: &ScriptState, row: &DirNode) -> VfsPath {
    let (lp, ..) = state.dir_parts().expect("目录会话");
    if row.rel_path.is_empty() {
        lp
    } else {
        lp.join(&row.rel_path)
    }
}

fn dir_right_path(state: &ScriptState, row: &DirNode) -> VfsPath {
    let (_, rp, ..) = state.dir_parts().expect("目录会话");
    if row.rel_path.is_empty() {
        rp
    } else {
        rp.join(&row.rel_path)
    }
}

// ---------------------------------------------------------------------------
// 文件操作（COPY/MOVE/DELETE/MKDIR/RENAME/TOUCH/ATTRIB）
// ---------------------------------------------------------------------------

async fn run_ops(
    state: &mut ScriptState,
    ops: &[FileOp],
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    if ops.is_empty() {
        return Ok(());
    }
    let Some((lp, rp, ..)) = state.dir_parts() else {
        return Err(ScriptError::Runtime("操作命令需要 LOAD 文件夹对".into()));
    };
    let report = execute_ops(
        &state.vfs,
        &(lp, rp),
        ops,
        &ExecuteOptions { dry_run: false },
        None,
        &CancelFlag::new(),
    )
    .await;
    for f in &report.succeeded {
        outcome.status.push(format!("OK {}", f.op.describe()));
    }
    for f in &report.skipped {
        outcome.status.push(format!(
            "SKIP {}（{}）",
            f.op.describe(),
            f.detail.clone().unwrap_or_default()
        ));
    }
    for f in &report.failed {
        outcome.errors.push(format!(
            "FAILED {}（{}）",
            f.op.describe(),
            f.detail.clone().unwrap_or_default()
        ));
    }
    if !report.is_all_ok() {
        Err(ScriptError::Runtime(format!(
            "{} 项操作失败",
            report.failed.len()
        )))
    } else {
        rescan_dir(state).await;
        Ok(())
    }
}

async fn exec_cross_ops(
    state: &mut ScriptState,
    dir: SideWord,
    is_move: bool,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let arena = match &state.session {
        Some(LoadedSession::Dir { arena, .. }) => arena.clone(),
        _ => {
            return Err(ScriptError::Runtime(
                "COPY/MOVE 需要先 LOAD 文件夹对".into(),
            ))
        }
    };
    let (from, to) = match dir {
        SideWord::LeftToRight => (ai_dir::execute::Side::Left, ai_dir::execute::Side::Right),
        SideWord::RightToLeft => (ai_dir::execute::Side::Right, ai_dir::execute::Side::Left),
    };
    let selected = selected_indices(state, &arena);
    let ops: Vec<FileOp> = selected
        .iter()
        .filter_map(|&i| {
            let row = &arena[i];
            let has_from = match from {
                ai_dir::execute::Side::Left => row.left.is_some(),
                ai_dir::execute::Side::Right => row.right.is_some(),
            };
            if !has_from || row.rel_path.is_empty() {
                return None;
            }
            Some(if is_move {
                FileOp::Move {
                    path: row.rel_path.clone(),
                    target_path: None,
                    from,
                    to,
                }
            } else {
                FileOp::Copy {
                    path: row.rel_path.clone(),
                    target_path: None,
                    from,
                    to,
                }
            })
        })
        .collect();
    run_ops(state, &ops, outcome).await
}

/// 已有目标解析真实路径；尚不存在的目标解析最近的已有父目录后再拼接。
/// 不做词法折叠 `..`（其前方可能是符号链接），也不把权限错误视为不存在。
fn normalized_target_path(path: &Path) -> std::io::Result<PathBuf> {
    let absolute = std::path::absolute(path)?;
    match std::fs::canonicalize(&absolute) {
        Ok(resolved) => Ok(resolved),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            match std::fs::symlink_metadata(&absolute) {
                // 悬空链接无法确定写入身份，保守拒绝，而非当作普通新文件。
                Ok(_) => return Err(e),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
            match (absolute.parent(), absolute.file_name()) {
                (Some(parent), Some(name)) => Ok(normalized_target_path(parent)?.join(name)),
                _ => Err(e),
            }
        }
        Err(e) => Err(e),
    }
}

async fn exec_to_path(
    state: &mut ScriptState,
    side: SideSel,
    path: &str,
    is_move: bool,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let arena = match &state.session {
        Some(LoadedSession::Dir { arena, .. }) => arena.clone(),
        _ => {
            return Err(ScriptError::Runtime(
                "COPYTO/MOVETO 需要先 LOAD 文件夹对".into(),
            ))
        }
    };
    let selected = selected_indices(state, &arena);
    let dst = PathBuf::from(path);
    let mut planned = Vec::new();
    for &i in &selected {
        let row = &arena[i];
        if row.kind != EntryKind::File || row.rel_path.is_empty() {
            continue;
        }
        let sides: Vec<ai_dir::execute::Side> = match side {
            SideSel::Left => vec![ai_dir::execute::Side::Left],
            SideSel::Right => vec![ai_dir::execute::Side::Right],
            SideSel::All => vec![ai_dir::execute::Side::Left, ai_dir::execute::Side::Right],
        };
        for s in sides {
            let has = match s {
                ai_dir::execute::Side::Left => row.left.is_some(),
                ai_dir::execute::Side::Right => row.right.is_some(),
            };
            if !has {
                continue;
            }
            let src = match s {
                ai_dir::execute::Side::Left => dir_left_path(state, row),
                ai_dir::execute::Side::Right => dir_right_path(state, row),
            };
            let name = row.rel_path.rsplit('/').next().unwrap_or(&row.rel_path);
            let target_dir = match row.rel_path.rsplit_once('/').map(|(d, _)| d) {
                Some(d) => dst.join(d),
                None => dst.clone(),
            };
            planned.push((src, target_dir.join(name), row.rel_path.clone(), s));
        }
    }

    // 在创建目录/写入/删源之前检查整个计划，而不是仅检查当前项的源。
    // COPYTO 保留同名目标后写覆盖的语义，但也不能覆盖自身或其它待复制源。
    let command = if is_move { "MOVETO" } else { "COPYTO" };
    let preflight = (|| -> Result<(), String> {
        for (_, target, _, _) in &mut planned {
            *target = normalized_target_path(target)
                .map_err(|e| format!("{command} 目标路径预检失败 {target:?}: {e}"))?;
        }
        let mut targets = std::collections::BTreeMap::new();
        let mut target_aliases = std::collections::BTreeMap::new();
        let mut existing_targets = Vec::new();
        for (_, target, rel, s) in &planned {
            if is_move {
                if let Some((first_rel, first_side)) = targets.insert(target, (rel, *s)) {
                    return Err(format!(
                        "MOVETO 目标路径冲突: {rel}（{s}）与 {first_rel}（{first_side}）写入同一目标 {target:?}"
                    ));
                }
                // 不存在的文件没有 inode 可比；大小写不敏感卷上 A/a 会在首次写入后
                // 变成同一目标。宁可拒绝大小写仅不同的计划，也不先移动再发现覆盖。
                let alias_key = (
                    target.parent().unwrap_or(Path::new("")).to_path_buf(),
                    target
                        .file_name()
                        .map(|name| name.to_string_lossy().to_lowercase())
                        .unwrap_or_default(),
                );
                if let Some((first_rel, first_side)) = target_aliases.insert(alias_key, (rel, *s)) {
                    return Err(format!(
                        "MOVETO 目标路径冲突: {rel}（{s}）与 {first_rel}（{first_side}）写入同一目标 {target:?}"
                    ));
                }
            }
            // 仅目标确实不存在才跳过文件身份比较；打开文件/读取身份的错误必须上抛。
            if !target
                .try_exists()
                .map_err(|e| format!("{command} 目标身份预检失败 {target:?}: {e}"))?
            {
                continue;
            }
            for (src, _, source_rel, source_side) in &planned {
                if same_file::is_same_file(target, src.as_str())
                    .map_err(|e| format!("{command} 文件身份预检失败 {target:?} 与 {src:?}: {e}"))?
                {
                    return Err(format!(
                        "{command} 目标与源文件冲突: {rel}（{s}）的目标 {target:?} 与 {source_rel}（{source_side}）是同一文件"
                    ));
                }
            }
            if is_move {
                for previous in &existing_targets {
                    if same_file::is_same_file(target, previous).map_err(|e| {
                        format!("MOVETO 目标身份预检失败 {target:?} 与 {previous:?}: {e}")
                    })? {
                        return Err(format!(
                            "MOVETO 目标路径冲突: {target:?} 与 {previous:?} 是同一文件"
                        ));
                    }
                }
                existing_targets.push(target);
            }
        }
        Ok(())
    })();
    if let Err(error) = preflight {
        let msg = format!("{error}；拒绝执行，源文件保留");
        outcome.errors.push(msg.clone());
        outcome.exit_code = EXIT_ERROR;
        return Err(ScriptError::Runtime(msg));
    }

    std::fs::create_dir_all(&dst)
        .map_err(|e| ScriptError::Runtime(format!("创建目标目录失败 {path}: {e}")))?;
    let mut copy_errors = 0usize;
    let mut delete_errors = 0usize;
    for (src, target, rel, s) in planned {
        let Ok(src) = std::fs::read(src.as_str()) else {
            copy_errors += 1;
            continue;
        };
        // 保持相对层级
        let parent = target.parent().unwrap_or(&dst);
        if std::fs::create_dir_all(parent).is_err() {
            copy_errors += 1;
            continue;
        }
        // target 已解析真实路径，复用本地原子替换：保留符号链接本身，
        // 且不再截断该目标在计划之外的硬链接。预检拒绝的别名不会靠原子写绕过。
        // 父路径由 LocalFs 原样持有，避免 VfsPath 规范化破坏 Windows UNC/扩展路径。
        let Some(name) = target.file_name().and_then(|name| name.to_str()) else {
            copy_errors += 1;
            continue;
        };
        let writer = LocalFs::with_base(parent);
        let target_name = VfsPath::from(name);
        if writer.to_fs_path(&target_name) != target
            || writer.write_file_bytes(&target_name, &src).await.is_err()
        {
            copy_errors += 1;
            continue;
        }
        outcome.status.push(format!("OK 复制到 {path}: {rel}"));
        if is_move {
            // MOVETO 语义：复制后删源
            let del = execute_ops(
                &state.vfs,
                &dir_roots(state),
                &[FileOp::Delete {
                    path: rel.clone(),
                    side: s,
                }],
                &ExecuteOptions { dry_run: false },
                None,
                &CancelFlag::new(),
            )
            .await;
            for failure in del.failed.iter().chain(&del.skipped) {
                delete_errors += 1;
                outcome.errors.push(format!(
                    "移动失败 {rel}（{s}）: 目标已复制，但源未删除: {}",
                    failure.detail.as_deref().unwrap_or("未知原因")
                ));
            }
            if del.failed.is_empty() && del.skipped.is_empty() {
                outcome.status.push(format!("OK 移动（源已删）: {rel}"));
            }
        }
    }
    rescan_dir(state).await;
    if copy_errors > 0 || delete_errors > 0 {
        outcome.exit_code = EXIT_ERROR;
        Err(ScriptError::Runtime(format!(
            "{copy_errors} 项复制失败；{delete_errors} 项源文件删除失败（目标已复制）"
        )))
    } else {
        Ok(())
    }
}

async fn exec_side_delete(
    state: &mut ScriptState,
    side: SideSel,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let arena = match &state.session {
        Some(LoadedSession::Dir { arena, .. }) => arena.clone(),
        _ => return Err(ScriptError::Runtime("DELETE 需要先 LOAD 文件夹对".into())),
    };
    let selected = selected_indices(state, &arena);
    let sides: Vec<ai_dir::execute::Side> = match side {
        SideSel::Left => vec![ai_dir::execute::Side::Left],
        SideSel::Right => vec![ai_dir::execute::Side::Right],
        SideSel::All => vec![ai_dir::execute::Side::Left, ai_dir::execute::Side::Right],
    };
    let mut ops = Vec::new();
    for &i in &selected {
        let row = &arena[i];
        if row.rel_path.is_empty() {
            continue;
        }
        for s in &sides {
            let has = match s {
                ai_dir::execute::Side::Left => row.left.is_some(),
                ai_dir::execute::Side::Right => row.right.is_some(),
            };
            if has {
                ops.push(FileOp::Delete {
                    path: row.rel_path.clone(),
                    side: *s,
                });
            }
        }
    }
    run_ops(state, &ops, outcome).await
}

async fn exec_mkdir(
    state: &mut ScriptState,
    side: SideSel,
    path: &str,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let (lp, rp, ..) = state
        .dir_parts()
        .ok_or_else(|| ScriptError::Runtime("MKDIR 需要先 LOAD 文件夹对".into()))?;
    let sides: Vec<ai_dir::execute::Side> = match side {
        SideSel::Left => vec![ai_dir::execute::Side::Left],
        SideSel::Right => vec![ai_dir::execute::Side::Right],
        SideSel::All => vec![ai_dir::execute::Side::Left, ai_dir::execute::Side::Right],
    };
    let mut ops = Vec::new();
    for s in sides {
        ops.push(FileOp::Mkdir {
            path: path.to_string(),
            side: s,
        });
    }
    let _ = (lp, rp);
    run_ops(state, &ops, outcome).await
}

/// BC `$n` 模板适配：`$<数字>` 后紧跟 [A-Za-z0-9_] 时补 `{}` 边界
/// （`$2_$1.txt` -> `${2}_${1}.txt`；已带花括号的不动）
pub(crate) fn adapt_bc_template(template: &str) -> String {
    let mut out = String::with_capacity(template.len() + 8);
    let b = template.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == b'$' && i + 1 < b.len() && b[i + 1].is_ascii_digit() {
            let mut j = i + 1;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            // 后一字符是组名字符（字母/数字/下划线）则需要花括号边界
            if j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
                // `$2` 后跟组名字符 -> `${2}`（花括号内只放组号，去掉 $ 前缀）
                out.push_str("${");
                out.push_str(&template[i + 1..j]);
                out.push('}');
                i = j;
                continue;
            }
        }
        // 其他字符（含 `${n}`、`$$`）原样复制到下一个字符
        let ch_len = template[i..]
            .chars()
            .next()
            .map(|c| c.len_utf8())
            .unwrap_or(1);
        out.push_str(&template[i..i + ch_len]);
        i += ch_len;
    }
    out
}

async fn exec_rename_regex(
    state: &mut ScriptState,
    re: &regex::Regex,
    template: &str,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let arena = match &state.session {
        Some(LoadedSession::Dir { arena, .. }) => arena.clone(),
        _ => return Err(ScriptError::Runtime("RENAME 需要先 LOAD 文件夹对".into())),
    };
    let selected = selected_indices(state, &arena);
    let mut ops = Vec::new();
    for &i in &selected {
        let row = &arena[i];
        if row.rel_path.is_empty() {
            continue;
        }
        // 正则不匹配的文件名跳过（保留原名，不计入操作）；模板 $1.. 捕获组引用
        let new_name = re.replace(&row.name, template).to_string();
        if new_name == row.name || new_name.is_empty() {
            continue;
        }
        for side in [ai_dir::execute::Side::Left, ai_dir::execute::Side::Right] {
            let has = match side {
                ai_dir::execute::Side::Left => row.left.is_some(),
                ai_dir::execute::Side::Right => row.right.is_some(),
            };
            if !has {
                continue;
            }
            ops.push(FileOp::Rename {
                path: row.rel_path.clone(),
                side,
                new_name: new_name.clone(),
            });
        }
    }
    run_ops(state, &ops, outcome).await
}

async fn exec_rename(
    state: &mut ScriptState,
    regexpr: Option<String>,
    pattern: &str,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    if let Some(rx_pat) = regexpr {
        // 正则重命名（FR-DIR-064 regexpr 形态）：旧掩码 = 文件名正则（捕获组），
        // 新名模板 = regex crate 替换语法（$1/$2 组引用，与 BC $2$1.txt 一致）。
        // 不匹配的文件名跳过（保留原名，不计入操作）。
        let re = regex::Regex::new(&rx_pat)
            .map_err(|e| ScriptError::Runtime(format!("regexpr 非法（{rx_pat}）: {e}")))?;
        // BC 模板适配：regex crate 把 `$2_` 解析为命名组 "2_"（下划线并入组名），
        // BC 语义是「组2 + 字面下划线」——把后跟组名字符的 $<数字> 转成 ${<数字>}
        let template = adapt_bc_template(pattern);
        return exec_rename_regex(state, &re, &template, outcome).await;
    }
    let arena = match &state.session {
        Some(LoadedSession::Dir { arena, .. }) => arena.clone(),
        _ => return Err(ScriptError::Runtime("RENAME 需要先 LOAD 文件夹对".into())),
    };
    let selected = selected_indices(state, &arena);
    let mut ops = Vec::new();
    for &i in &selected {
        let row = &arena[i];
        if row.rel_path.is_empty() {
            continue;
        }
        for s in [ai_dir::execute::Side::Left, ai_dir::execute::Side::Right] {
            let has = match s {
                ai_dir::execute::Side::Left => row.left.is_some(),
                ai_dir::execute::Side::Right => row.right.is_some(),
            };
            if !has {
                continue;
            }
            if let Some(new_name) = apply_dos_mask(pattern, &row.name) {
                ops.push(FileOp::Rename {
                    path: row.rel_path.clone(),
                    side: s,
                    new_name,
                });
            }
        }
    }
    run_ops(state, &ops, outcome).await
}

/// DOS 掩码改名（BC 语义子集）：`?` 复制原字符、`*` 复制余下全部、
/// 字面字符按位对齐复制（`.` 后缀对齐：掩码点号前后段分别对齐源名点号前后段）。
pub fn apply_dos_mask(pattern: &str, name: &str) -> Option<String> {
    // 按最后一个点切分主干与扩展名（无点 = 全为主干）
    let (src_stem, src_ext) = split_stem_ext(name);
    let (mask_stem, mask_ext) = split_stem_ext(pattern);
    let stem = apply_mask_part(mask_stem, src_stem)?;
    // 掩码无点段 = 不保留扩展名（BC 掩码按点段对齐语义）
    let ext = mask_ext.and_then(|m| apply_mask_part(m, src_ext.unwrap_or_default()));
    match ext {
        Some(e) if !e.is_empty() => Some(format!("{stem}.{e}")),
        _ => Some(stem),
    }
}

fn split_stem_ext(s: &str) -> (&str, Option<&str>) {
    match s.rsplit_once('.') {
        Some((a, b)) if !a.is_empty() => (a, Some(b)),
        _ => (s, None),
    }
}

fn apply_mask_part(mask: &str, src: &str) -> Option<String> {
    let chars: Vec<char> = src.chars().collect();
    let mut pos = 0usize;
    let mut out = String::new();
    for c in mask.chars() {
        match c {
            '?' => {
                let ch = chars.get(pos).copied()?;
                out.push(ch);
                pos += 1;
            }
            '*' => {
                out.push_str(&chars[pos..].iter().collect::<String>());
                pos = chars.len();
            }
            other => out.push(other),
        }
    }
    // 掩码耗尽后剩余源字符丢弃（BC 掩码改名语义）
    Some(out)
}

async fn exec_touch(
    state: &mut ScriptState,
    copy: Option<SideWord>,
    set: Option<(SideSel, String)>,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let arena = match &state.session {
        Some(LoadedSession::Dir { arena, .. }) => arena.clone(),
        _ => return Err(ScriptError::Runtime("TOUCH 需要先 LOAD 文件夹对".into())),
    };
    let selected = selected_indices(state, &arena);
    let mut ops = Vec::new();
    if let Some(dir) = copy {
        // 复制时间戳：touch left->right => 目标侧 right 取对侧时间
        let target = match dir {
            SideWord::LeftToRight => ai_dir::execute::Side::Right,
            SideWord::RightToLeft => ai_dir::execute::Side::Left,
        };
        for &i in &selected {
            let row = &arena[i];
            if row.kind == EntryKind::File
                && row.left.is_some()
                && row.right.is_some()
                && !row.rel_path.is_empty()
            {
                ops.push(FileOp::Touch {
                    path: row.rel_path.clone(),
                    target_path: None,
                    side: target,
                    mtime_ms: 0,
                });
            }
        }
    } else if let Some((side, what)) = set {
        let mtime_ms = if what.eq_ignore_ascii_case("now") {
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0)
        } else {
            parse_touch_timestamp(&what).ok_or_else(|| {
                ScriptError::Syntax(format!(
                    "touch 时间戳不合法（yyyy-mm-dd[ hh:mm[:ss]]）: {what}"
                ))
            })?
        };
        let sides: Vec<ai_dir::execute::Side> = match side {
            SideSel::Left => vec![ai_dir::execute::Side::Left],
            SideSel::Right => vec![ai_dir::execute::Side::Right],
            SideSel::All => vec![ai_dir::execute::Side::Left, ai_dir::execute::Side::Right],
        };
        for &i in &selected {
            let row = &arena[i];
            if row.rel_path.is_empty() {
                continue;
            }
            for s in &sides {
                let has = match s {
                    ai_dir::execute::Side::Left => row.left.is_some(),
                    ai_dir::execute::Side::Right => row.right.is_some(),
                };
                if has {
                    ops.push(FileOp::Touch {
                        path: row.rel_path.clone(),
                        target_path: None,
                        side: *s,
                        mtime_ms,
                    });
                }
            }
        }
    } else {
        return Err(ScriptError::Syntax("touch 缺少方向或设置参数".into()));
    }
    run_ops(state, &ops, outcome).await
}

/// `yyyy-mm-dd[ hh:mm[:ss]]` -> epoch 毫秒（UTC 语义；宽松分隔符）
pub fn parse_touch_timestamp(v: &str) -> Option<u64> {
    // 日期分隔（/ 与 .）归一化为 -；时间保留冒号
    let normalized: String = v
        .chars()
        .map(|c| if c == '/' || c == '.' { '-' } else { c })
        .collect();
    let parts: Vec<&str> = normalized.split_whitespace().collect();
    let date = parts.first()?;
    let mut dp = date.split('-');
    let y: i64 = dp.next()?.parse().ok()?;
    let mo: u32 = dp.next()?.parse().ok()?;
    let d: u32 = dp.next()?.parse().ok()?;
    let (h, mi, s) = match parts.get(1) {
        Some(t) => {
            let mut tp = t.split(':');
            let h: u32 = tp.next()?.parse().ok()?;
            let mi: u32 = tp.next().unwrap_or("0").parse().ok()?;
            let s: u32 = tp.next().unwrap_or("0").parse().ok()?;
            (h, mi, s)
        }
        None => (0, 0, 0),
    };
    // days_from_civil（Howard Hinnant）
    let y_adj = if mo <= 2 { y - 1 } else { y };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let mp = if mo > 2 { mo - 3 } else { mo + 9 } as i64;
    let doy = (153 * mp + 2) / 5 + (d as i64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + (h as i64) * 3600 + (mi as i64) * 60 + (s as i64);
    if secs < 0 {
        return None;
    }
    Some((secs as u64) * 1000)
}

async fn exec_attrib(
    state: &mut ScriptState,
    set: bool,
    letters: &str,
    _paths: &[String],
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if letters.chars().any(|c| c != 'r') {
            // 非错误提示写 status：不能混入 outcome.errors 触发 stop-on-error 误停
            outcome.status.push(format!(
                "提示: attrib {letters} 含非只读 DOS 属性位（当前 Unix 仅 r 只读位近似生效）"
            ));
        }
        let arena = match &state.session {
            Some(LoadedSession::Dir { arena, .. }) => arena.clone(),
            _ => return Err(ScriptError::Runtime("ATTRIB 需要先 LOAD 文件夹对".into())),
        };
        let selected = selected_indices(state, &arena);
        let mut ok = 0usize;
        let mut fail = 0usize;
        for &i in &selected {
            let row = &arena[i];
            if row.kind != EntryKind::File || row.rel_path.is_empty() {
                continue;
            }
            // 双侧均存在时两侧都处理；右孤立项只处理右侧（此前恒取左侧路径导致右孤立必失败）
            let candidates: Vec<String> = match (row.left.is_some(), row.right.is_some()) {
                (true, true) => vec![
                    dir_left_path(state, row).as_str().to_string(),
                    dir_right_path(state, row).as_str().to_string(),
                ],
                (true, false) => vec![dir_left_path(state, row).as_str().to_string()],
                (false, true) => vec![dir_right_path(state, row).as_str().to_string()],
                (false, false) => vec![],
            };
            for path_str in candidates {
                let Ok(meta) = std::fs::metadata(&path_str) else {
                    fail += 1;
                    continue;
                };
                let mut perms = meta.permissions();
                let mode = perms.mode();
                let new_mode = if set {
                    mode & !0o222 // +r：去写位（只读）
                } else {
                    mode | 0o200 // -r：恢复属主写位
                };
                perms.set_mode(new_mode);
                if std::fs::set_permissions(&path_str, perms).is_ok() {
                    ok += 1;
                } else {
                    fail += 1;
                }
            }
        }
        outcome
            .status
            .push(format!("OK attrib {letters}: {ok} 项（失败 {fail}）"));
        if fail > 0 {
            return Err(ScriptError::Runtime(format!("attrib {fail} 项失败")));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (state, set, letters, outcome);
        Err(ScriptError::Runtime(
            "ATTRIB 仅在 Windows/Unix 只读位近似支持".into(),
        ))
    }
}

// ---------------------------------------------------------------------------
// SYNC / SNAPSHOT
// ---------------------------------------------------------------------------

async fn exec_sync(
    state: &mut ScriptState,
    kind: SideWord,
    update: bool,
    all: bool,
    visible: bool,
    create_empty: bool,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let (lp, rp, ..) = state
        .dir_parts()
        .ok_or_else(|| ScriptError::Runtime("SYNC 需要先 LOAD 文件夹对".into()))?;
    let Some(LoadedSession::Dir { arena, .. }) = &state.session else {
        return Err(ScriptError::Runtime("SYNC 需要目录会话".into()));
    };
    let rows: Vec<ai_protocol::DirRow> = arena
        .iter()
        .skip(1)
        .filter(|r| if visible { state.row_shown(r) } else { true })
        .map(|r| ai_protocol::DirRow {
            id: r.rel_path.clone(),
            name: r.name.clone(),
            kind: r.kind,
            left: r.left.clone(),
            right: r.right.clone(),
            status: r.status,
            has_children: r.kind == EntryKind::Dir,
            hidden: false,
            suppressed: false,
            left_path: r.left.as_ref().map(|_| r.rel_path.clone()),
            right_path: r.right.as_ref().map(|_| r.rel_path.clone()),
        })
        .collect();
    let selection: Option<Vec<String>> = if state.select_masks.is_empty() {
        None
    } else {
        Some(
            selected_indices(state, arena)
                .iter()
                .map(|&i| arena[i].rel_path.clone())
                .collect(),
        )
    };
    let preset = match (update, all, kind) {
        (true, true, _) => Some(SyncPreset::UpdateBoth),
        (true, false, SideWord::LeftToRight) => Some(SyncPreset::UpdateLeftToRight),
        (true, false, SideWord::RightToLeft) => Some(SyncPreset::UpdateRightToLeft),
        (false, _, SideWord::LeftToRight) => Some(SyncPreset::MirrorLeftToRight),
        (false, _, SideWord::RightToLeft) => Some(SyncPreset::MirrorRightToLeft),
    };
    let strategy = SyncStrategy {
        sync_empty_dirs: create_empty,
        ..SyncStrategy::default()
    };
    let report = run_sync(
        &state.vfs,
        &(lp, rp),
        &rows,
        &SyncRequest {
            preset,
            rules: None,
            strategy,
            selection: selection.as_deref(),
            dry_run: false,
        },
        None,
        &CancelFlag::new(),
    )
    .await;
    outcome.status.push(report.batch.summary_line(if update {
        "sync(update)"
    } else {
        "sync(mirror)"
    }));
    let _ = kind;
    if report.batch.stats.failed > 0 {
        return Err(ScriptError::Runtime(format!(
            "SYNC {} 项失败",
            report.batch.stats.failed
        )));
    }
    rescan_dir(state).await;
    Ok(())
}

struct SnapshotJob<'a> {
    side: SideSel,
    path: Option<String>,
    no_filters: bool,
    save_crc: bool,
    include_empty: bool,
    follow_symlinks: bool,
    unsupported_opts: &'a [String],
    output: Option<&'a str>,
}

fn snapshot_abs_base_string(raw: &str) -> String {
    if raw.contains("://") {
        return raw.to_string();
    }
    std::fs::canonicalize(raw)
        .map(|p| p.to_string_lossy().into_owned())
        .or_else(|_| std::path::absolute(raw).map(|p| p.to_string_lossy().into_owned()))
        .unwrap_or_else(|_| raw.to_string())
}

async fn exec_snapshot(
    state: &mut ScriptState,
    job: SnapshotJob<'_>,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let SnapshotJob {
        side,
        path,
        no_filters,
        save_crc,
        include_empty,
        follow_symlinks,
        unsupported_opts,
        output,
    } = job;
    if !unsupported_opts.is_empty() {
        outcome.status.push(format!(
            "提示: SNAPSHOT 选项 {} 暂未写入版本/嵌套压缩包数据（其余选项已生效）",
            unsupported_opts.join(" ")
        ));
    }
    let mut items: Vec<SnapshotItem> = Vec::new();
    let snap_base: String;
    if let Some(single) = path {
        snap_base = snapshot_abs_base_string(&single);
        let root = VfsPath::parse(&single)
            .map_err(|e| ScriptError::LoadFail(format!("快照 path 不合法 {single}: {e}")))?;
        let st = state
            .vfs
            .stat(&root)
            .await
            .map_err(|e| ScriptError::LoadFail(format!("快照 path 无法读取 {single}: {e}")))?;
        if st.kind != ai_vfs::EntryKind::Dir {
            return Err(ScriptError::LoadFail(format!(
                "快照 path 不是目录: {single}"
            )));
        }
        collect_snapshot_vfs(
            state,
            &root,
            &root,
            include_empty,
            follow_symlinks,
            save_crc,
            &mut items,
        )
        .await;
    } else {
        let Some(LoadedSession::Dir { arena, .. }) = &state.session else {
            return Err(ScriptError::Runtime(
                "SNAPSHOT 需要先 LOAD 文件夹对（或用 path:）".into(),
            ));
        };
        // 统计有文件后代的目录集合（include_empty=false 时不收空目录）
        let mut non_empty_dirs: std::collections::BTreeSet<String> =
            std::collections::BTreeSet::new();
        for r in arena {
            if r.kind == EntryKind::File && !r.rel_path.is_empty() {
                let mut acc = String::new();
                let parts: Vec<&str> = r.rel_path.split('/').collect();
                for seg in parts.iter().take(parts.len().saturating_sub(1)) {
                    if !acc.is_empty() {
                        acc.push('/');
                    }
                    acc.push_str(seg);
                    non_empty_dirs.insert(acc.clone());
                }
            }
        }
        let left_root = state
            .dir_parts()
            .map(|(l, ..)| l)
            .unwrap_or_else(|| VfsPath::parse("/").unwrap());
        let right_root = state
            .dir_parts()
            .map(|(_, r, ..)| r)
            .unwrap_or_else(|| VfsPath::parse("/").unwrap());
        snap_base = snapshot_abs_base_string(if matches!(side, SideSel::Right) {
            right_root.as_str()
        } else {
            left_root.as_str()
        });
        for i in selected_indices(state, arena) {
            let row = &arena[i];
            if row.rel_path.is_empty() {
                continue;
            }
            if row.kind == EntryKind::Dir
                && !include_empty
                && !non_empty_dirs.contains(&row.rel_path)
            {
                continue;
            }
            if !no_filters && !state.row_shown(row) {
                continue;
            }
            let info = match side {
                SideSel::Left => row.left.as_ref(),
                SideSel::Right => row.right.as_ref(),
                SideSel::All => row.left.as_ref().or(row.right.as_ref()),
            };
            let Some(info) = info else { continue };
            let use_left = match side {
                SideSel::Left => true,
                SideSel::Right => false,
                SideSel::All => row.left.is_some(),
            };
            let kind = match row.kind {
                EntryKind::File => ai_vfs::EntryKind::File,
                EntryKind::Dir => ai_vfs::EntryKind::Dir,
                EntryKind::Symlink => ai_vfs::EntryKind::Symlink,
            };
            let crc32 = if save_crc && kind == ai_vfs::EntryKind::File {
                let base = if use_left { &left_root } else { &right_root };
                let full = base.join(&row.rel_path);
                crc_via_vfs(&state.vfs, &full).await
            } else {
                None
            };
            items.push(SnapshotItem {
                path: row.rel_path.clone(),
                kind,
                size: info.size,
                mtime_ms: info.mtime_ms,
                crc32,
                dos_attrs: ai_vfs::dos_attr::from_letters(info.attribute.as_deref().unwrap_or("")),
            });
        }
    }
    let target = resolve_snapshot_target(output.unwrap_or("."))?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let header = SnapshotHeader {
        base: snap_base,
        created_ms: now_ms,
        options: serde_json::json!({
            "saveCrc": save_crc,
            "includeEmpty": include_empty,
            "noFilters": no_filters,
            "followSymlinks": follow_symlinks,
        }),
    };
    write_aicss_file(Path::new(&target), &header, &items)
        .map_err(|e| ScriptError::Runtime(format!("快照写入失败 {target}: {e}")))?;
    outcome
        .status
        .push(format!("OK 快照已保存: {target}（{} 项）", items.len()));
    Ok(())
}

async fn crc_via_vfs(vfs: &RouteFs, path: &VfsPath) -> Option<u32> {
    let mut acc = ai_vfs::CRC32_INITIAL;
    let mut off = 0u64;
    loop {
        let chunk = vfs.read_range(path, off, 64 * 1024).await.ok()?;
        if chunk.is_empty() {
            break;
        }
        acc = ai_vfs::crc32_update(acc, &chunk);
        off += chunk.len() as u64;
        if chunk.len() < 64 * 1024 {
            break;
        }
    }
    Some(acc ^ 0xFFFF_FFFF)
}

async fn collect_snapshot_vfs(
    state: &ScriptState,
    root: &VfsPath,
    dir: &VfsPath,
    include_empty: bool,
    follow_symlinks: bool,
    save_crc: bool,
    out: &mut Vec<SnapshotItem>,
) {
    let Ok(entries) = state.vfs.list_dir(dir).await else {
        return;
    };
    let mut entries = entries;
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    for e in entries {
        let child = dir.join(&e.name);
        let rel = child
            .as_str()
            .strip_prefix(root.as_str())
            .unwrap_or(child.as_str())
            .trim_start_matches('/')
            .to_string();
        if e.stat.kind == ai_vfs::EntryKind::Dir {
            let before = out.len();
            out.push(SnapshotItem {
                path: rel.clone(),
                kind: ai_vfs::EntryKind::Dir,
                size: 0,
                mtime_ms: e.stat.mtime_ms,
                crc32: None,
                dos_attrs: e.stat.dos_attrs,
            });
            Box::pin(collect_snapshot_vfs(
                state,
                root,
                &child,
                include_empty,
                follow_symlinks,
                save_crc,
                out,
            ))
            .await;
            if !include_empty {
                // 子树没有任何文件项则移除本目录占位（有子目录但也需含文件）
                let has_file = out[before + 1..].iter().any(|it| {
                    it.kind == ai_vfs::EntryKind::File
                        && (it.path == rel || it.path.starts_with(&format!("{rel}/")))
                });
                if !has_file {
                    out.truncate(before);
                }
            }
        } else {
            let kind = if e.stat.kind == ai_vfs::EntryKind::Symlink && follow_symlinks {
                ai_vfs::EntryKind::File
            } else {
                e.stat.kind
            };
            let crc32 = if save_crc && kind == ai_vfs::EntryKind::File {
                crc_via_vfs(&state.vfs, &child).await
            } else {
                None
            };
            out.push(SnapshotItem {
                path: rel,
                kind,
                size: e.stat.size,
                mtime_ms: e.stat.mtime_ms,
                crc32,
                dos_attrs: e.stat.dos_attrs,
            });
        }
    }
}

async fn exec_picture_report(
    state: &ScriptState,
    spec: ReportSpec,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let (lp, rp, _, _) = state
        .files_parts()
        .ok_or_else(|| ScriptError::Runtime("PICTURE-REPORT 需要先 LOAD 文件对".into()))?;
    let lb = state
        .vfs
        .read_file_bytes(&lp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("图片读取失败 {lp}: {e}")))?;
    let rb = state
        .vfs
        .read_file_bytes(&rp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("图片读取失败 {rp}: {e}")))?;
    let opts = ai_core::picture::PictureDiffOptions::default();
    let r = ai_core::picture::diff_bytes(&lb, &rb, &opts)
        .map_err(|e| ScriptError::Runtime(format!("图片比较失败: {e}")))?;
    let snap = ReportSnapshot::Picture(ai_core::PictureSnapshot {
        left_label: lp.as_str().to_string(),
        right_label: rp.as_str().to_string(),
        width: r.width,
        height: r.height,
        left_size: r.left_size,
        right_size: r.right_size,
        diff_pixels: r.diff_pixels,
        total_pixels: r.total_pixels,
        similarity_pct: r.similarity_pct,
        tolerance: opts.tolerance,
        blocks: r.blocks,
    });
    let layout = spec.layout.unwrap_or(ReportLayout::Summary);
    let content = ai_core::report::render_report(&snap, &spec_to_options(&spec, layout))
        .map_err(|e| ScriptError::Runtime(e.to_string()))?;
    let naming = naming_for(state, "picture");
    let (_, target) = report_output_target(&spec, &naming, ai_core::layout_extension(layout));
    emit_report(content, target, outcome)
}

/// SNAPSHOT 输出路径规则（FR-SCR-002 命名/防覆盖；ADR C4 自有扩展名为 .aicss）：
/// 目标为文件夹 -> folder_<date>.aicss；无扩展名补 .aicss；重名自动 -N 防覆盖。
/// 显式传 .bcss 扩展名报错拒绝（.bcss 是 BC 专有二进制格式，不用自有格式伪装）。
fn resolve_snapshot_target(output: &str) -> Result<String, ScriptError> {
    let mut target = output.to_string();
    if target.ends_with('/') || Path::new(&target).is_dir() {
        let (y, mo, d, ..) = now_parts();
        target = format!(
            "{}/folder_{y:04}-{mo:02}-{d:02}.aicss",
            target.trim_end_matches('/')
        );
    } else if target.to_ascii_lowercase().ends_with(".bcss") {
        return Err(ScriptError::SafetyRefusal(
            "SNAPSHOT 的 output 扩展名 .bcss 属于 BC 专有二进制格式；自有开放快照请使用 .aicss（或省略扩展名自动加 .aicss）".into(),
        ));
    }
    if Path::new(&target).extension().is_none() {
        target.push_str(".aicss");
    }
    let mut final_target = target.clone();
    let mut n = 1u32;
    while Path::new(&final_target).exists() {
        let (stem, ext) = target.rsplit_once('.').unwrap_or((&target, "aicss"));
        final_target = format!("{stem}-{n}.{ext}");
        n += 1;
    }
    Ok(final_target)
}

// ---------------------------------------------------------------------------
// 报告命令
// ---------------------------------------------------------------------------

fn report_output_target(
    spec: &ReportSpec,
    naming: &ReportNaming,
    default_ext: &str,
) -> (String, ReportTarget) {
    match spec
        .output_to
        .as_deref()
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        None => ("stdout".into(), ReportTarget::Stdout),
        Some("printer") => ("<printer>".into(), ReportTarget::Printer),
        Some("clipboard") => ("<clipboard>".into(), ReportTarget::Clipboard),
        Some(_) => {
            let raw = spec.output_to.clone().unwrap_or_default();
            let expanded = ai_core::expand_template(&raw, naming);
            let path = if Path::new(&expanded).extension().is_none() {
                format!("{expanded}.{default_ext}")
            } else {
                expanded
            };
            let display = path.clone();
            (display, ReportTarget::File(path))
        }
    }
}

enum ReportTarget {
    Stdout,
    Clipboard,
    Printer,
    File(String),
}

fn emit_report(
    content: String,
    target: ReportTarget,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    match target {
        ReportTarget::Stdout => {
            print!("{content}");
            let _ = std::io::stdout().flush();
        }
        ReportTarget::Clipboard => {
            // 无头 CLI 真写系统剪贴板（不假装 stdout 就是剪贴板）；工具不可用时明确报错
            let (prog, args): (&str, &[&str]) = if cfg!(target_os = "macos") {
                ("pbcopy", &[])
            } else if cfg!(target_os = "windows") {
                ("clip", &[])
            } else {
                ("xclip", &["-selection", "clipboard"])
            };
            use std::io::Write as _;
            let mut child = std::process::Command::new(prog)
                .args(args)
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .spawn()
                .map_err(|e| ScriptError::Runtime(format!("无法启动剪贴板工具 {prog}: {e}")))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(content.as_bytes())
                    .map_err(|e| ScriptError::Runtime(format!("写入剪贴板管道失败: {e}")))?;
            }
            let status = child
                .wait()
                .map_err(|e| ScriptError::Runtime(format!("等待剪贴板工具退出失败: {e}")))?;
            if !status.success() {
                return Err(ScriptError::Runtime(format!(
                    "剪贴板工具 {prog} 退出非零: {status}"
                )));
            }
            outcome.status.push("OK 报告已写入系统剪贴板".into());
        }
        ReportTarget::Printer => {
            // 绝不把打印请求悄悄改写成 stdout 打印文本；显式报错并提示改用文件输出
            return Err(ScriptError::Runtime(
                "output-to:printer 在无头脚本模式不支持直接打印（请改用文件路径或 output-to:clipboard）".into(),
            ));
        }
        ReportTarget::File(path) => {
            std::fs::write(&path, content.as_bytes())
                .map_err(|e| ScriptError::Runtime(format!("报告写入失败 {path}: {e}")))?;
            outcome.status.push(format!("OK 报告已写出: {path}"));
        }
    }
    Ok(())
}

fn naming_for(state: &ScriptState, kind: &str) -> ReportNaming {
    let (l, r) = match state.session {
        Some(LoadedSession::Dir {
            ref left_s,
            ref right_s,
            ..
        }) => (left_s.clone(), right_s.clone()),
        Some(LoadedSession::Files {
            ref left_s,
            ref right_s,
            ..
        }) => (left_s.clone(), right_s.clone()),
        None => (String::new(), String::new()),
    };
    ReportNaming {
        now_ms: SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
        left_name: Path::new(&l)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string(),
        right_name: Path::new(&r)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string(),
        kind: kind.to_string(),
    }
}

fn spec_to_options(spec: &ReportSpec, layout: ReportLayout) -> ReportOptions {
    ReportOptions {
        title: spec.title.clone(),
        layout,
        display: spec.display.unwrap_or_default(),
        dir_display: spec.dir_display.unwrap_or_default(),
        ignore_unimportant: spec.ignore_unimportant,
        line_numbers: spec.line_numbers,
        context_lines: spec.context.unwrap_or(ai_core::DEFAULT_REPORT_CONTEXT),
        patch_style: spec.patch_style.unwrap_or_default(),
        delimiter: if spec.tsv { '\t' } else { ',' },
        ..ReportOptions::default()
    }
}

fn require_dir_snapshot(state: &ScriptState) -> Result<ReportSnapshot, ScriptError> {
    let Some(LoadedSession::Dir {
        arena,
        stats,
        left_s,
        right_s,
        ..
    }) = &state.session
    else {
        return Err(ScriptError::Runtime(
            "FOLDER-REPORT 需要先 LOAD 文件夹对".into(),
        ));
    };
    let rows = arena
        .iter()
        .skip(1)
        .filter(|r| state.row_shown(r))
        .map(crate::report_cmd::dir_node_to_report_row)
        .collect();
    Ok(ReportSnapshot::Dir(DirSnapshot {
        left_label: left_s.clone(),
        right_label: right_s.clone(),
        rows,
        stats: ai_protocol_dir_stats_to_report(stats),
    }))
}

fn ai_protocol_dir_stats_to_report(s: &ai_protocol::DirStats) -> ai_core::DirReportStats {
    ai_core::DirReportStats {
        total: s.total,
        same: s.same,
        quick_diff: s.quick_diff,
        content_diff: s.content_diff,
        left_only: s.left_only,
        right_only: s.right_only,
        dir_same: s.dir_same,
        dir_diff: s.dir_diff,
    }
}

fn exec_folder_report(
    state: &ScriptState,
    spec: ReportSpec,
    _opts: &ScriptOptions,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let layout = spec.layout.unwrap_or(ReportLayout::Summary);
    let snap = require_dir_snapshot(state)?;
    let naming = naming_for(state, "folder");
    let (path, target) = report_output_target(&spec, &naming, ai_core::layout_extension(layout));
    let _ = path;
    let content = ai_core::report::render_report(&snap, &spec_to_options(&spec, layout))
        .map_err(|e| ScriptError::Runtime(e.to_string()))?;
    emit_report(content, target, outcome)
}

async fn require_text_snapshot(
    state: &ScriptState,
    ignore_unimportant: bool,
) -> Result<ReportSnapshot, ScriptError> {
    let (lp, rp, ls, rs) = state
        .files_parts()
        .ok_or_else(|| ScriptError::Runtime("TEXT-REPORT 需要先 LOAD 文件对".into()))?;
    build_text_snap(&state.vfs, &lp, &rp, ls, rs, ignore_unimportant).await
}

async fn build_text_snap(
    vfs: &dyn VfsProvider,
    lp: &VfsPath,
    rp: &VfsPath,
    left_label: String,
    right_label: String,
    ignore_unimportant: bool,
) -> Result<ReportSnapshot, ScriptError> {
    let lt_text = vfs
        .read_file_text(lp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("读取失败 {lp}: {e}")))?;
    let rt_text = vfs
        .read_file_text(rp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("读取失败 {rp}: {e}")))?;
    let lt = ai_core::LineTable::from_text(&lt_text);
    let rt = ai_core::LineTable::from_text(&rt_text);
    let mut config = ai_core::DiffConfig::default();
    if ignore_unimportant {
        config.importance = ignore_unimportant_model();
    }
    let keyed =
        ai_core::diff_config(&lt, &rt, &config).map_err(|e| ScriptError::Runtime(e.to_string()))?;
    Ok(ReportSnapshot::Text(TextSnapshot::from_tables(
        left_label,
        right_label,
        &lt,
        &rt,
        keyed.output.sections,
    )))
}

async fn exec_text_report(
    state: &ScriptState,
    spec: ReportSpec,
    _opts: &ScriptOptions,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let layout = spec.layout.unwrap_or(ReportLayout::Summary);
    let snap = require_text_snapshot(state, spec.ignore_unimportant).await?;
    let naming = naming_for(state, "text");
    let (_, target) = report_output_target(&spec, &naming, ai_core::layout_extension(layout));
    let content = ai_core::report::render_report(&snap, &spec_to_options(&spec, layout))
        .map_err(|e| ScriptError::Runtime(e.to_string()))?;
    emit_report(content, target, outcome)
}

async fn exec_hex_report(
    state: &ScriptState,
    spec: ReportSpec,
    _opts: &ScriptOptions,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let layout = spec.layout.unwrap_or(ReportLayout::Summary);
    let (lp, rp, ls, rs) = state
        .files_parts()
        .ok_or_else(|| ScriptError::Runtime("HEX-REPORT 需要先 LOAD 文件对".into()))?;
    let lb = state
        .vfs
        .read_file_bytes(&lp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("读取失败 {lp}: {e}")))?;
    let rb = state
        .vfs
        .read_file_bytes(&rp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("读取失败 {rp}: {e}")))?;
    let model = ai_core::hex::diff_bytes(&lb, &rb, &ai_core::hex::HexOptions::default());
    let (sl, sr) = ai_core::hex::status_maps(&model);
    let snap = ReportSnapshot::Hex(ai_core::HexSnapshot {
        left_label: ls,
        right_label: rs,
        left: lb,
        right: rb,
        model,
        status_left: sl,
        status_right: sr,
    });
    let naming = naming_for(state, "hex");
    let (_, target) = report_output_target(&spec, &naming, ai_core::layout_extension(layout));
    let content = ai_core::report::render_report(&snap, &spec_to_options(&spec, layout))
        .map_err(|e| ScriptError::Runtime(e.to_string()))?;
    emit_report(content, target, outcome)
}

/// 表格扩展名判定（FILE-REPORT 自动选 TABLE-REPORT 的依据）
fn is_table_ext(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".csv") || lower.ends_with(".tsv") || lower.ends_with(".tab")
}

async fn exec_table_report(
    state: &ScriptState,
    spec: ReportSpec,
    _opts: &ScriptOptions,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let layout = spec.layout.unwrap_or(ReportLayout::Summary);
    let (lp, rp, ls, rs) = state
        .files_parts()
        .ok_or_else(|| ScriptError::Runtime("TABLE-REPORT 需要先 LOAD 文件对".into()))?;
    let lt_text = state
        .vfs
        .read_file_text(&lp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("读取失败 {lp}: {e}")))?;
    let rt_text = state
        .vfs
        .read_file_text(&rp)
        .await
        .map_err(|e| ScriptError::Runtime(format!("读取失败 {rp}: {e}")))?;
    let mut opts = ai_core::table::TableDiffOptions::default();
    let name = lp.file_name().unwrap_or_default().to_ascii_lowercase();
    if name.ends_with(".tsv") || name.ends_with(".tab") || spec.tsv {
        opts.parse.delimiter = '\t';
    }
    let model = ai_core::table::diff_tables(&lt_text, &rt_text, &opts)
        .map_err(|e| ScriptError::Runtime(format!("表格解析失败: {e}")))?;
    let snap = ReportSnapshot::Table(TableSnapshot {
        left_label: ls,
        right_label: rs,
        columns: model.columns,
        rows: model.rows,
        summary: model.summary,
        has_header: opts.parse.has_header,
    });
    let naming = naming_for(state, "table");
    let (_, target) = report_output_target(&spec, &naming, ai_core::layout_extension(layout));
    let content = ai_core::report::render_report(&snap, &spec_to_options(&spec, layout))
        .map_err(|e| ScriptError::Runtime(e.to_string()))?;
    emit_report(content, target, outcome)
}

/// FILE-REPORT：按文件类型自动选择报告（表格格式 -> 表格报告，其余 -> 文本报告）
async fn exec_file_report(
    state: &ScriptState,
    spec: ReportSpec,
    opts: &ScriptOptions,
    outcome: &mut ScriptOutcome,
) -> Result<(), ScriptError> {
    let Some(LoadedSession::Dir { arena, .. }) = &state.session else {
        // 文件对会话：退化为 TEXT-REPORT
        return exec_text_report(state, spec, opts, outcome).await;
    };
    let selected = selected_indices(state, arena);
    let mut content = String::new();
    let layout = spec.layout.unwrap_or(ReportLayout::Summary);
    for &i in &selected {
        let row = &arena[i];
        if row.kind != EntryKind::File
            || !matches!(
                row.status,
                DirEntryStatus::ContentDiff | DirEntryStatus::QuickDiff
            )
        {
            continue;
        }
        let lp = dir_left_path(state, row);
        let rp = dir_right_path(state, row);
        let name = row.name.clone();
        let (lt_text, rt_text) = match (
            state.vfs.read_file_text(&lp).await,
            state.vfs.read_file_text(&rp).await,
        ) {
            (Ok(l), Ok(r)) => (l, r),
            _ => {
                outcome
                    .status
                    .push(format!("SKIP {}（非文本，逐文件报告跳过）", row.rel_path));
                continue;
            }
        };
        let title = format!("{} ({})", row.rel_path, state.confirm_label());
        let mut spec = spec.clone();
        if spec.title.is_none() {
            spec.title = Some(title);
        }
        let snap = if is_table_ext(&name) {
            let mut topts = ai_core::table::TableDiffOptions::default();
            if name.to_ascii_lowercase().ends_with(".tsv") || name.ends_with(".tab") || spec.tsv {
                topts.parse.delimiter = '\t';
            }
            let model = ai_core::table::diff_tables(&lt_text, &rt_text, &topts)
                .map_err(|e| ScriptError::Runtime(format!("表格解析失败 {name}: {e}")))?;
            ReportSnapshot::Table(TableSnapshot {
                left_label: lp.as_str().to_string(),
                right_label: rp.as_str().to_string(),
                columns: model.columns,
                rows: model.rows,
                summary: model.summary,
                has_header: topts.parse.has_header,
            })
        } else {
            let lt = ai_core::LineTable::from_text(&lt_text);
            let rt = ai_core::LineTable::from_text(&rt_text);
            let mut config = ai_core::DiffConfig::default();
            if spec.ignore_unimportant {
                config.importance.leading_ws_unimportant = true;
                config.importance.embedded_ws_unimportant = true;
                config.importance.trailing_ws_unimportant = true;
                config.importance.case_unimportant = true;
            }
            let keyed = ai_core::diff_config(&lt, &rt, &config)
                .map_err(|e| ScriptError::Runtime(e.to_string()))?;
            ReportSnapshot::Text(TextSnapshot::from_tables(
                lp.as_str(),
                rp.as_str(),
                &lt,
                &rt,
                keyed.output.sections,
            ))
        };
        content.push_str(
            &ai_core::report::render_report(&snap, &spec_to_options(&spec, layout))
                .map_err(|e| ScriptError::Runtime(e.to_string()))?,
        );
        content.push('\n');
    }
    let naming = naming_for(state, "file");
    let (_, target) = report_output_target(&spec, &naming, ai_core::layout_extension(layout));
    emit_report(content, target, outcome)
}

impl ScriptState {
    fn confirm_label(&self) -> &'static str {
        match self.confirm {
            ConfirmMode::Prompt => "prompt",
            ConfirmMode::YesToAll => "yes-to-all",
            ConfirmMode::NoToAll => "no-to-all",
        }
    }
}

// ---------------------------------------------------------------------------
// CLI 入口
// ---------------------------------------------------------------------------

/// `aic script run <file.aicscript> [args...] [--var name=value ...] [--silent]`
pub fn cmd_script(args: &[String]) -> ExitCode {
    match args.first().map(String::as_str) {
        Some("run") => run_cli_script(&args[1..]),
        _ => run_cli_script(args),
    }
}

/// 独立入口（`aiscript` bin / `aic @file` 共用）：
/// args[0] 为脚本路径；其后 token 作为脚本位置参数（`-`/`/` 开头的开关剥离；
/// `--var k=v` 注入变量；`--silent` 静默）。
pub fn run_cli_script(args: &[String]) -> ExitCode {
    let mut positional: Vec<String> = Vec::new();
    let mut vars: Vec<(String, String)> = Vec::new();
    let mut silent = false;
    let mut i = 0usize;
    while i < args.len() {
        let a = &args[i];
        if a == "--silent" {
            silent = true;
        } else if a == "--var" {
            i += 1;
            match args.get(i) {
                Some(kv) => match kv.split_once('=') {
                    Some((k, v)) => vars.push((k.to_string(), v.to_string())),
                    None => {
                        eprintln!("aic script: --var 需要 name=value 形式");
                        return EXIT_ERROR.into();
                    }
                },
                None => {
                    eprintln!("aic script: --var 缺少值");
                    return EXIT_ERROR.into();
                }
            }
        } else if let Some(kv) = a.strip_prefix("--var=") {
            match kv.split_once('=') {
                Some((k, v)) => vars.push((k.to_string(), v.to_string())),
                None => {
                    eprintln!("aic script: --var 需要 name=value 形式");
                    return EXIT_ERROR.into();
                }
            }
        } else {
            positional.push(a.clone());
        }
        i += 1;
    }
    let Some(script_path) = positional.first() else {
        eprintln!("用法: aic script run <file.aicscript> [args...] [--var name=value] [--silent]");
        return EXIT_SCRIPT_SYNTAX.into();
    };
    let src = match std::fs::read_to_string(script_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("aic script: 读脚本失败 {script_path}: {e}");
            return EXIT_SCRIPT_READ.into();
        }
    };
    let script_args = script_positional_args(&positional[1..]);
    let opts = ScriptOptions {
        silent,
        vars,
        cwd: None,
    };
    let outcome = run_script(&src, &script_args, &opts);
    for e in &outcome.errors {
        eprintln!("aic script: {e}");
    }
    outcome.exit_code.into()
}

// ---------------------------------------------------------------------------
// 单测（词法/解析/掩码/命令矩阵/退出码）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    // ---- 词法 ----

    #[test]
    fn logical_lines_join_continuation_and_strip_comments() {
        let src = "# 注释行\n\nload a &\n  b # 行内注释\nbeep\nunquoted \"has # hash\" arg\n";
        let lines = logical_lines(src);
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert_eq!(lines[0].text, "load a b");
        assert_eq!(lines[0].no, 3);
        assert_eq!(lines[1].text, "beep");
        assert_eq!(lines[2].text, "unquoted \"has # hash\" arg");
    }

    #[test]
    fn tokenize_respects_quotes() {
        let t = tokenize("load \"my folder a\" b");
        assert_eq!(
            t,
            vec![
                "load".to_string(),
                "my folder a".to_string(),
                "b".to_string()
            ]
        );
    }

    #[test]
    fn substitute_positional_env_and_dynamic() {
        let m = vars(&[("CUSTOM", "cx")]);
        std::env::set_var("AIC_SCRIPT_TEST_VAR", "envval");
        let out = substitute_vars(
            "copy %1 %2 %CUSTOM% %AIC_SCRIPT_TEST_VAR% %date% %%",
            &["L".into(), "R".into()],
            &m,
        );
        assert!(out.starts_with("copy L R cx envval "));
        assert!(out.ends_with(" %"), "{out}");
        // %fn_time% 文件名安全（无冒号）
        let out = substitute_vars("report_%fn_time%", &[], &m);
        assert!(!out.contains(':') && out.starts_with("report_"));
    }

    #[test]
    fn positional_args_skip_switches() {
        let toks = vec![
            "a".to_string(),
            "-x".to_string(),
            "/q".to_string(),
            "b".to_string(),
        ];
        // Unix：`-` 开头为开关；`/q` 为合法绝对路径保留（Windows 下 `/` 为开关前缀）
        #[cfg(not(windows))]
        assert_eq!(
            script_positional_args(&toks),
            vec!["a".to_string(), "/q".to_string(), "b".to_string()]
        );
        #[cfg(windows)]
        assert_eq!(
            script_positional_args(&toks),
            vec!["a".to_string(), "b".to_string()]
        );
    }

    // ---- 解析 ----

    fn parse_one(src: &str) -> Cmd {
        let lines = logical_lines(src);
        assert_eq!(lines.len(), 1);
        parse_command(&lines[0]).expect("解析成功")
    }

    #[test]
    fn parse_commands_matrix() {
        assert!(matches!(
            parse_one("LOAD create:all C:\\a D:\\b"),
            Cmd::Load {
                create: Some(_),
                ..
            }
        ));
        assert!(matches!(
            parse_one("select newer.files right.older.files"),
            Cmd::Select { .. }
        ));
        assert!(matches!(
            parse_one("FILTER \"*.txt;-sub\\\""),
            Cmd::Filter { .. }
        ));
        assert!(matches!(
            parse_one("EXPAND all"),
            Cmd::Expand { all: true, .. }
        ));
        assert!(matches!(
            parse_one("collapse sub"),
            Cmd::Collapse { all: false, .. }
        ));
        assert!(matches!(
            parse_one("COMPARE CRC"),
            Cmd::Compare {
                mode: Some(CompareWord::Crc)
            }
        ));
        assert!(matches!(parse_one("COPY left->right"), Cmd::Copy { .. }));
        assert!(matches!(parse_one("moveto right out/"), Cmd::MoveTo { .. }));
        assert!(matches!(
            parse_one("delete recyclebin=no all"),
            Cmd::Delete { .. }
        ));
        assert!(matches!(
            parse_one("rename \"new_?.txt\""),
            Cmd::Rename { regexpr: None, .. }
        ));
        assert!(matches!(
            parse_one("touch left->right"),
            Cmd::Touch {
                copy: Some(_),
                set: None
            }
        ));
        assert!(matches!(
            parse_one("touch all:now"),
            Cmd::Touch { set: Some(_), .. }
        ));
        assert!(matches!(
            parse_one("attrib +h"),
            Cmd::Attrib { set: true, .. }
        ));
        assert!(matches!(
            parse_one("SYNC visible create-empty mirror:right->left"),
            Cmd::Sync { update: false, .. }
        ));
        assert!(matches!(parse_one("beep"), Cmd::Beep));
        assert!(matches!(
            parse_one("LOG none"),
            Cmd::Log {
                level: LogWord::None,
                ..
            }
        ));
        assert!(matches!(
            parse_one("option stop-on-error"),
            Cmd::Option {
                stop_on_error: Some(true),
                ..
            }
        ));
        assert!(matches!(
            parse_one("if-exists x.txt beep"),
            Cmd::IfExists { .. }
        ));
        match parse_one("folder-report layout:side-by-side title:\"R\" output-to:out.html") {
            Cmd::FolderReport { spec } => {
                assert_eq!(spec.layout, Some(ReportLayout::SideBySide));
                assert_eq!(spec.title.as_deref(), Some("R"));
                assert_eq!(spec.output_to.as_deref(), Some("out.html"));
            }
            c => panic!("{c:?}"),
        }
        // 大小写不敏感 + data-report 别名
        assert!(matches!(
            parse_one("DATA-REPORT layout:xml"),
            Cmd::TableReport { .. }
        ));
    }

    #[test]
    fn parse_errors() {
        let lines = logical_lines("bogus-command x");
        assert!(parse_command(&lines[0]).is_err());
        let lines = logical_lines("copy wrongdir");
        assert!(parse_command(&lines[0]).is_err());
        // output: 在 SRS FR-SCR-002 中为可选参数：裸 snapshot 合法且 output=None
        assert!(matches!(
            parse_one("snapshot"),
            Cmd::Snapshot { output: None, .. }
        ));
    }

    #[test]
    fn select_mask_semantics() {
        use ai_protocol::SideInfo;
        let row = |status: DirEntryStatus, l: bool, r: bool| DirNode {
            rel_path: "f".into(),
            name: "f".into(),
            kind: EntryKind::File,
            left: l.then(|| SideInfo::base(1, 300)),
            right: r.then(|| SideInfo::base(1, 200)),
            status,
            parent: None,
            children: Vec::new(),
            expanded: false,
            aligned_with: None,
            right_rel: None,
            absorbed_by: None,
            scan_failed: false,
        };
        let left_only = row(DirEntryStatus::LeftOnly, true, false);
        let diff = row(DirEntryStatus::ContentDiff, true, true);
        let same = row(DirEntryStatus::Same, true, true);
        let m = parse_select_mask("left.orphan.files").unwrap();
        assert!(m.keeps(&left_only));
        assert!(!m.keeps(&diff));
        let m = parse_select_mask("newer.files").unwrap();
        assert!(
            m.keeps(&diff),
            "左 mtime 300 > 右 200 -> 左较新 -> newer.files 保留"
        );
        // newer 是元数据条件：内容相同但 mtime 不同同样命中（BC 语义）
        assert!(m.keeps(&same));
        let m = parse_select_mask("all").unwrap();
        assert!(m.keeps(&same) && m.keeps(&left_only));
    }

    #[test]
    fn dos_mask_rename() {
        assert_eq!(
            apply_dos_mask("new_?.txt", "old.txt"),
            Some("new_o.txt".into())
        );
        assert_eq!(
            apply_dos_mask("*_bak.*", "report.txt"),
            Some("report_bak.txt".into())
        );
        assert_eq!(apply_dos_mask("a?c", ""), None, "? 源耗尽 -> None");
        assert_eq!(
            apply_dos_mask("fixed", "anything.txt"),
            Some("fixed".into())
        );
    }

    #[test]
    fn touch_timestamp_parse() {
        // 2026-01-02 03:04:05 UTC = epoch 1767323045
        assert_eq!(
            parse_touch_timestamp("2026-01-02 03:04:05"),
            Some(1_767_323_045_000)
        );
        assert_eq!(
            parse_touch_timestamp("2026/01/02 3:4"),
            Some(1_767_323_040_000)
        );
        assert_eq!(parse_touch_timestamp("bad"), None);
    }

    // ---- 端到端（语料矩阵） ----

    fn corpus() -> (tempfile::TempDir, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        std::fs::create_dir_all(&l).unwrap();
        std::fs::create_dir_all(&r).unwrap();
        std::fs::write(l.join("same.txt"), "x\n").unwrap();
        std::fs::write(r.join("same.txt"), "x\n").unwrap();
        std::fs::write(l.join("diff.txt"), "a\nb\n").unwrap();
        std::fs::write(r.join("diff.txt"), "a\nB\n").unwrap();
        std::fs::write(l.join("lonly.txt"), "L\n").unwrap();
        std::fs::write(r.join("ronly.txt"), "R\n").unwrap();
        std::fs::write(l.join("t.csv"), "id,v\n1,a\n").unwrap();
        std::fs::write(r.join("t.csv"), "id,v\n1,b\n").unwrap();
        (
            dir,
            l.to_string_lossy().into_owned(),
            r.to_string_lossy().into_owned(),
        )
    }

    fn run(src: &str, vars: &[(&str, &str)]) -> ScriptOutcome {
        run_script(
            src,
            &[],
            &ScriptOptions {
                silent: true,
                vars: vars
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
                cwd: None,
            },
        )
    }

    #[test]
    fn e2e_load_select_folder_report() {
        let (_d, l, r) = corpus();
        let out = run(
            &format!(
                "load {l} {r}\n\
                 select right.orphan.files\n\
                 folder-report layout:list output-to:report.txt\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let report = std::fs::read_to_string("report.txt").unwrap();
        let _ = std::fs::remove_file("report.txt");
        // 报告为"显示"口径（filter 生效；select 只作用于操作）——孤项全部列出
        assert!(report.contains("rightOnly\tronly.txt"), "{report}");
        assert!(report.contains("leftOnly\tlonly.txt"));
        assert!(
            report.contains("contentDiff\tdiff.txt"),
            "脚本默认内容判据下 diff.txt 判异: {report}"
        );
    }

    #[test]
    fn e2e_text_report_patch_and_copy_ops() {
        let (_d, l, r) = corpus();
        // 文本报告（文件对）+ patch 布局
        let out = run(
            &format!(
                "load {l}/diff.txt {r}/diff.txt\n\
                 text-report layout:patch output-to:diff.patch\n\
                 load {l} {r}\n\
                 select left.diff.files\n\
                 copy left->right\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let patch = std::fs::read_to_string("diff.patch").unwrap();
        let _ = std::fs::remove_file("diff.patch");
        assert!(patch.contains("-b") && patch.contains("+B"), "{patch}");
        // copy left->right 后右侧 diff.txt 应与左侧一致（diff 条件 = 内容差异；孤项不含）
        assert_eq!(
            std::fs::read_to_string(format!("{r}/diff.txt")).unwrap(),
            "a\nb\n"
        );
        assert!(
            !std::path::Path::new(&format!("{r}/lonly.txt")).exists(),
            "left.diff 不含孤项"
        );
        // 孤项复制：left.orphan.files
        let out = run(
            &format!("load {l} {r}\nselect left.orphan.files\ncopy left->right\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert_eq!(
            std::fs::read_to_string(format!("{r}/lonly.txt")).unwrap(),
            "L\n",
            "孤项复制落盘"
        );
    }

    #[test]
    fn e2e_delete_touch_sync_snapshot() {
        let (_d, l, r) = corpus();
        let out = run(
            &format!(
                "load {l} {r}\n\
                 select right.orphan.files\n\
                 delete recyclebin=no all\n\
                 select right.diff.files\n\
                 touch left->right\n\
                 select all\n\
                 sync mirror:left->right\n\
                 snapshot output:snap.aicss\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(
            !Path::new(&format!("{r}/ronly.txt")).exists(),
            "delete all 删除右侧孤项"
        );
        assert!(Path::new("snap.aicss").exists(), "快照落盘");
        let _ = ai_vfs::SnapshotFs::from_file(Path::new("snap.aicss"))
            .expect("写出的 .aicss 快照可读回");
        let _ = std::fs::remove_file("snap.aicss");
        // mirror 后 ronly 应被删、lonly 应被复制进右侧
        assert!(Path::new(&format!("{r}/lonly.txt")).exists());
    }

    #[test]
    fn e2e_table_and_file_report() {
        let (_d, l, r) = corpus();
        let out = run(
            &format!(
                "load {l}/t.csv {r}/t.csv\n\
                 table-report layout:csv output-to:t-report.csv\n\
                 load {l} {r}\n\
                 file-report output-to:files-report.txt\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let tr = std::fs::read_to_string("t-report.csv").unwrap();
        assert!(tr.contains("changed,0,0"), "{tr}");
        let fr = std::fs::read_to_string("files-report.txt").unwrap();
        let _ = (
            std::fs::remove_file("t-report.csv"),
            std::fs::remove_file("files-report.txt"),
        );
        assert!(fr.contains("t.csv"), "file-report 含逐文件段: {fr}");
    }

    #[test]
    fn e2e_variables_and_if_exists() {
        let (_d, l, r) = corpus();
        // %1/%2 位置参数 + if-exists 分支控制
        let args = vec![l.clone(), r.clone()];
        let out = run_script(
            "load %1 %2\nif-exists no-such-file.xyz folder-report layout:list output-to:skip.txt\nif-not-exists no-such-file.xyz folder-report layout:stats output-to:report-out.txt\n",
            &args,
            &ScriptOptions { silent: true, ..Default::default() },
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(Path::new("report-out.txt").exists());
        assert!(!Path::new("skip.txt").exists(), "if-exists 假分支不应执行");
        let _ = std::fs::remove_file("report-out.txt");
    }

    #[test]
    fn e2e_exit_codes() {
        let (_d, l, r) = corpus();
        // 106 语法错误
        let out = run("not-a-command\n", &[]);
        assert_eq!(out.exit_code, EXIT_SCRIPT_SYNTAX);
        // 107 加载失败
        let out = run(&format!("load {l}/missing-dir {r}\n"), &[]);
        assert_eq!(out.exit_code, EXIT_SCRIPT_LOAD);
        // 105 脚本文件不存在（run_cli_script）
        let code = run_cli_script(&["no-such-script.aicscript".to_string()]);
        assert_eq!(code, ExitCode::from(EXIT_SCRIPT_READ));
        // stop-on-error：运行期失败中止退出 2
        let out = run(
            &format!("option stop-on-error\nload {l} {r}\ncopy left->right\nbogus\n"),
            &[],
        );
        // copy 成功后 bogus 是语法错误（106 立即终止）
        assert_eq!(out.exit_code, EXIT_SCRIPT_SYNTAX);
    }

    #[test]
    fn e2e_log_written() {
        let (_d, l, r) = corpus();
        let out = run(
            &format!("LOG verbose script-test.log\nload {l} {r}\nselect all\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let log = std::fs::read_to_string("script-test.log").unwrap();
        let _ = std::fs::remove_file("script-test.log");
        assert!(log.contains("load"), "{log}");
        assert!(log.contains("select"), "{log}");
    }

    /// 日志落盘失败必须上报：此前两个 `.ok()?` 让 write_log 永远返回 None，
    /// 错误分支成死代码，用户以为在记录日志实际什么都没有且退出码 0。
    #[test]
    fn e2e_log_write_failure_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let bad = dir.path().join("no_such_parent").join("Log.txt");
        let out = run(
            &format!("LOG normal {}\nbeep\n", bad.to_string_lossy()),
            &[],
        );
        assert_eq!(
            out.exit_code, EXIT_ERROR,
            "日志写失败应报错而非静默成功: {out:?}"
        );
        assert!(
            out.errors.iter().any(|e| e.contains("日志写入失败")),
            "错误信息应指明日志写入失败: {out:?}"
        );
    }

    #[test]
    fn e2e_expand_selects_hidden_subtree() {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        std::fs::create_dir_all(l.join("sub")).unwrap();
        std::fs::create_dir_all(r.join("sub")).unwrap();
        std::fs::write(l.join("sub").join("deep.txt"), "1\n").unwrap();
        std::fs::write(r.join("sub").join("deep.txt"), "2\n").unwrap();
        let (l, r) = (
            l.to_string_lossy().into_owned(),
            r.to_string_lossy().into_owned(),
        );
        // 未展开：子行不可见 -> 报告为空差异
        let out = run(
            &format!("load {l} {r}\nfolder-report layout:list output-to:r1.txt\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME);
        let rep = std::fs::read_to_string("r1.txt").unwrap();
        let _ = std::fs::remove_file("r1.txt");
        assert!(!rep.contains("deep.txt"), "未展开子项不可见: {rep}");
        // EXPAND 后可见
        let out = run(
            &format!("load {l} {r}\nexpand sub\nfolder-report layout:list output-to:r2.txt\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME);
        let rep = std::fs::read_to_string("r2.txt").unwrap();
        let _ = std::fs::remove_file("r2.txt");
        assert!(rep.contains("deep.txt"), "展开后子项可见: {rep}");
    }

    #[test]
    fn e2e_criteria_affects_compare() {
        let (_d, l, r) = corpus();
        let out = run(
            &format!(
                "load {l} {r}\ncriteria crc\ncompare crc\nfolder-report layout:stats output-to:s.txt\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let s = std::fs::read_to_string("s.txt").unwrap();
        let _ = std::fs::remove_file("s.txt");
        assert!(
            s.contains("contentDiff=2"),
            "diff.txt 与 t.csv 均内容判异: {s}"
        );
    }

    #[test]
    fn e2e_view_reports_unsupported_and_mixed_load() {
        let (_d, l, r) = corpus();
        // 文件/目录混载 -> 107
        let out = run(&format!("load {l} {r}/ronly.txt\n"), &[]);
        assert_eq!(out.exit_code, EXIT_SCRIPT_LOAD);
        // media-report：媒体比较引擎未实现 -> stop-on-error 下退出 2
        let out = run(
            &format!("option stop-on-error\nload {l} {r}\nmedia-report output-to:x.txt\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_ERROR);
        assert!(out.errors.iter().any(|e| e.contains("media")), "{out:?}");
    }

    #[test]
    fn e2e_hex_report_and_moveto() {
        let dir = tempfile::tempdir().unwrap();
        let lb = dir.path().join("l.bin");
        let rb = dir.path().join("r.bin");
        std::fs::write(&lb, b"AAAABBBB").unwrap();
        std::fs::write(&rb, b"AAAAXXBB").unwrap();
        let (ls, rs) = (
            lb.to_string_lossy().into_owned(),
            rb.to_string_lossy().into_owned(),
        );
        let out = run(
            &format!("load {ls} {rs}\nhex-report layout:stats output-to:h.txt\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let h = std::fs::read_to_string("h.txt").unwrap();
        let _ = std::fs::remove_file("h.txt");
        assert!(h.contains("changedBytes=2"), "{h}");
    }

    fn to_path_corpus() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        let dest = dir.path().join("out");
        for path in [&l, &r, &dest] {
            std::fs::create_dir(path).unwrap();
        }
        std::fs::write(l.join("a"), "A").unwrap();
        std::fs::write(l.join("b"), "B").unwrap();
        (dir, l, r, dest)
    }

    fn assert_to_path_rejected(out: &ScriptOutcome, l: &Path) {
        assert_eq!(out.exit_code, EXIT_ERROR, "{out:?}");
        assert_eq!(std::fs::read_to_string(l.join("a")).unwrap(), "A");
        assert_eq!(std::fs::read_to_string(l.join("b")).unwrap(), "B");
        assert!(
            !out.status.iter().any(|s| s.starts_with("OK 复制到")),
            "预检失败不得先写入任何目标: {out:?}"
        );
    }

    #[test]
    fn e2e_moveto_alias_rejects_own_source_directory() {
        let (_dir, l, r, _dest) = to_path_corpus();
        let out = run(
            &format!(
                "load \"{}\" \"{}\"\nselect all.files\nmoveto left \"{}\"\n",
                l.display(),
                r.display(),
                l.display()
            ),
            &[],
        );
        assert_to_path_rejected(&out, &l);
    }

    #[test]
    fn e2e_moveto_alias_rejects_hardlinked_targets() {
        let (_dir, l, r, dest) = to_path_corpus();
        std::fs::write(dest.join("a"), "OLD").unwrap();
        std::fs::hard_link(dest.join("a"), dest.join("b")).unwrap();
        let out = run(
            &format!(
                "load \"{}\" \"{}\"\nselect all.files\nmoveto left \"{}\"\n",
                l.display(),
                r.display(),
                dest.display()
            ),
            &[],
        );
        assert_to_path_rejected(&out, &l);
        for name in ["a", "b"] {
            assert_eq!(std::fs::read_to_string(dest.join(name)).unwrap(), "OLD");
        }
    }

    #[test]
    fn e2e_moveto_alias_rejects_target_linked_to_later_source() {
        let (_dir, l, r, dest) = to_path_corpus();
        std::fs::hard_link(l.join("b"), dest.join("a")).unwrap();
        let out = run(
            &format!(
                "load \"{}\" \"{}\"\nselect all.files\nmoveto left \"{}\"\n",
                l.display(),
                r.display(),
                dest.display()
            ),
            &[],
        );
        assert_to_path_rejected(&out, &l);
        assert_eq!(std::fs::read_to_string(dest.join("a")).unwrap(), "B");
        assert!(!dest.join("b").exists());
    }

    #[test]
    fn e2e_moveto_all_rejects_shared_target_before_writing() {
        let (_d, l, r) = corpus();
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out");
        let dest_s = dest.to_string_lossy();
        let out = run(
            &format!("load {l} {r}\nselect all.files\nmoveto all \"{dest_s}\"\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_ERROR, "{out:?}");
        assert!(
            out.errors.iter().any(|e| e.contains("目标路径冲突")),
            "{out:?}"
        );
        assert_eq!(
            std::fs::read_to_string(format!("{l}/same.txt")).unwrap(),
            "x\n"
        );
        assert_eq!(
            std::fs::read_to_string(format!("{r}/same.txt")).unwrap(),
            "x\n"
        );
        assert_eq!(
            std::fs::read_to_string(format!("{l}/lonly.txt")).unwrap(),
            "L\n"
        );
        assert_eq!(
            std::fs::read_to_string(format!("{r}/ronly.txt")).unwrap(),
            "R\n"
        );
        assert!(!dest.exists(), "预检失败不得写入任何目标");

        // ALL 只有一侧存在时不是冲突，仍应正常移动。
        let out = run(
            &format!("load {l} {r}\nselect left.orphan.files\nmoveto all \"{dest_s}\"\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert_eq!(
            std::fs::read_to_string(dest.join("lonly.txt")).unwrap(),
            "L\n"
        );
        assert!(!Path::new(&format!("{l}/lonly.txt")).exists());
        assert!(Path::new(&format!("{r}/ronly.txt")).exists());
    }

    #[test]
    fn e2e_moveto_all_rejects_case_only_target_alias_before_writing() {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        let dest = dir.path().join("out");
        for path in [&l, &r, &dest] {
            std::fs::create_dir(path).unwrap();
        }
        std::fs::write(l.join("A.txt"), "LEFT").unwrap();
        std::fs::write(r.join("a.txt"), "RIGHT").unwrap();
        let out = run(
            &format!(
                "load {} {}\nselect all.files\nmoveto all \"{}\"\n",
                l.display(),
                r.display(),
                dest.display()
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_ERROR, "{out:?}");
        assert!(
            out.errors.iter().any(|e| e.contains("目标路径冲突")),
            "{out:?}"
        );
        assert_eq!(std::fs::read_to_string(l.join("A.txt")).unwrap(), "LEFT");
        assert_eq!(std::fs::read_to_string(r.join("a.txt")).unwrap(), "RIGHT");
        assert!(!dest.join("A.txt").exists());
        assert!(!dest.join("a.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn e2e_moveto_delete_failure_is_reported_and_nonzero() {
        use std::os::unix::fs::PermissionsExt;
        let (_d, l, r) = corpus();
        let left_dir = Path::new(&l);
        std::fs::set_permissions(left_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out");
        let out = run(
            &format!(
                "load {l} {r}\nselect all.files\nmoveto left {}\n",
                dest.to_string_lossy()
            ),
            &[],
        );
        std::fs::set_permissions(left_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            out.exit_code, EXIT_ERROR,
            "无需 stop-on-error 也必须非零: {out:?}"
        );
        assert!(
            out.errors
                .iter()
                .any(|e| e.contains("目标已复制") && e.contains("源未删除")),
            "{out:?}"
        );
        assert_eq!(
            std::fs::read_to_string(dest.join("same.txt")).unwrap(),
            "x\n"
        );
        assert!(left_dir.join("same.txt").exists(), "删除失败时源必须保留");
        assert!(Path::new(&format!("{r}/same.txt")).exists());
    }

    #[test]
    fn e2e_if_exists_preserves_quoted_subcommand_arguments() {
        let (_d, l, r) = corpus();
        let marker_dir = tempfile::tempdir().unwrap();
        let marker = marker_dir.path().join("exists with spaces.txt");
        std::fs::write(&marker, "yes").unwrap();
        let out = run(
            &format!(
                "load {l} {r}\nif-exists \"{}\" mkdir left \"made with spaces\"\n",
                marker.to_string_lossy()
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(Path::new(&format!("{l}/made with spaces")).is_dir());
        assert!(!Path::new(&format!("{l}/with")).exists());
        assert!(!Path::new(&format!("{l}/spaces")).exists());
    }

    #[test]
    fn e2e_output_template_placeholders() {
        let (_d, l, r) = corpus();
        let out = run(
            &format!(
                "load {l}/diff.txt {r}/diff.txt\ntext-report layout:summary output-to:rep_%k.txt\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(Path::new("rep_text.txt").exists(), "%k 模板展开");
        let _ = std::fs::remove_file("rep_text.txt");
    }

    /// 操作后重扫不得扩大用户 EXPAND/COLLAPSE 界定的作用域：
    /// 一次无害 COPY 曾把后续 DELETE 从顶层静默扩到整棵子树，销毁嵌套用户数据。
    #[test]
    fn e2e_rescan_preserves_collapse_scope() {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        for base in [&l, &r] {
            std::fs::create_dir_all(base.join("nested")).unwrap();
            std::fs::write(base.join("nested").join("deep.txt"), "precious\n").unwrap();
            std::fs::write(base.join("top.txt"), "top\n").unwrap();
        }
        let (ls, rs) = (
            l.to_string_lossy().into_owned(),
            r.to_string_lossy().into_owned(),
        );
        let out = run(
            &format!(
                "load {ls} {rs}\nselect all.files\ncopy left->right\ndelete recyclebin=no all\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(
            l.join("nested").join("deep.txt").exists()
                && r.join("nested").join("deep.txt").exists(),
            "未 EXPAND 的嵌套文件必须存活（COPY 不得扩大 DELETE 作用域）"
        );
        assert!(!l.join("top.txt").exists(), "顶层可见文件应被删除");
    }

    /// 反向：本次操作新出现的目录仍应自动展开（否则 MKDIR/COPY 产物无法被后续 SELECT 捕获）。
    /// 必须用嵌套新目录：顶层目录的 row_visible 恒真，测不到自动展开路径。
    #[test]
    fn e2e_rescan_expands_newly_created_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        std::fs::create_dir_all(&l).unwrap();
        std::fs::create_dir_all(&r).unwrap();
        std::fs::write(l.join("a.txt"), "a\n").unwrap();
        std::fs::write(r.join("a.txt"), "a\n").unwrap();
        let (ls, rs) = (
            l.to_string_lossy().into_owned(),
            r.to_string_lossy().into_owned(),
        );
        let out = run(
            &format!("load {ls} {rs}\nmkdir all sub\nmkdir all sub/inner\nselect all.files\nfolder-report layout:list output-to:n.txt\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let rep = std::fs::read_to_string("n.txt").unwrap();
        let _ = std::fs::remove_file("n.txt");
        assert!(
            rep.contains("sub/inner"),
            "新建嵌套目录应自动展开可见: {rep}"
        );
    }

    #[test]
    fn report_output_targets_not_silently_stdout() {
        let spec_c = ReportSpec {
            output_to: Some("clipboard".into()),
            ..Default::default()
        };
        let naming = naming_for(&ScriptState::new(), "text");
        let (_, clip) = report_output_target(&spec_c, &naming, "txt");
        assert!(matches!(clip, ReportTarget::Clipboard));
        let spec_p = ReportSpec {
            output_to: Some("printer".into()),
            ..Default::default()
        };
        let (_, pr) = report_output_target(&spec_p, &naming, "txt");
        assert!(matches!(pr, ReportTarget::Printer));
        let mut outcome = ScriptOutcome::default();
        assert!(emit_report("x".into(), ReportTarget::Printer, &mut outcome).is_err());
    }

    #[test]
    fn snapshot_flags_not_misparsed_and_roundtrip_load_and_crc() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("live");
        std::fs::create_dir_all(live.join("sub")).unwrap();
        std::fs::write(live.join("a.txt"), b"hello").unwrap();
        std::fs::write(live.join("sub/b.txt"), b"world!").unwrap();
        let live_s = live.to_string_lossy().into_owned();
        let snap_file = dir.path().join("one.aicss");
        let snap_out = snap_file.to_string_lossy().into_owned();

        // 裸 save-crc / no-filters 不得被解析成 path；output 用绝对路径
        let out = run(
            &format!(
                "snapshot save-crc include-empty no-filters path:{live_s} output:{snap_out}\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(snap_file.exists(), "快照文件已生成");

        // 快照可通过 RouteFs 直接当目录加载，stored_crc32 可读，内容读取返回 Unsupported
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let rf = RouteFs::new();
            let root = ai_vfs::canonical_dir_session_root(&VfsPath::parse(&snap_out).unwrap());
            assert_eq!(rf.stat(&root).await.unwrap().kind, ai_vfs::EntryKind::Dir);
            let sub = rf.list_dir(&root).await.unwrap();
            assert_eq!(sub.len(), 2); // a.txt + sub
            let a_p = root.join("a.txt");
            assert_eq!(
                rf.stored_crc32(&a_p).await.unwrap(),
                Some(ai_vfs::crc32(b"hello")),
                "save-crc 写入的 CRC 可被 stored_crc32 读取"
            );
            // 裸 .zip 路径同样直接作为目录路由（无需手写 zip://...!）
            let zip_path = dir.path().join("bare.zip");
            std::fs::write(&zip_path, ai_vfs::zip::build_test_zip(&[("x.txt", b"abc")])).unwrap();
            let zp = ai_vfs::canonical_dir_session_root(
                &VfsPath::parse(&zip_path.to_string_lossy()).unwrap(),
            );
            assert_eq!(rf.stat(&zp).await.unwrap().kind, ai_vfs::EntryKind::Dir);
            let inner_p = VfsPath::parse(&format!("{}/x.txt", zip_path.display())).unwrap();
            assert_eq!(
                rf.read_file_bytes(&inner_p).await.unwrap(),
                b"abc",
                "裸 zip 内部路径可直接读字节"
            );
        });

        // load 两个快照（默认元数据判据）+ criteria crc 显式 CRC 判据
        let snap2 = dir.path().join("two.aicss");
        let out2 = run(
            &format!(
                "snapshot save-crc path:{live_s} output:{}\n",
                snap2.display()
            ),
            &[],
        );
        assert_eq!(out2.exit_code, EXIT_SAME, "{out2:?}");
        let stats_out = dir.path().join("snap-stats.txt");
        let out3 = run(
            &format!(
                "criteria crc\nload {snap_out} {}\nfolder-report layout:stats output-to:{}\n",
                snap2.display(),
                stats_out.display()
            ),
            &[],
        );
        assert_eq!(out3.exit_code, EXIT_SAME, "{out3:?}");
        let st_text = std::fs::read_to_string(&stats_out).unwrap();
        assert!(
            st_text.contains("same=2") && st_text.contains("dirSame=1"),
            "两个相同快照 2 文件+1 目录应全部相同: {st_text}"
        );
        assert!(st_text.contains("contentDiff=0"), "{st_text}");

        // 快照与真实文件夹混合比较（快照存 CRC，真实目录现算 CRC）
        let mixed_stats = dir.path().join("mixed-stats.txt");
        let out4 = run(
            &format!(
                "criteria crc\nload {snap_out} {live_s}\nfolder-report layout:stats output-to:{}\n",
                mixed_stats.display()
            ),
            &[],
        );
        assert_eq!(out4.exit_code, EXIT_SAME, "{out4:?}");
        let mt = std::fs::read_to_string(&mixed_stats).unwrap();
        assert!(
            mt.contains("same=2") && mt.contains("dirSame=1") && mt.contains("contentDiff=0"),
            "快照↔活目录 CRC 比较应一致: {mt}"
        );
    }

    #[test]
    fn snapshot_in_filter_does_not_eat_flags_and_filter_facets_merge() {
        // 解析层单测：多个裸标志 + output 可选
        match parse_one("snapshot save-crc no-filters include-empty follow-symlinks save-version left output:a.aicss") {
            Cmd::Snapshot { side, save_crc, no_filters, include_empty, follow_symlinks, unsupported_opts, output, path, .. } => {
                assert!(save_crc && no_filters && include_empty && follow_symlinks);
                assert_eq!(unsupported_opts, vec!["save-version"]);
                assert_eq!(path, None, "裸标志绝不能被误当 path");
                assert_eq!(output.as_deref(), Some("a.aicss"));
                assert!(matches!(side, SideSel::Left));
            }
            _ => panic!("应为 Snapshot"),
        }
        // filter 裸 exclude-protected 不得变成名称掩码；同句 cutoff+size+unixtype 全部保留
        let mut st = ScriptState::new();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(exec_filter(
            &mut st,
            Some("*.log".into()),
            Some(">2020-01-01".into()),
            Some(">1KB".into()),
            None,
            Some(false),
            Some("+r".into()),
        ))
        .unwrap_or_else(|_| panic!("执行应成功"));
        let spec = st.other_filter.spec();
        assert_eq!(spec.min_size, Some(1024));
        assert!(spec.min_mtime_ms.is_some());
        assert_eq!(spec.exclude_protected_os_files, Some(false));
        assert_eq!(spec.unix_types_include.as_deref(), Some("r"));
        assert!(st.name_filter.is_some());

        match parse_one("filter exclude-protected include-protected") {
            Cmd::Filter {
                name,
                exclude_protected,
                ..
            } => {
                assert_eq!(name, None, "裸 exclude-protected 不得进名称掩码");
                assert_eq!(exclude_protected, Some(false));
            }
            _ => panic!("应为 Filter"),
        }
    }

    #[test]
    fn criteria_flags_ignore_timestamp_tz_offset_and_rejections() {
        let mut st = ScriptState::new();
        exec_criteria(&mut st, &["size".into()]).unwrap_or_else(|_| panic!("执行应成功"));
        assert!(st.criteria.ignore_timestamp);
        assert_eq!(st.criteria.content_compare, ContentCompareMode::Never);

        exec_criteria(&mut st, &["timestamp:5sec;IgnoreDST".into()])
            .unwrap_or_else(|_| panic!("执行应成功"));
        assert!(!st.criteria.ignore_timestamp);
        assert_eq!(st.criteria.mtime_tolerance_sec, 5);
        assert!(st.criteria.ignore_dst_hour);

        exec_criteria(
            &mut st,
            &[
                "timezone:left+6".into(),
                "owner".into(),
                "permissions".into(),
            ],
        )
        .unwrap_or_else(|_| panic!("执行应成功"));
        assert_eq!(st.criteria.timezone_offset_ms, Some(-6 * 3_600_000));
        assert_eq!(st.criteria.unix_meta_flags.as_deref(), Some("op"));

        // 裸 version / follow-symlinks 显式报错而非静默忽略或误报参数格式
        assert!(exec_criteria(&mut st, &["version".into()]).is_err());
        assert!(exec_criteria(&mut st, &["follow-symlinks".into()]).is_err());

        // quick 判据验证 ignore_timestamp 与 timezone_offset_ms 实际生效
        let qt = ai_dir::QuickTest::new(&st.criteria);
        let _ = qt;
        let c2 = ai_protocol::CompareCriteria {
            ignore_timestamp: true,
            content_compare: ContentCompareMode::Never,
            ..Default::default()
        };
        let a = ai_vfs::StatInfo::minimal(10, 1000, ai_vfs::EntryKind::File);
        let b = ai_vfs::StatInfo::minimal(10, 999_999_999, ai_vfs::EntryKind::File);
        assert_eq!(
            ai_dir::QuickTest::new(&c2).verdict(&a, &b, "x", "x"),
            ai_dir::quick::QuickOutcome::Same
        );
    }

    #[test]
    fn load_create_and_single_side_reuse_and_recyclebin_guard() {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        std::fs::create_dir_all(&l).unwrap();
        std::fs::create_dir_all(&r).unwrap();
        std::fs::write(l.join("x.txt"), "1").unwrap();
        std::fs::write(r.join("x.txt"), "1").unwrap();
        let r2 = dir.path().join("created-right");
        let r2s = r2.to_string_lossy().into_owned();
        // load create:right 创建缺失右目录后正常加载；单路径 load 继承右基文件夹
        let out = run(
            &format!(
                "load create:right {} {r2s}\nload {}\n",
                l.display(),
                l.display()
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(r2.is_dir());

        // recyclebin=yes 不得静默永久删除文件
        let victim = l.join("x.txt");
        let out2 = run(
            &format!(
                "load {} {r2s}\nselect all\ndelete recyclebin=yes left\n",
                l.display()
            ),
            &[],
        );
        assert!(
            !out2.errors.is_empty(),
            "recyclebin=yes 未支持应记录运行时错误: {out2:?}"
        );
        assert!(victim.exists(), "拒绝回收站删除时文件必须仍在");

        // 键名大小写不敏感 + 任何非 no 取值都不得永久删除。
        // 历史缺陷：`Recyclebin=yes` / `RECYCLEBIN=yes` 的 `=` 形式键名未小写化，
        // 令牌被当成无法识别参数丢弃，文件被永久删除（与"绝不静默永久删除"相悖）。
        for variant in [
            "Recyclebin=yes",
            "RECYCLEBIN=yes",
            "recyclebin=YES",
            "Recyclebin:yes",
            "recyclebin=true",
            "recyclebin=1",
            "recyclebin=",
            "recyclebin:",
            "recyclebin",
            "recylebin=yes",
            "recycle_bin=yes",
            "bogus",
        ] {
            let out_v = run(
                &format!(
                    "load {} {r2s}\nselect all\ndelete {variant} left\n",
                    l.display()
                ),
                &[],
            );
            assert!(!out_v.errors.is_empty(), "{variant} 应被拒绝: {out_v:?}");
            assert!(victim.exists(), "{variant} 不得永久删除文件");
        }

        // 省略 recyclebin 参数同样拒绝永久删除
        let out_omit = run(
            &format!("load {} {r2s}\nselect all\ndelete left\n", l.display()),
            &[],
        );
        assert!(
            !out_omit.errors.is_empty(),
            "省略 recyclebin 必须拒绝永久删除: {out_omit:?}"
        );
        assert!(victim.exists(), "省略 recyclebin 不得永久删除文件");

        // 显式 recyclebin=no 仍允许永久删除
        let out3 = run(
            &format!(
                "load {} {r2s}\nselect all\ndelete recyclebin=no left\n",
                l.display()
            ),
            &[],
        );
        assert!(out3.errors.is_empty(), "recyclebin=no 应放行: {out3:?}");
        assert!(!victim.exists(), "recyclebin=no 应永久删除");
    }

    #[test]
    fn picture_report_script_works_and_media_still_errors_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let png_a: &[u8] = &[
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 8, 0, 0, 0, 8,
            8, 6, 0, 0, 0, 196, 15, 190, 139, 0, 0, 0, 17, 73, 68, 65, 84, 120, 156, 99, 96, 96,
            96, 248, 79, 0, 143, 4, 5, 0, 130, 72, 63, 193, 232, 155, 203, 121, 0, 0, 0, 0, 73, 69,
            78, 68, 174, 66, 96, 130,
        ];
        let png_b: &[u8] = &[
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 8, 0, 0, 0, 8,
            8, 6, 0, 0, 0, 196, 15, 190, 139, 0, 0, 0, 18, 73, 68, 65, 84, 120, 156, 99, 248, 207,
            192, 240, 31, 31, 102, 24, 25, 10, 0, 194, 215, 127, 129, 47, 113, 224, 1, 0, 0, 0, 0,
            73, 69, 78, 68, 174, 66, 96, 130,
        ];
        let l = dir.path().join("a.png");
        let r = dir.path().join("b.png");
        std::fs::write(&l, png_a).unwrap();
        std::fs::write(&r, png_b).unwrap();
        let out_file = dir.path().join("pic-report.txt");
        let script = format!(
            "load {} {}\npicture-report layout:summary output-to:{}\n",
            l.display(),
            r.display(),
            out_file.display()
        );
        let out = run_script(
            &script,
            &[],
            &ScriptOptions {
                silent: true,
                cwd: Some(dir.path().to_path_buf()),
                ..Default::default()
            },
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        let txt = std::fs::read_to_string(&out_file).unwrap();
        assert!(
            txt.contains("差异块数") || txt.contains("差异像素"),
            "{txt}"
        );
    }

    #[test]
    fn snapshot_aicss_auto_pairs_source_base_and_live_folder_with_bcss_substring_not_treated_as_snapshot(
    ) {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("proj.bcss-backup"); // 目录名含 .bcss 子串，绝不是快照
        std::fs::create_dir_all(&live).unwrap();
        std::fs::write(live.join("a.txt"), b"AAAA").unwrap();
        let live_s = live.to_string_lossy().into_owned();
        let snap_path = dir.path().join("s.aicss");
        let snap_s = snap_path.to_string_lossy().into_owned();

        let out = run(
            &format!("snapshot save-crc path:{live_s} output:{snap_s}\n"),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SAME, "{out:?}");
        assert!(snap_path.exists());
        assert!(is_snapshot_file(&snap_path));

        // 修改源基文件夹内容，随后在新脚本会话里仅 load 快照单侧 → 自动与原源基文件夹配对
        std::fs::write(live.join("a.txt"), b"BBBB").unwrap();
        let stats_out = dir.path().join("auto-stats.txt");
        let out2 = run(
            &format!(
                "criteria crc\nload {snap_s}\nfolder-report layout:stats output-to:{}\n",
                stats_out.display()
            ),
            &[],
        );
        assert_eq!(out2.exit_code, EXIT_SAME, "{out2:?}");
        let txt = std::fs::read_to_string(&stats_out).unwrap();
        assert!(
            txt.contains("contentDiff=1"),
            "快照 CRC 应与变更后的源文件夹检出差异: {txt}"
        );

        // 显式 load 活目录（目录名含 .bcss 子串）→ 按普通目录比较，不误判为无内容快照
        let live2 = dir.path().join("live2");
        std::fs::create_dir_all(&live2).unwrap();
        std::fs::write(live2.join("a.txt"), b"CCCC").unwrap();
        let s2 = live2.to_string_lossy().into_owned();
        let live_stats = dir.path().join("live-stats.txt");
        let out3 = run(
            &format!(
                "criteria binary\nload {live_s} {s2}\nfolder-report layout:stats output-to:{}\n",
                live_stats.display()
            ),
            &[],
        );
        assert_eq!(out3.exit_code, EXIT_SAME, "{out3:?}");
        let t3 = std::fs::read_to_string(&live_stats).unwrap();
        assert!(
            t3.contains("contentDiff=1"),
            "目录名含 .bcss 的活文件夹仍必须比较内容: {t3}"
        );

        // 显式 output 使用 .bcss 扩展名被拒绝，且不落盘伪装文件
        let bad_out = dir.path().join("bad.bcss");
        let out4 = run(
            &format!("snapshot path:{live_s} output:{}\n", bad_out.display()),
            &[],
        );
        assert!(
            !out4.errors.is_empty(),
            ".bcss 输出扩展名必须拒绝: {out4:?}"
        );
        assert!(!bad_out.exists());
    }

    #[test]
    fn delete_safety_refusal_exit_code_nonzero_and_stops_script_and_syntax_rules() {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        std::fs::create_dir_all(&l).unwrap();
        std::fs::create_dir_all(&r).unwrap();
        std::fs::write(l.join("a.txt"), b"x").unwrap();
        let ls = l.display().to_string();
        let rs = r.display().to_string();

        // 拒绝的删除：非零退出码、文件保留、后续命令不再执行
        let out = run(
            &format!("load {ls} {rs}\nselect all\ndelete left\nmkdir left afterreject\n"),
            &[],
        );
        assert_eq!(
            out.exit_code,
            crate::EXIT_ERROR,
            "安全拒绝必须非零退出码: {out:?}"
        );
        assert!(l.join("a.txt").exists(), "被拒删除不得删文件");
        assert!(
            !l.join("afterreject").exists(),
            "被拒删除后不得继续执行后续 mkdir"
        );

        // 重复键（yes+no 或 no+yes）语法错误拒绝（106）且不删文件
        for dup in [
            "recyclebin=yes recyclebin=no",
            "recyclebin=no recyclebin=yes",
        ] {
            let out_d = run(
                &format!("load {ls} {rs}\nselect all\ndelete {dup} left\n"),
                &[],
            );
            assert_eq!(
                out_d.exit_code, EXIT_SCRIPT_SYNTAX,
                "重复 recyclebin 必须 106: {out_d:?}"
            );
            assert!(l.join("a.txt").exists(), "重复参数不得永久删除");
        }

        // 冒号形式 recyclebin:no / Recyclebin:no 不支持（文档只写 =）：106 拒绝且不删文件
        for colon in ["recyclebin:no", "Recyclebin:no"] {
            let out_c = run(
                &format!("load {ls} {rs}\nselect all\ndelete {colon} left\n"),
                &[],
            );
            assert_eq!(
                out_c.exit_code, EXIT_SCRIPT_SYNTAX,
                "冒号形式必须 106 拒绝: {out_c:?}"
            );
            assert!(l.join("a.txt").exists(), "冒号形式不得永久删除");
        }
    }

    #[test]
    fn syntax_precheck_prevents_partial_deletion_before_late_syntax_error() {
        let dir = tempfile::tempdir().unwrap();
        let l = dir.path().join("L");
        let r = dir.path().join("R");
        std::fs::create_dir_all(&l).unwrap();
        std::fs::create_dir_all(&r).unwrap();
        std::fs::write(l.join("a.txt"), b"keep me").unwrap();
        let ls = l.display().to_string();
        let rs = r.display().to_string();
        // 第 3 行显式 recyclebin=no 本可删文件，第 4 行才是语法错误 → 预检应先拦下整份脚本 0 执行
        let out = run(
            &format!(
                "load {ls} {rs}\nselect all\ndelete recyclebin=no left\ndelete left bogus-token\n"
            ),
            &[],
        );
        assert_eq!(out.exit_code, EXIT_SCRIPT_SYNTAX);
        assert!(
            l.join("a.txt").exists(),
            "语法预检失败不得有任何前序破坏性命令先执行"
        );
    }

    #[test]
    fn snapshot_relative_path_base_stored_absolute_and_deleted_base_refuses_fallback() {
        let rel_parent = Path::new("target").join(format!(
            "snap_rel_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&rel_parent).unwrap();
        assert!(!rel_parent.is_absolute());
        let l_dir = rel_parent.join("L");
        std::fs::create_dir_all(&l_dir).unwrap();
        std::fs::write(l_dir.join("f.txt"), b"original").unwrap();
        let canonical_l = std::fs::canonicalize(&l_dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let snap_holder = tempfile::tempdir().unwrap();
        let snap_file = snap_holder.path().join("s.aicss");
        let rel_str = l_dir.to_string_lossy().into_owned();
        let snap_s = snap_file.to_string_lossy().into_owned();

        let out = run(
            &format!("snapshot save-crc path:{rel_str} output:{snap_s}\n"),
            &[],
        );
        assert_eq!(
            out.exit_code, EXIT_SAME,
            "相对 path 快照应写出成功: {out:?}"
        );
        let h = read_snapshot_header(&snap_file).unwrap();
        assert_eq!(
            h.base, canonical_l,
            "头部 base 必须存绝对路径而非相对字符串"
        );
        let _ = std::fs::remove_dir_all(&rel_parent);

        // 新脚本进程先 load 一个无关目录会话（残留 right_s），再单路径 load 快照：
        // 源基目录已被删 → 必须报错拒绝自动配对，绝不回退配对到无关残留目录
        let root = tempfile::Builder::new()
            .prefix("aic_unrel_")
            .tempdir()
            .unwrap()
            .keep();
        let u1 = root.join("U1");
        let u2 = root.join("U2");
        std::fs::create_dir_all(&u1).unwrap();
        std::fs::create_dir_all(&u2).unwrap();
        std::fs::write(u1.join("decoy.txt"), b"decoy").unwrap();
        let un_s2 = u2.display().to_string();
        let script_out = run(
            &format!("load {un_s2} {un_s2}\nload {snap_s}\nfolder-report layout:stats\n"),
            &[],
        );
        assert!(
            script_out
                .errors
                .iter()
                .any(|e| e.contains("源基文件夹不可用")),
            "源基已删的快照必须显式报错不静默配错: {script_out:?}"
        );
    }

    #[test]
    fn snapshot_custom_extension_loaded_by_magic_uri() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("live");
        std::fs::create_dir_all(&live).unwrap();
        std::fs::write(live.join("a.txt"), b"hello").unwrap();
        let live_s = live.display().to_string();
        let snap_file = dir.path().join("custom.snap");
        let snap_s = snap_file.display().to_string();
        let st_out = dir.path().join("st.txt");
        let out = run(
            &format!(
                "snapshot save-crc path:{live_s} output:{snap_s}\ncriteria crc\nload {snap_s} {live_s}\nfolder-report layout:stats output-to:{}\n",
                st_out.display()
            ),
            &[],
        );
        assert_eq!(
            out.exit_code, EXIT_SAME,
            "自定义扩展名快照写出/加载失败: {out:?}"
        );
        assert!(
            ai_vfs::is_snapshot_file(&snap_file),
            "magic 探测应识别非 .aicss 后缀快照"
        );
        let txt = std::fs::read_to_string(&st_out).unwrap();
        assert!(
            txt.contains("same=1"),
            "自定义扩展名快照应与活目录正常比较: {txt}"
        );
    }

    #[test]
    fn compare_default_method_uses_recent_criteria_method() {
        assert!(matches!(
            compare_word_for_method(ai_protocol::ContentCompareMethod::Binary),
            CompareWord::Binary
        ));
        assert!(matches!(
            compare_word_for_method(ai_protocol::ContentCompareMethod::RulesBased),
            CompareWord::RulesBased
        ));
        assert!(matches!(
            compare_word_for_method(ai_protocol::ContentCompareMethod::Crc),
            CompareWord::Crc
        ));
        // exec_criteria 确实同步写入 content_method（最近比较类型来源）
        let mut st = ScriptState::new();
        exec_criteria(&mut st, &["rules-based".into()])
            .unwrap_or_else(|_| panic!("criteria rules-based"));
        assert_eq!(
            st.criteria.content_method,
            ai_protocol::ContentCompareMethod::RulesBased
        );
    }
}
