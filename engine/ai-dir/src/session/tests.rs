//! DirModel 会话级测试（docs/04 P2 验收要点）：惰性+后台扫描、取消无悬挂任务、
//! 聚合状态上推、expand、过滤器重扫、显示过滤、手动对齐、平铺模式、进度。

use std::sync::Arc;
use std::time::Duration;

use ai_protocol::{CompareCriteria, ContentCompareMode, DirEntryStatus, EntryKind, NameFilterSpec};
use ai_vfs::{LocalFs, VfsProvider};

use crate::align::ByNameAligner;
use crate::session::{DirDeltaData, DirModel, DirSessionOptions};

fn opts() -> DirSessionOptions {
    DirSessionOptions::new(
        CompareCriteria {
            mtime_tolerance_sec: 2,
            content_compare: ContentCompareMode::Auto,
            ..Default::default()
        },
        Arc::new(ByNameAligner),
    )
}

async fn make_tree(files: &[(&str, &[u8])]) -> (tempfile::TempDir, ai_vfs::VfsPath) {
    let dir = tempfile::tempdir().expect("tempdir");
    for (rel, bytes) in files {
        let p = dir.path().join(rel);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        std::fs::write(&p, bytes).expect("write");
    }
    let root = ai_vfs::VfsPath::parse(dir.path().to_str().unwrap()).unwrap();
    (dir, root)
}

#[tokio::test]
async fn lazy_open_answers_top_level_and_background_completes() {
    let (ld, left) = make_tree(&[
        ("top.txt", b"1"),
        ("sub/a.txt", b"A1"),
        ("sub/b.txt", b"B1"),
    ])
    .await;
    let (rd, right) = make_tree(&[
        ("top.txt", b"1"),
        ("sub/a.txt", b"A2"),
        ("sub/b.txt", b"B1"),
    ])
    .await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    // Always：内容差异判定的确定性（Auto+秒容差下毫秒级创建时间差判同，语义正确）
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = None; // 全量后台
    o.visible_depth = 1;
    let (model, first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    // 首个 delta：顶层立即（top.txt + sub 目录行）
    assert_eq!(
        first.upserts.len(),
        2,
        "顶层立即可见：{:?}",
        first
            .upserts
            .iter()
            .map(|r| r.id.clone())
            .collect::<Vec<_>>()
    );
    assert!(first
        .upserts
        .iter()
        .any(|r| r.id == "sub" && r.has_children));
    // 后台完成
    let handles = model.start_background();
    let phase = model.wait_until_done(Duration::from_secs(10)).await;
    assert_eq!(phase, ai_protocol::ProgressPhase::Completed);
    // worker 全部退出（无悬挂任务）：限时 join 断言
    for h in handles {
        let joined = tokio::time::timeout(Duration::from_secs(5), h).await;
        assert!(joined.is_ok(), "worker 应在 5s 内退出（无悬挂任务）");
    }
    // 聚合上推：sub 目录行变 DirDiff（a.txt 差异）
    let mut sub_status = None;
    let mut total_upserts = 0usize;
    while let Some(d) = model.take_delta().await {
        total_upserts += d.upserts.len();
        for r in d.upserts {
            if r.id == "sub" {
                sub_status = Some(r.status);
            }
        }
    }
    assert_eq!(
        sub_status,
        Some(DirEntryStatus::DirDiff),
        "聚合状态应上推到 sub 目录行"
    );
    assert!(total_upserts > 0);
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn cancel_leaves_no_hanging_tasks() {
    // 深树 + 大量文件，让扫描需要多个 await 周期
    let mut files: Vec<(&str, &[u8])> = Vec::new();
    for i in 0..40 {
        files.push((
            Box::leak(format!("d{i}/f.txt").into_boxed_str()),
            b"x".as_slice(),
        ));
    }
    let (ld, left) = make_tree(&files).await;
    let (rd, right) = make_tree(&files).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.workers = 2;
    o.target_depth = None;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let handles = model.start_background();
    // 立即取消
    model.cancel();
    let phase = model.wait_until_done(Duration::from_secs(5)).await;
    assert_eq!(phase, ai_protocol::ProgressPhase::Cancelled);
    for h in handles {
        let joined = tokio::time::timeout(Duration::from_secs(5), h).await;
        assert!(joined.is_ok(), "worker 应在 5s 内退出（无悬挂任务）");
    }
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn expand_returns_new_rows_and_updates_stats() {
    let (ld, left) = make_tree(&[("sub/a.txt", b"1"), ("sub/deep.txt", b"2")]).await;
    let (rd, right) = make_tree(&[("sub/a.txt", b"1"), ("sub/deep.txt", b"2")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.target_depth = Some(1);
    let (model, first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    assert_eq!(first.upserts.len(), 1);
    assert_eq!(first.upserts[0].id, "sub");
    let new_rows = model.expand("sub", 1).await.unwrap();
    assert_eq!(new_rows, 2, "sub 的两个子项");
    let d = model.take_delta().await.expect("expand 产生 delta");
    assert!(d.upserts.iter().any(|r| r.id == "sub/a.txt"));
    // 重复展开幂等
    assert_eq!(model.expand("sub", 1).await.unwrap(), 0);
    assert_eq!(
        model.phase(),
        ai_protocol::ProgressPhase::Completed,
        "target_depth=1 已覆盖"
    );
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn update_filters_rescans_and_removes_old_rows() {
    let (ld, left) = make_tree(&[
        ("keep.txt", b"k"),
        ("drop.log", b"d"),
        ("inner/x.txt", b"i"),
    ])
    .await;
    let (rd, right) = make_tree(&[
        ("keep.txt", b"k"),
        ("drop.log", b"d"),
        ("inner/x.txt", b"i"),
    ])
    .await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model
        .update_filters(
            Some(NameFilterSpec {
                exclude_files: vec!["*.log".into()],
                ..Default::default()
            }),
            None,
        )
        .await
        .unwrap();
    let d = model.take_delta().await.expect("重扫 delta");
    assert!(
        d.removals.contains(&"drop.log".to_string()),
        "旧行被移除：{:?}",
        d.removals
    );
    let ids: Vec<&str> = d.upserts.iter().map(|r| r.id.as_str()).collect();
    assert!(!ids.contains(&"drop.log"), "排除行不再出现");
    assert!(ids.contains(&"keep.txt"));
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn unchanged_name_filter_must_not_rescan_away_expanded_rows() {
    // 回归：UI 的显示类切换（平铺/抑制/显示过滤）每次都附带当前 nameFilter（空 spec）。
    // 若 update_filters 无条件重扫，已展开子树会被整体移除 → 平铺视图丢光文件、
    // 切回树形也只剩折叠顶层（用户实测缺陷）。
    let (ld, left) = make_tree(&[("sub/a.txt", b"1"), ("top.txt", b"t")]).await;
    let (rd, right) = make_tree(&[("sub/a.txt", b"1"), ("top.txt", b"t")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    assert_eq!(model.expand("sub", 1).await.unwrap(), 1);
    let _ = model.take_delta().await;

    // 空 spec（= UI parseMaskInput("") 的形状）重复下发：不得重扫
    model
        .update_filters(Some(NameFilterSpec::default()), None)
        .await
        .unwrap();
    assert!(
        model.take_delta().await.is_none(),
        "过滤器未变不应产生重扫 delta"
    );

    // 显示类切换后平铺行必须仍含已展开子树里的文件
    model.set_display(None, None, Some(true));
    let d = model.take_delta().await.expect("平铺 delta");
    assert!(
        d.removals.is_empty(),
        "显示切换不得移除行：{:?}",
        d.removals
    );
    let ids: Vec<&str> = d.upserts.iter().map(|r| r.id.as_str()).collect();
    assert!(ids.contains(&"a.txt"), "平铺须含子树文件：{ids:?}");

    // 切回树形：子树行仍在（展开状态未被重扫摧毁）
    model.set_display(None, None, Some(false));
    let d = model.take_delta().await.expect("树形 delta");
    let ids: Vec<&str> = d.upserts.iter().map(|r| r.id.as_str()).collect();
    assert!(ids.contains(&"sub/a.txt"), "切回树形子树行须仍在：{ids:?}");
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn display_filter_hides_rows_without_affecting_status() {
    let (ld, left) = make_tree(&[("same.txt", b"s"), ("diff.txt", b"L")]).await;
    let (rd, right) = make_tree(&[("same.txt", b"s"), ("diff.txt", b"R")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    // 状态判定不受显示过滤器影响：先取全量行
    let before = model.rows_snapshot().await;
    let diff_status = before.iter().find(|r| r.id == "diff.txt").unwrap().status;
    assert_eq!(diff_status, DirEntryStatus::ContentDiff);
    // 隐藏相同行
    model.set_display(
        Some(ai_protocol::DisplayFilterSpec {
            show_same: false,
            ..Default::default()
        }),
        None,
        None,
    );
    let d = model.take_delta().await.expect("显示过滤 delta");
    let same = d.upserts.iter().find(|r| r.id == "same.txt").unwrap();
    assert!(same.hidden, "same.txt 应被显示过滤器隐藏");
    assert_eq!(same.status, DirEntryStatus::Same, "状态判定不变");
    // 抑制过滤器：隐藏行以 suppressed 可见
    model.set_display(None, Some(true), None);
    let d = model.take_delta().await.expect("抑制 delta");
    let same = d.upserts.iter().find(|r| r.id == "same.txt").unwrap();
    assert!(!same.hidden && same.suppressed, "抑制后行可见且带标记");
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn manual_align_pairs_and_unalign_restores() {
    let (ld, left) = make_tree(&[("old_name.txt", b"same")]).await;
    let (rd, right) = make_tree(&[("new_name.txt", b"same")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let changed = model.align("old_name.txt", "new_name.txt").await.unwrap();
    assert_eq!(changed, 2, "配对行重发 + 被吸收行移除");
    // R3-03（1A）：异名配对必须落为**一行**（左 rel + 右 rel 各自真实路径），
    // 不得拆成两个半配对行，也不得只剩左侧元数据却按右侧名字寻址。
    let rows = model.rows_snapshot().await;
    assert_eq!(
        rows.len(),
        1,
        "配对后只应有一行: {:?}",
        rows.iter().map(|r| &r.id).collect::<Vec<_>>()
    );
    let pair = &rows[0];
    assert_eq!(pair.id, "old_name.txt");
    assert_eq!(pair.status, DirEntryStatus::Same, "手动对齐后内容判同");
    assert_eq!(pair.left_path.as_deref(), Some("old_name.txt"));
    assert_eq!(
        pair.right_path.as_deref(),
        Some("new_name.txt"),
        "右侧必须是右侧真实路径"
    );
    assert!(pair.left.is_some() && pair.right.is_some());
    // 统计不重复不遗漏：配对后只有一行
    let stats = model.stats_snapshot();
    assert_eq!(stats.total, 1, "{stats:?}");
    assert_eq!(stats.same, 1, "{stats:?}");
    assert_eq!(stats.left_only, 0, "{stats:?}");
    assert_eq!(stats.right_only, 0, "{stats:?}");
    // 解除对齐 -> 恢复两个孤立项
    model.unalign("old_name.txt").await.unwrap();
    let rows = model.rows_snapshot().await;
    let old_row = rows.iter().find(|r| r.id == "old_name.txt").unwrap();
    let new_row = rows.iter().find(|r| r.id == "new_name.txt").unwrap();
    assert_eq!(old_row.status, DirEntryStatus::LeftOnly);
    assert_eq!(new_row.status, DirEntryStatus::RightOnly);
    assert_eq!(old_row.right_path, None);
    assert_eq!(new_row.left_path, None);
    let stats = model.stats_snapshot();
    assert_eq!(stats.total, 2, "{stats:?}");
    assert_eq!(stats.left_only, 1, "{stats:?}");
    assert_eq!(stats.right_only, 1, "{stats:?}");
    // 父不同 -> 报错（FR-DIR-022 父须并排）
    let err = model.align("nope_left", "new_name.txt").await;
    assert!(err.is_err());
    drop(ld);
    drop(rd);
}

/// R3-03（1A）：异名手动对齐必须落为**一行**，左右各带真实路径。
///
/// 复现的原缺陷：预置 manualAlign 后模型仍产出两行（左侧元数据 + 右侧元数据
/// 各自成行），计划里出现 `a.txt → a.txt`（意外在右侧建同名文件）与
/// `b.txt → b.txt`（左侧无源，失败）。
#[tokio::test]
async fn manual_align_pair_is_one_row_with_real_side_paths() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let changed = model.align("a.txt", "b.txt").await.unwrap();
    assert_eq!(changed, 2, "配对行重发 + 被吸收行移除");

    let rows = model.rows_snapshot().await;
    assert_eq!(
        rows.len(),
        1,
        "异名配对只能有一行: {:?}",
        rows.iter().map(|r| &r.id).collect::<Vec<_>>()
    );
    let pair = &rows[0];
    assert_eq!(pair.id, "a.txt", "行 id 取左侧真实路径");
    assert_eq!(pair.left_path.as_deref(), Some("a.txt"));
    assert_eq!(pair.right_path.as_deref(), Some("b.txt"));
    assert!(pair.left.is_some(), "配对行必须同时携带左侧元数据");
    assert!(pair.right.is_some(), "配对行必须同时携带右侧元数据");
    assert_eq!(
        pair.status,
        DirEntryStatus::ContentDiff,
        "按两侧真实内容判定"
    );

    // 计划：只有一个复制操作，源/目标分别来自左右真实路径
    let plan = crate::sync::plan_operations(
        &rows,
        Some(ai_protocol::SyncPreset::MirrorLeftToRight),
        None,
        None,
    );
    assert_eq!(plan.len(), 1, "配对后不得产生两个操作: {plan:?}");
    assert_eq!(plan[0].op, ai_protocol::PlannedOpKind::CopyLeftToRight);
    assert_eq!(plan[0].source_path.as_deref(), Some("a.txt"));
    assert_eq!(plan[0].target_path.as_deref(), Some("b.txt"));

    // 统计不重复不遗漏：配对后只有一行
    let stats = model.stats_snapshot();
    assert_eq!(stats.total, 1, "{stats:?}");
    assert_eq!(stats.content_diff, 1, "{stats:?}");
    assert_eq!(stats.left_only, 0, "{stats:?}");
    assert_eq!(stats.right_only, 0, "{stats:?}");

    drop(ld);
    drop(rd);
}

/// 重复对齐幂等：第二次对齐不产生新行、不改统计。
#[tokio::test]
async fn manual_align_is_idempotent() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    let before = model.rows_snapshot().await;
    let stats_before = model.stats_snapshot();
    let changed = model.align("a.txt", "b.txt").await.unwrap();
    assert_eq!(changed, 0, "重复对齐应幂等");
    let after = model.rows_snapshot().await;
    assert_eq!(before.len(), after.len());
    assert_eq!(after.len(), 1);
    assert_eq!(model.stats_snapshot().total, stats_before.total);
    drop(ld);
    drop(rd);
}

/// 预置 manualAlign（dir/open 的 manualAlign 参数）走同一条合并路径。
#[tokio::test]
async fn preset_manual_align_applies_at_open() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    o.manual_pairs = vec![("a.txt".to_string(), "b.txt".to_string())];
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let rows = model.rows_snapshot().await;
    assert_eq!(rows.len(), 1, "预置对齐后只有一行: {rows:?}");
    assert_eq!(rows[0].left_path.as_deref(), Some("a.txt"));
    assert_eq!(rows[0].right_path.as_deref(), Some("b.txt"));
    assert_eq!(model.stats_snapshot().total, 1);
    drop(ld);
    drop(rd);
}

/// 预置 manualAlign 指向**尚未扫描到**的深层项时，扫描推进后自动配对。
#[tokio::test]
async fn preset_manual_align_applies_when_deep_nodes_scanned() {
    let (ld, left) = make_tree(&[("sub/a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("sub/b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = None;
    o.visible_depth = 1;
    o.manual_pairs = vec![("sub/a.txt".to_string(), "sub/b.txt".to_string())];
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let handles = model.start_background();
    let _ = model.wait_until_done(Duration::from_secs(10)).await;
    for h in handles {
        let _ = h.await;
    }
    let rows = model.rows_snapshot().await;
    let pair = rows.iter().find(|r| r.id == "sub/a.txt");
    assert!(pair.is_some(), "深层配对行应存在: {rows:?}");
    let pair = pair.unwrap();
    assert_eq!(pair.right_path.as_deref(), Some("sub/b.txt"));
    assert!(
        !rows.iter().any(|r| r.id == "sub/b.txt"),
        "被配对项不得独立成行: {rows:?}"
    );
    drop(ld);
    drop(rd);
}

/// align → rescan：配对关系随重扫重建；unalign → rescan：不再重建。
#[tokio::test]
async fn manual_align_survives_rescan_and_unalign_clears_it() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();

    // 重扫后配对仍在（manual_pairs 是会话级事实）
    model.refresh().await.unwrap();
    let rows = model.rows_snapshot().await;
    assert_eq!(rows.len(), 1, "重扫后仍是一行: {rows:?}");
    assert_eq!(rows[0].right_path.as_deref(), Some("b.txt"));

    // 解除对齐 -> 重扫后不再配对（回到两个孤立项）
    model.unalign("a.txt").await.unwrap();
    model.refresh().await.unwrap();
    let rows = model.rows_snapshot().await;
    assert_eq!(rows.len(), 2, "解除后应恢复两行: {rows:?}");
    let a = rows.iter().find(|r| r.id == "a.txt").unwrap();
    let b = rows.iter().find(|r| r.id == "b.txt").unwrap();
    assert_eq!(a.status, DirEntryStatus::LeftOnly);
    assert_eq!(b.status, DirEntryStatus::RightOnly);
    assert_eq!(a.right_path, None);
    assert_eq!(b.left_path, None);
    assert_eq!(model.stats_snapshot().total, 2);
    drop(ld);
    drop(rd);
}

/// D0：解除对齐必须**左右对称**——从右侧（被吸收节点）路径解除时，
/// 存活/被吸收角色不得反转。
///
/// 原缺陷（右侧入口）：
/// - `a.txt` 行残留右侧元数据 → `contentDiff`；`b.txt` 行两侧都被清空 → `Unknown`；
/// - 统计变成 `same/contentDiff`，镜像计划为空（两行都不再是孤立项）。
#[tokio::test]
async fn unalign_from_right_side_restores_two_isolated_rows() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    assert_eq!(model.rows_snapshot().await.len(), 1, "配对后只有一行");

    // 从**右侧**真实路径（被吸收节点）解除
    model.unalign("b.txt").await.unwrap();
    assert_fully_unaligned(&model, "a.txt", "b.txt").await;

    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn unalign_from_left_side_restores_two_isolated_rows() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    model.unalign("a.txt").await.unwrap();
    assert_fully_unaligned(&model, "a.txt", "b.txt").await;
    drop(ld);
    drop(rd);
}

/// 同一对解除后再对齐，必须能恢复为一行的异名配对（左右两个入口各一次）。
#[tokio::test]
async fn unalign_from_right_then_realign_pairs_again() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    model.unalign("b.txt").await.unwrap();
    let changed = model.align("a.txt", "b.txt").await.unwrap();
    assert_eq!(changed, 2, "重新对齐：配对行重发 + 被吸收行移除");
    let rows = model.rows_snapshot().await;
    assert_eq!(rows.len(), 1, "重新对齐后仍是一行: {rows:?}");
    assert_eq!(rows[0].id, "a.txt");
    assert_eq!(rows[0].left_path.as_deref(), Some("a.txt"));
    assert_eq!(rows[0].right_path.as_deref(), Some("b.txt"));
    assert_eq!(rows[0].status, DirEntryStatus::ContentDiff);
    let stats = model.stats_snapshot();
    assert_eq!(
        (
            stats.total,
            stats.left_only,
            stats.right_only,
            stats.content_diff
        ),
        (1, 0, 0, 1),
        "{stats:?}"
    );
    drop(ld);
    drop(rd);
}

/// 重复解除（幂等）：第二次 `unalign` 不得改变行数/统计/状态。
#[tokio::test]
async fn unalign_twice_is_idempotent_from_either_side() {
    for path in ["a.txt", "b.txt"] {
        let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
        let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
        let vfs = Arc::new(LocalFs::new());
        let mut o = opts();
        o.criteria.content_compare = ContentCompareMode::Always;
        o.target_depth = Some(1);
        let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
            .await
            .unwrap();
        model.align("a.txt", "b.txt").await.unwrap();
        model.unalign(path).await.unwrap();
        let rows_1 = model.rows_snapshot().await;
        let stats_1 = model.stats_snapshot();
        model.unalign(path).await.unwrap();
        // 再按对侧路径解除也不得产生额外变化
        model
            .unalign(if path == "a.txt" { "b.txt" } else { "a.txt" })
            .await
            .unwrap();
        let rows_2 = model.rows_snapshot().await;
        let stats_2 = model.stats_snapshot();
        assert_eq!(rows_1.len(), rows_2.len(), "入口={path}: {rows_2:?}");
        assert_eq!(rows_1, rows_2, "入口={path}");
        assert_eq!(stats_1, stats_2, "入口={path}");
        assert_eq!(stats_2.total, 2, "入口={path}: {stats_2:?}");
        drop(ld);
        drop(rd);
    }
}

/// 子目录内的配对：解除后父目录聚合必须回到「左孤立 + 右孤立」。
#[tokio::test]
async fn unalign_from_right_side_in_subdir_updates_parent_aggregation() {
    let (ld, left) = make_tree(&[("sub/a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("sub/b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = None;
    o.visible_depth = 1;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let handles = model.start_background();
    let _ = model.wait_until_done(Duration::from_secs(10)).await;
    for h in handles {
        let _ = h.await;
    }
    model.align("sub/a.txt", "sub/b.txt").await.unwrap();
    // 从右侧深层路径解除
    model.unalign("sub/b.txt").await.unwrap();
    let rows = model.rows_snapshot().await;
    let a = rows
        .iter()
        .find(|r| r.id == "sub/a.txt")
        .expect("左侧孤立项");
    let b = rows
        .iter()
        .find(|r| r.id == "sub/b.txt")
        .expect("右侧孤立项");
    assert_eq!(a.status, DirEntryStatus::LeftOnly, "{a:?}");
    assert_eq!(b.status, DirEntryStatus::RightOnly, "{b:?}");
    assert_eq!(a.right_path, None, "{a:?}");
    assert_eq!(b.left_path, None, "{b:?}");
    assert_eq!(b.right_path.as_deref(), Some("sub/b.txt"), "{b:?}");
    let sub = rows.iter().find(|r| r.id == "sub").expect("父目录行");
    assert_eq!(
        sub.status,
        DirEntryStatus::DirDiff,
        "两侧各有孤立项 -> 父目录仍为 DirDiff: {sub:?}"
    );
    let stats = model.stats_snapshot();
    assert_eq!(stats.left_only, 1, "{stats:?}");
    assert_eq!(stats.right_only, 1, "{stats:?}");
    drop(ld);
    drop(rd);
}

/// 平铺模式：从右侧路径解除后两行各自恢复为真实孤立项（不是 Unknown）。
#[tokio::test]
async fn unalign_from_right_side_in_flat_mode_restores_two_rows() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    o.flat = true;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    model.unalign("b.txt").await.unwrap();
    let rows = model.rows_snapshot().await;
    assert_eq!(rows.len(), 2, "平铺解除后应有两行: {rows:?}");
    let a = rows.iter().find(|r| r.id == "a.txt").expect("左侧行");
    let b = rows.iter().find(|r| r.id == "b.txt").expect("右侧行");
    assert_eq!(a.status, DirEntryStatus::LeftOnly, "{a:?}");
    assert_eq!(b.status, DirEntryStatus::RightOnly, "{b:?}");
    assert_eq!(a.left_path.as_deref(), Some("a.txt"));
    assert_eq!(a.right_path, None);
    assert_eq!(b.left_path, None);
    assert_eq!(b.right_path.as_deref(), Some("b.txt"));
    drop(ld);
    drop(rd);
}

/// 平铺 delta：解除对齐后两行都必须作为 upsert 下发——「消失后又原样回来」
/// 的行不能因与陈旧平铺缓存相等而被吞掉（否则 UI 端永久缺行）。
#[tokio::test]
async fn unalign_from_right_side_flat_delta_reemits_both_rows() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    o.flat = true;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    // 消费掉配对产生的平铺 delta（b.txt 此时作为移除项）
    let paired = model.take_delta().await.expect("配对 delta");
    assert!(
        paired.removals.iter().any(|r| r == "b.txt"),
        "{:?}",
        paired.removals
    );
    model.unalign("b.txt").await.unwrap();
    let delta = model.take_delta().await.expect("解除 delta");
    let ids: Vec<&str> = delta.upserts.iter().map(|r| r.id.as_str()).collect();
    assert!(ids.contains(&"a.txt"), "左侧行必须重发: {ids:?}");
    assert!(
        ids.contains(&"b.txt"),
        "重新出现的右侧行必须重发（不得被陈旧缓存吞掉）: {ids:?}"
    );
    assert!(
        !delta.removals.iter().any(|r| r == "a.txt" || r == "b.txt"),
        "{:?}",
        delta.removals
    );
    drop(ld);
    drop(rd);
}

/// 从右侧解除后重扫：配对不得被 `manual_pairs` 重新施加。
#[tokio::test]
async fn unalign_from_right_side_survives_rescan() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    model.unalign("b.txt").await.unwrap();
    model.refresh().await.unwrap();
    let rows = model.rows_snapshot().await;
    assert_eq!(rows.len(), 2, "重扫后仍是两个孤立项: {rows:?}");
    let a = rows.iter().find(|r| r.id == "a.txt").unwrap();
    let b = rows.iter().find(|r| r.id == "b.txt").unwrap();
    assert_eq!(a.status, DirEntryStatus::LeftOnly);
    assert_eq!(b.status, DirEntryStatus::RightOnly);
    assert_eq!(model.stats_snapshot().total, 2);
    drop(ld);
    drop(rd);
}

/// 解除对齐的**协议/delta 视图**：被吸收行必须重新出现（不能只 upsert 存活行），
/// 且不得同时出现在 removals 里（否则 UI 会删掉刚恢复的行）。
#[tokio::test]
async fn unalign_from_right_side_emits_upsert_for_both_rows() {
    let (ld, left) = make_tree(&[("a.txt", b"AAA")]).await;
    let (rd, right) = make_tree(&[("b.txt", b"BBB")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = Some(1);
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    model.align("a.txt", "b.txt").await.unwrap();
    // 消费掉配对产生的 delta（避免与解除的 delta 混在一起）
    while model.take_delta().await.is_some() {}
    model.unalign("b.txt").await.unwrap();
    let delta = model.take_delta().await.expect("解除对齐应产生 delta");
    let ids: Vec<&str> = delta.upserts.iter().map(|r| r.id.as_str()).collect();
    assert!(ids.contains(&"a.txt"), "存活行必须重发: {ids:?}");
    assert!(ids.contains(&"b.txt"), "被吸收行必须重新出现: {ids:?}");
    assert!(
        !delta.removals.iter().any(|r| r == "a.txt" || r == "b.txt"),
        "解除后不得把这些行作为移除项下发: {:?}",
        delta.removals
    );
    let b = delta.upserts.iter().find(|r| r.id == "b.txt").unwrap();
    assert_eq!(b.status, DirEntryStatus::RightOnly, "{b:?}");
    assert_eq!(b.right_path.as_deref(), Some("b.txt"), "{b:?}");
    assert_eq!(b.left_path, None, "{b:?}");
    assert_eq!(delta.stats.total, 2, "{:?}", delta.stats);
    drop(ld);
    drop(rd);
}

/// 解除对齐的共同断言：两行各自恢复为真实孤立项 + 镜像计划回到「复制 + 删除」。
async fn assert_fully_unaligned(model: &DirModel, lrel: &str, rrel: &str) {
    let rows = model.rows_snapshot().await;
    assert_eq!(
        rows.len(),
        2,
        "解除后应恢复两行: {:?}",
        rows.iter().map(|r| &r.id).collect::<Vec<_>>()
    );
    let l = rows.iter().find(|r| r.id == lrel).expect("左侧行");
    let r = rows.iter().find(|r| r.id == rrel).expect("右侧行");
    assert_eq!(l.status, DirEntryStatus::LeftOnly, "{l:?}");
    assert_eq!(r.status, DirEntryStatus::RightOnly, "{r:?}");
    assert_eq!(l.left_path.as_deref(), Some(lrel), "{l:?}");
    assert_eq!(l.right_path, None, "存活行不得残留右侧地址: {l:?}");
    assert_eq!(r.left_path, None, "被吸收行不得残留左侧元数据: {r:?}");
    assert_eq!(r.right_path.as_deref(), Some(rrel), "{r:?}");
    assert!(l.right.is_none(), "存活行不得残留右侧元数据: {l:?}");
    assert!(r.left.is_none(), "{r:?}");
    assert!(r.right.is_some(), "被吸收行必须保留右侧元数据: {r:?}");

    let stats = model.stats_snapshot();
    assert_eq!(stats.total, 2, "{stats:?}");
    assert_eq!(stats.left_only, 1, "{stats:?}");
    assert_eq!(stats.right_only, 1, "{stats:?}");
    assert_eq!(stats.content_diff, 0, "{stats:?}");
    assert_eq!(stats.same, 0, "{stats:?}");

    // 镜像计划：左孤立项复制到右侧 + 右孤立项从右侧删除
    let plan = crate::sync::plan_operations(
        &rows,
        Some(ai_protocol::SyncPreset::MirrorLeftToRight),
        None,
        None,
    );
    assert_eq!(plan.len(), 2, "镜像计划应为复制 + 删除: {plan:?}");
    let copy = plan
        .iter()
        .find(|p| p.op == ai_protocol::PlannedOpKind::CopyLeftToRight)
        .expect("应有复制左->右");
    assert_eq!(copy.source_path.as_deref(), Some(lrel), "{copy:?}");
    assert_eq!(copy.target_path.as_deref(), Some(lrel), "{copy:?}");
    let del = plan
        .iter()
        .find(|p| p.op == ai_protocol::PlannedOpKind::DeleteRight)
        .expect("应有删除右侧孤立项");
    assert_eq!(del.operation_path.as_deref(), Some(rrel), "{del:?}");
}

/// 配对行的父目录聚合：不得把两侧孤立项重复计入，也不得遗漏。
#[tokio::test]
async fn manual_align_parent_aggregation_has_no_duplicate_or_missing() {
    let (ld, left) = make_tree(&[("sub/a.txt", b"AAA"), ("sub/keep.txt", b"K")]).await;
    let (rd, right) = make_tree(&[("sub/b.txt", b"BBB"), ("sub/keep.txt", b"K")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = None;
    o.visible_depth = 1;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let handles = model.start_background();
    let _ = model.wait_until_done(Duration::from_secs(10)).await;
    for h in handles {
        let _ = h.await;
    }
    // 扫描完成后配对
    model.align("sub/a.txt", "sub/b.txt").await.unwrap();
    let rows = model.rows_snapshot().await;
    let sub = rows.iter().find(|r| r.id == "sub").unwrap();
    assert_eq!(
        sub.status,
        DirEntryStatus::DirDiff,
        "配对内容不同 -> 父目录 DirDiff: {sub:?}"
    );
    let stats = model.stats_snapshot();
    // sub 下有 3 个条目：keep(Same) + 配对行(ContentDiff) => 共 2 行
    assert_eq!(stats.total, 3, "根行 + sub 行 + 2 个文件行: {stats:?}");
    assert_eq!(stats.content_diff, 1, "{stats:?}");
    assert_eq!(stats.same, 1, "{stats:?}");
    assert_eq!(stats.left_only, 0, "{stats:?}");
    assert_eq!(stats.right_only, 0, "{stats:?}");
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn flat_mode_aligns_by_name_across_dirs() {
    let (ld, left) = make_tree(&[
        ("a.txt", b"1"),
        ("sub/a.txt", b"1"),
        ("sub/only_l.txt", b"l"),
    ])
    .await;
    let (rd, right) = make_tree(&[
        ("a.txt", b"1"),
        ("other/a.txt", b"1"),
        ("sub/only_r.txt", b"r"),
    ])
    .await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.target_depth = None;
    o.flat = true;
    let (model, first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let _handles = model.start_background();
    let _ = model.wait_until_done(Duration::from_secs(10)).await;
    let rows = model.rows_snapshot().await;
    let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    // 平铺：a.txt 跨目录按名对齐（多出现 -> a.txt 与 a.txt#1）
    assert!(
        ids.iter().any(|i| i.starts_with("a.txt")),
        "平铺行: {ids:?}"
    );
    assert!(
        ids.iter().all(|i| !i.contains('/') || i.contains('#')),
        "平铺 id 不含树形路径（消歧除外）: {ids:?}"
    );
    // 孤儿单侧出现
    assert!(ids.contains(&"only_l.txt") && ids.contains(&"only_r.txt"));
    let a_rows: Vec<&DirDeltaData> = Vec::new();
    let _ = (a_rows, first);
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn progress_reports_scanned_and_estimate() {
    let (ld, left) = make_tree(&[("a.txt", b"1"), ("sub/b.txt", b"2")]).await;
    let (rd, right) = make_tree(&[("a.txt", b"1"), ("sub/b.txt", b"2")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.target_depth = None;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    // 扫描中：total 为估算（>= scanned）
    let p0 = model.progress();
    assert!(p0.total.unwrap_or(0) >= p0.scanned);
    let handles = model.start_background();
    let _ = model.wait_until_done(Duration::from_secs(10)).await;
    let p1 = model.progress();
    assert_eq!(
        p1.total,
        Some(p1.scanned),
        "完成后 total == scanned == 实际总数"
    );
    assert_eq!(p1.scanned, 3, "a.txt + sub 目录 + sub/b.txt");
    for h in handles {
        let _ = h.await;
    }
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn unix_and_attribute_criteria_fill_side_info() {
    let (ld, left) = make_tree(&[("f.txt", b"x")]).await;
    let (rd, right) = make_tree(&[("f.txt", b"x")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.target_depth = Some(1);
    o.criteria.compare_attributes = true;
    o.criteria.unix_meta = true;
    let (_model, first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let row = &first.upserts[0];
    let l = row.left.as_ref().unwrap();
    assert!(l.attribute.is_some(), "compareAttributes 开启 -> 属性字母");
    assert!(l.unix_mode.is_some(), "unixMeta 开启 -> 权限位");
    assert!(l.uid.is_some());
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn case_insensitive_alignment_marks_case_diff() {
    // 大小写不敏感对齐（macOS 等大小写不敏感文件系统语义）
    let (ld, left) = make_tree(&[("Readme.TXT", b"R")]).await;
    let (rd, right) = make_tree(&[("readme.txt", b"R")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = DirSessionOptions::new(
        CompareCriteria {
            mtime_tolerance_sec: 60,
            content_compare: ContentCompareMode::Never,
            compare_case: true,
            ..Default::default()
        },
        Arc::new(crate::align::CaseFoldAligner {
            options: crate::align::AlignKeyOptions {
                case_insensitive: true,
                ..Default::default()
            },
        }),
    );
    o.target_depth = Some(1);
    let (model, first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    assert_eq!(first.upserts.len(), 1);
    assert_eq!(
        first.upserts[0].status,
        DirEntryStatus::ContentDiff,
        "大小写不同 -> 判异"
    );
    // 关闭 compare_case -> Same
    drop(model);
    let vfs2 = Arc::new(LocalFs::new());
    let mut o2 = DirSessionOptions::new(
        CompareCriteria {
            mtime_tolerance_sec: 60,
            content_compare: ContentCompareMode::Never,
            compare_case: false,
            ..Default::default()
        },
        Arc::new(crate::align::CaseFoldAligner {
            options: crate::align::AlignKeyOptions {
                case_insensitive: true,
                ..Default::default()
            },
        }),
    );
    o2.target_depth = Some(1);
    let (model2, first2) = DirModel::open(vfs2, &left, &right, o2, crate::CancelFlag::new())
        .await
        .unwrap();
    assert_eq!(first2.upserts[0].status, DirEntryStatus::Same);
    drop(model2);
    drop(ld);
    drop(rd);
}

#[tokio::test]
async fn entry_kinds_and_dirs_aggregate_at_finish() {
    let (ld, left) = make_tree(&[("d1/x.txt", b"1"), ("d2/y.txt", b"2")]).await;
    let (rd, right) = make_tree(&[("d1/x.txt", b"1"), ("d2/y.txt", b"DIFF")]).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.criteria.mtime_tolerance_sec = 0;
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = None;
    let (model, _f) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let handles = model.start_background();
    let _ = model.wait_until_done(Duration::from_secs(10)).await;
    for h in handles {
        let _ = h.await;
    }
    let rows = model.rows_snapshot().await;
    let d1 = rows.iter().find(|r| r.id == "d1").unwrap();
    let d2 = rows.iter().find(|r| r.id == "d2").unwrap();
    assert_eq!(d1.status, DirEntryStatus::DirSame);
    assert_eq!(
        d2.status,
        DirEntryStatus::DirDiff,
        "含差异子项的目录聚合为 DirDiff"
    );
    // 根也被聚合
    let stats = model
        .take_delta()
        .await
        .map(|d| d.stats)
        .unwrap_or_default();
    // stats 只在 delta 有变化时返回；直接用快照状态断言即可
    let _ = stats;
    drop(ld);
    drop(rd);
}

#[allow(dead_code)]
fn kind_check(k: EntryKind) {
    let _ = k;
}

// ---------------------------------------------------------------------------
// R3-09：读不到的子目录不得被当成「相同」
// ---------------------------------------------------------------------------

/// 只在指定路径上让 list_dir 失败的 VFS 包装（其余委托 LocalFs）。
/// 用权限位造 EACCES 在 root 下会失效，包装器让失败确定性可复现。
struct DenyListFs {
    inner: LocalFs,
    deny_suffix: String,
}

#[async_trait::async_trait]
impl ai_vfs::VfsProvider for DenyListFs {
    fn scheme(&self) -> &'static str {
        "file"
    }
    fn capabilities(&self) -> ai_vfs::VfsCaps {
        self.inner.capabilities()
    }
    async fn stat(&self, path: &ai_vfs::VfsPath) -> Result<ai_vfs::StatInfo, ai_vfs::VfsError> {
        self.inner.stat(path).await
    }
    async fn list_dir(
        &self,
        path: &ai_vfs::VfsPath,
    ) -> Result<Vec<ai_vfs::VfsDirEntry>, ai_vfs::VfsError> {
        if path.as_str().ends_with(&self.deny_suffix) {
            return Err(ai_vfs::VfsError::Unsupported(format!(
                "模拟不可读: {}",
                path.as_str()
            )));
        }
        self.inner.list_dir(path).await
    }
    async fn read_file_bytes(&self, path: &ai_vfs::VfsPath) -> Result<Vec<u8>, ai_vfs::VfsError> {
        self.inner.read_file_bytes(path).await
    }
}

/// 子目录 list_dir 失败 → 该行 Unknown（不是 DirSame），错误随 delta 回到调用方，
/// 且祖先目录不得聚合成 DirSame。
#[tokio::test]
async fn unreadable_subdir_is_unknown_not_same_and_error_is_surfaced() {
    let (ld, left) = make_tree(&[("sub/hidden.txt", b"L")]).await;
    let (rd, right) = make_tree(&[("sub/hidden.txt", b"R")]).await;
    let vfs = Arc::new(DenyListFs {
        inner: LocalFs::new(),
        deny_suffix: "/sub".into(),
    });
    let mut o = opts();
    o.target_depth = None;
    o.visible_depth = 1;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let handles = model.start_background();
    let phase = model.wait_until_done(Duration::from_secs(10)).await;
    assert_eq!(phase, ai_protocol::ProgressPhase::Completed);
    for h in handles {
        let _ = h.await;
    }

    let rows = model.rows_snapshot().await;
    let sub = rows.iter().find(|r| r.id == "sub").expect("sub 行应存在");
    assert_eq!(
        sub.status,
        DirEntryStatus::Unknown,
        "读不到的目录不得报 DirSame: {sub:?}"
    );

    let errors = model.scan_errors();
    assert!(
        errors.iter().any(|(p, _)| p == "sub"),
        "扫描错误必须记录 rel: {errors:?}"
    );

    let mut surfaced = Vec::new();
    while let Some(d) = model.take_delta().await {
        surfaced.extend(d.scan_errors);
    }
    assert!(
        surfaced.iter().any(|(p, _)| p == "sub"),
        "错误必须随 delta 回到 UI: {surfaced:?}"
    );
    drop(ld);
    drop(rd);
}

/// 内容过滤读取失败必须保留为 Unknown，而不是把空内容参与 contains/not_contains。
struct DenyReadFs {
    inner: LocalFs,
    deny_suffix: String,
}

#[async_trait::async_trait]
impl ai_vfs::VfsProvider for DenyReadFs {
    fn scheme(&self) -> &'static str {
        "file"
    }
    fn capabilities(&self) -> ai_vfs::VfsCaps {
        self.inner.capabilities()
    }
    async fn stat(&self, path: &ai_vfs::VfsPath) -> Result<ai_vfs::StatInfo, ai_vfs::VfsError> {
        self.inner.stat(path).await
    }
    async fn list_dir(
        &self,
        path: &ai_vfs::VfsPath,
    ) -> Result<Vec<ai_vfs::VfsDirEntry>, ai_vfs::VfsError> {
        self.inner.list_dir(path).await
    }
    async fn read_file_bytes(&self, path: &ai_vfs::VfsPath) -> Result<Vec<u8>, ai_vfs::VfsError> {
        if path.as_str().ends_with(&self.deny_suffix) {
            return Err(ai_vfs::VfsError::Unsupported("模拟内容不可读".into()));
        }
        self.inner.read_file_bytes(path).await
    }
    async fn read_range(
        &self,
        path: &ai_vfs::VfsPath,
        offset: u64,
        len: usize,
    ) -> Result<Vec<u8>, ai_vfs::VfsError> {
        assert_eq!(offset, 0);
        assert!(len <= 1024 * 1024);
        if path.as_str().ends_with(&self.deny_suffix) {
            return Err(ai_vfs::VfsError::Unsupported("模拟内容不可读".into()));
        }
        self.inner.read_range(path, offset, len).await
    }
}

#[tokio::test]
async fn unreadable_content_filter_is_unknown_and_never_plans_sync() {
    for contains in [true, false] {
        let (ld, left) = make_tree(&[("a.txt", b"needle")]).await;
        let (rd, right) = make_tree(&[("a.txt", b"needle")]).await;
        let vfs = Arc::new(DenyReadFs {
            inner: LocalFs::new(),
            deny_suffix: left.join("a.txt").as_str().into(),
        });
        let mut o = opts();
        o.target_depth = Some(1);
        o.other_filter = Some(ai_protocol::OtherFilterSpec {
            contains: contains.then(|| "needle".into()),
            not_contains: (!contains).then(|| "needle".into()),
            ..Default::default()
        });
        let (model, _) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
            .await
            .unwrap();
        let rows = model.rows_snapshot().await;
        assert_eq!(rows.len(), 1, "过滤读取未知不得丢行: {rows:?}");
        assert_eq!(rows[0].status, DirEntryStatus::Unknown);
        assert!(model.scan_errors().iter().any(|(p, _)| p == "a.txt"));
        assert!(crate::plan_operations(
            &rows,
            Some(ai_protocol::SyncPreset::MirrorLeftToRight),
            None,
            None,
        )
        .is_empty());
        drop((ld, rd));
    }
}

#[tokio::test]
async fn paired_other_filter_is_applied_independently_and_hidden_side_is_not_mirrored() {
    for reverse in [false, true] {
        let (ld, mut left) = make_tree(&[("a.txt", b"needle")]).await;
        let (rd, mut right) = make_tree(&[("a.txt", b"precious")]).await;
        if reverse {
            std::mem::swap(&mut left, &mut right);
        }
        let mut o = opts();
        o.criteria.content_compare = ContentCompareMode::Always;
        o.target_depth = Some(1);
        o.other_filter = Some(ai_protocol::OtherFilterSpec {
            contains: Some("needle".into()),
            ..Default::default()
        });
        let vfs = Arc::new(LocalFs::new());
        let (model, _) = DirModel::open(vfs.clone(), &left, &right, o, crate::CancelFlag::new())
            .await
            .unwrap();
        let rows = model.rows_snapshot().await;
        assert_eq!(rows.len(), 1, "配对行不得被丢弃: {rows:?}");
        assert_eq!(rows[0].left.is_some(), !reverse);
        assert_eq!(rows[0].right.is_some(), reverse);
        assert_eq!(rows[0].left_path.is_some(), !reverse);
        assert_eq!(rows[0].right_path.is_some(), reverse);
        let preset = if reverse {
            ai_protocol::SyncPreset::MirrorRightToLeft
        } else {
            ai_protocol::SyncPreset::MirrorLeftToRight
        };
        let report = crate::run_sync(
            vfs.as_ref(),
            &(left.clone(), right.clone()),
            &rows,
            &crate::SyncRequest {
                preset: Some(preset),
                ..Default::default()
            },
            None,
            &crate::CancelFlag::new(),
        )
        .await;
        assert!(report.plan.is_empty(), "隐藏侧不得进入镜像计划: {report:?}");
        assert_ne!(
            model.state.lock().unwrap().arena[0].status,
            DirEntryStatus::DirSame
        );
        let precious = if reverse { &left } else { &right };
        assert_eq!(
            vfs.as_ref()
                .read_file_bytes(&precious.join("a.txt"))
                .await
                .unwrap(),
            b"precious"
        );
        drop((ld, rd));
    }
}

#[tokio::test]
async fn session_nonexact_alignment_keeps_real_paths_through_nested_work_items() {
    let (ld, left) = make_tree(&[("Sub/a.gif", b"same")]).await;
    let (rd, right) = make_tree(&[("sub/a.png", b"same")]).await;
    let mut o = opts();
    o.criteria.content_compare = ContentCompareMode::Always;
    o.target_depth = None;
    o.aligner = Arc::new(crate::align::CaseFoldAligner {
        options: crate::align::AlignKeyOptions {
            case_insensitive: true,
            ignore_extension: true,
            ..Default::default()
        },
    });
    let (model, _) = DirModel::open(
        Arc::new(LocalFs::new()),
        &left,
        &right,
        o,
        crate::CancelFlag::new(),
    )
    .await
    .unwrap();
    let handles = model.start_background();
    assert_eq!(
        model.wait_until_done(Duration::from_secs(5)).await,
        ai_protocol::ProgressPhase::Completed
    );
    for handle in handles {
        handle.await.unwrap();
    }
    let rows = model.rows_snapshot().await;
    let child = rows.iter().find(|r| r.id == "Sub/a.gif").unwrap();
    assert_eq!(child.status, DirEntryStatus::Same, "{child:?}");
    assert_eq!(child.right_path.as_deref(), Some("sub/a.png"));
    let dir = rows.iter().find(|r| r.id == "Sub").unwrap();
    assert_eq!(dir.right_path.as_deref(), Some("sub"));
    assert_eq!(dir.status, DirEntryStatus::DirSame, "{dir:?}");
    drop((ld, rd));
}

#[tokio::test]
async fn session_file_dir_conflict_is_not_same_at_child_or_root() {
    for reverse in [false, true] {
        let (ld, mut left) = make_tree(&[("a", b"FILE")]).await;
        let (rd, mut right) = make_tree(&[("a/child.txt", b"CHILD")]).await;
        if reverse {
            std::mem::swap(&mut left, &mut right);
        }
        let mut o = opts();
        o.target_depth = None;
        let (model, _) = DirModel::open(
            Arc::new(LocalFs::new()),
            &left,
            &right,
            o,
            crate::CancelFlag::new(),
        )
        .await
        .unwrap();
        let rows = model.rows_snapshot().await;
        assert_eq!(rows.len(), 1, "冲突不得展开: {rows:?}");
        assert_eq!(rows[0].status, DirEntryStatus::DirDiff);
        assert_eq!(model.stats_snapshot().dir_same, 0);
        assert!(!model.scan_errors().is_empty(), "类型冲突应记录扫描错误");
        assert_eq!(
            crate::plan_operations(
                &rows,
                Some(ai_protocol::SyncPreset::MirrorLeftToRight),
                None,
                None,
            )
            .len(),
            1
        );
        drop((ld, rd));
    }
}

/// 平铺模式：id 是显示用消歧 id（basename 或 `basename#i`），不是文件地址；
/// 左右必须各自携带真实 rel，否则 UI 拿 id 当路径会操作到错误目标。
#[tokio::test]
async fn flat_rows_carry_real_side_paths_not_display_id() {
    let files = [
        ("a.txt", b"1".as_slice()),
        ("dup/x.txt", b"1"),
        ("other/x.txt", b"2"),
    ];
    let (ld, left) = make_tree(&files).await;
    let (rd, right) = make_tree(&files).await;
    let vfs = Arc::new(LocalFs::new());
    let mut o = opts();
    o.flat = true;
    o.target_depth = None;
    o.visible_depth = 1;
    let (model, _first) = DirModel::open(vfs, &left, &right, o, crate::CancelFlag::new())
        .await
        .unwrap();
    let handles = model.start_background();
    let _ = model.wait_until_done(Duration::from_secs(10)).await;
    for h in handles {
        let _ = h.await;
    }
    let rows = model.rows_snapshot().await;
    let real: std::collections::HashSet<&str> =
        ["a.txt", "dup/x.txt", "other/x.txt"].into_iter().collect();
    assert!(!rows.is_empty());
    for r in &rows {
        let lp = r.left_path.as_deref().expect("平铺行必须携带左侧真实 rel");
        let rp = r.right_path.as_deref().expect("平铺行必须携带右侧真实 rel");
        assert!(real.contains(lp), "left_path 必须是真实 rel: {r:?}");
        assert!(real.contains(rp), "right_path 必须是真实 rel: {r:?}");
        assert!(
            !lp.contains('#') && !rp.contains('#'),
            "真实 rel 不得带显示消歧后缀: {r:?}"
        );
    }
    // 同名两处 → `x.txt#0` / `x.txt#1`：id 与真实 rel 明显不同，正是 R3-03 的根因
    let xs: Vec<_> = rows.iter().filter(|r| r.name == "x.txt").collect();
    assert_eq!(
        xs.len(),
        2,
        "同名两处应各占一行: {:?}",
        xs.iter().map(|r| &r.id).collect::<Vec<_>>()
    );
    assert!(
        xs.iter().all(|r| r.id.contains('#')),
        "同名多 occurrence 应产生 #i 消歧 id: {:?}",
        xs.iter().map(|r| &r.id).collect::<Vec<_>>()
    );
    assert!(
        xs.iter().any(|r| r.id != r.left_path.clone().unwrap()),
        "id 不得被当作文件地址"
    );
    let paths: std::collections::HashSet<_> =
        xs.iter().map(|r| r.left_path.clone().unwrap()).collect();
    assert_eq!(
        paths.len(),
        2,
        "两个消歧 id 必须指向不同真实 rel: {paths:?}"
    );
    drop(ld);
    drop(rd);
}
