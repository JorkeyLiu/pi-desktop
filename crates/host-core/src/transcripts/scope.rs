//! Renderer-facing history scopes over the physical transcript layout.
//!
//! A scope selects a set of physical message rows without changing the
//! transcript's own coordinates. `messageStart` / `messageEnd` stay physical;
//! the page limit counts selected rows only, so a delegation page is not
//! consumed by the parent conversation's volume.

use serde::{Deserialize, Serialize};

use super::layout::TranscriptLayout;

/// Which history a renderer read means. The wire form is the enum's serde
/// representation: `{"kind":"main"}` or
/// `{"kind":"delegation","id":"…"}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum HistoryScope {
    Main,
    Delegation { id: String },
}

/// The rows one scope selects, plus the root Task records that identify the
/// whole chain and the canonical identity to echo back.
#[derive(Debug, Default, Clone)]
pub(crate) struct ScopedSelection {
    /// Selected physical message indexes, ascending.
    pub(crate) selected: Vec<usize>,
    /// Physical Task rows that identify the selected chain, ascending.
    pub(crate) context: Vec<usize>,
    /// The Task call id of each context row, aligned with `context`.
    pub(crate) context_calls: Vec<String>,
    /// First selected child physical index per Task call id.
    ///
    /// A run's `Task` row physically precedes its children, so the smallest
    /// selected child of a call is that call's own opening: the row after
    /// which the run's prompt belongs. Physical coordinates only; live rows
    /// have none and are never listed here.
    pub(crate) first_child: std::collections::HashMap<String, usize>,
    /// Canonical scope echo: the stable chain identity when one exists.
    pub(crate) canonical: Option<HistoryScope>,
}

/// One page of selected rows. `start` / `end` are physical coordinates;
/// `from` / `to` index into the selection itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScopedPage {
    pub(crate) start: usize,
    pub(crate) end: usize,
    pub(crate) from: usize,
    pub(crate) to: usize,
    pub(crate) has_more_before: bool,
    pub(crate) has_more_after: bool,
}

/// Select the history rows a scope names.
pub(crate) fn select(layout: &TranscriptLayout, scope: &HistoryScope) -> ScopedSelection {
    match scope {
        HistoryScope::Main => ScopedSelection {
            selected: layout.top_level_indices().to_vec(),
            canonical: Some(HistoryScope::Main),
            ..ScopedSelection::default()
        },
        HistoryScope::Delegation { id } => {
            let target = id.trim();
            if target.is_empty() || resolve_delegation_run(layout, target).is_none() {
                return ScopedSelection {
                    canonical: Some(HistoryScope::Delegation {
                        id: if target.is_empty() {
                            id.clone()
                        } else {
                            target.to_string()
                        },
                    }),
                    ..ScopedSelection::default()
                };
            }
            // Production consumer of the derived run index: selection,
            // context rows and the canonical echo all come from the one
            // layout-derived DelegationRun.
            let run = resolve_delegation_run(layout, target).expect("resolved above");
            let mut selected: Vec<usize> = Vec::new();
            let mut first_child = std::collections::HashMap::new();
            for (call_id, children) in &run.children_by_call {
                if let Some(first) = children.first() {
                    first_child.insert(call_id.clone(), *first);
                }
                selected.extend(children.iter().copied());
            }
            selected.sort_unstable();
            let task_call_by_index: std::collections::HashMap<usize, String> = layout
                .task_calls()
                .iter()
                .filter(|task| run.call_ids.contains(&task.call_id))
                .map(|task| (task.message_index, task.call_id.clone()))
                .collect();
            let context_calls: Vec<String> = run
                .task_rows
                .iter()
                .filter_map(|index| task_call_by_index.get(index).cloned())
                .collect();
            ScopedSelection {
                selected,
                context: run.task_rows.clone(),
                context_calls,
                first_child,
                canonical: Some(HistoryScope::Delegation {
                    id: run.canonical_id.clone(),
                }),
            }
        }
    }
}

/// Connected component of Task calls around `target`, matching the renderer's
/// `subagent-chain.ts`: a resume may name a prior delegation id or the bare
/// call id, and a self-reference adds no node.
fn chain_call_ids(layout: &TranscriptLayout, target: &str) -> std::collections::HashSet<String> {
    use std::collections::{HashMap, HashSet};

    // Duplicate physical rows for one call id are retries of the same call;
    // the last physical row is the renderer's answer.
    let mut seen = HashSet::new();
    let mut tasks: Vec<&super::layout::TaskCallIndex> = layout
        .task_calls()
        .iter()
        .rev()
        .filter(|task| seen.insert(task.call_id.clone()))
        .collect();
    tasks.reverse();
    if tasks.is_empty() {
        return HashSet::new();
    }

    let mut call_by_delegation = HashMap::new();
    for task in &tasks {
        if let Some(delegation_id) = &task.delegation_id {
            call_by_delegation.insert(delegation_id.clone(), task.call_id.clone());
        }
    }

    let call_ids: HashSet<&str> = tasks.iter().map(|task| task.call_id.as_str()).collect();
    let mut neighbors: HashMap<String, Vec<String>> = HashMap::new();
    for task in &tasks {
        let Some(resume) = task
            .resume
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let resolved = call_by_delegation
            .get(resume)
            .cloned()
            .unwrap_or_else(|| resume.to_string());
        if resolved == task.call_id {
            continue;
        }
        neighbors
            .entry(resolved.clone())
            .or_default()
            .push(task.call_id.clone());
        neighbors
            .entry(task.call_id.clone())
            .or_default()
            .push(resolved);
    }

    let seeds: Vec<String> = tasks
        .iter()
        .filter(|task| task.delegation_id.as_deref() == Some(target) || task.call_id == target)
        .map(|task| task.call_id.clone())
        .collect();
    let mut visited: HashSet<String> = HashSet::new();
    let mut queue: Vec<String> = seeds;
    while let Some(call_id) = queue.pop() {
        if !visited.insert(call_id.clone()) {
            continue;
        }
        if let Some(next) = neighbors.get(&call_id) {
            queue.extend(next.iter().cloned());
        }
    }
    // Only Task call ids are chain members; an unresolved resume target is a
    // traversal node, not a call the renderer would list.
    visited.retain(|call_id| call_ids.contains(call_id.as_str()));
    visited
}

/// Paginate a selection. `before` is the legacy physical exclusive cursor;
/// `limit` counts selected records only. `around` is a physical target used
/// to centre the page.
pub(crate) fn page(
    selected: &[usize],
    before: Option<i64>,
    limit: Option<usize>,
    around: Option<usize>,
) -> ScopedPage {
    let total = selected.len();
    let limit = limit.unwrap_or(total).max(1);
    let before_position = match around {
        Some(target) => {
            let count_at_or_before = selected.partition_point(|index| *index <= target);
            (count_at_or_before + limit / 2).min(total)
        }
        None => match before {
            Some(cursor) => {
                let cursor = usize::try_from(cursor.max(0)).unwrap_or(usize::MAX);
                selected.partition_point(|index| *index < cursor).min(total)
            }
            None => total,
        },
    };
    let end = before_position.min(total);
    let start = end.saturating_sub(limit);
    let (start_physical, end_physical) = if start < end {
        (selected[start], selected[end - 1] + 1)
    } else {
        (
            selected.get(start).copied().unwrap_or(0),
            selected.get(start).copied().unwrap_or(0),
        )
    };
    ScopedPage {
        start: start_physical,
        end: end_physical,
        from: start,
        to: end,
        has_more_before: start > 0,
        has_more_after: end < total,
    }
}

/// Rank-space twin of `page` for canonical (announcement-order) reads:
/// `selected_ranks` are the selection's global canonical ranks in ascending
/// order, and `before` / `around_rank` are canonical ranks. `start` / `end`
/// come back in rank space; `from` / `to` index the rank array exactly as in
/// `page`, so cursor semantics are identical once mapped.
pub(crate) fn page_ranked(
    selected_ranks: &[usize],
    before: Option<i64>,
    limit: usize,
    around_rank: Option<usize>,
) -> ScopedPage {
    let total = selected_ranks.len();
    let limit = limit.max(1);
    let before_position = match around_rank {
        Some(rank) => {
            let count_at_or_before = selected_ranks.partition_point(|r| *r <= rank);
            (count_at_or_before + limit / 2).min(total)
        }
        None => match before {
            Some(cursor) => {
                let cursor = usize::try_from(cursor.max(0)).unwrap_or(usize::MAX);
                selected_ranks.partition_point(|r| *r < cursor).min(total)
            }
            None => total,
        },
    };
    let end = before_position.min(total);
    let start = end.saturating_sub(limit);
    let (start_rank, end_rank) = if start < end {
        (selected_ranks[start], selected_ranks[end - 1] + 1)
    } else {
        (
            selected_ranks.get(start).copied().unwrap_or(0),
            selected_ranks.get(start).copied().unwrap_or(0),
        )
    };
    ScopedPage {
        start: start_rank,
        end: end_rank,
        from: start,
        to: end,
        has_more_before: start > 0,
        has_more_after: end < total,
    }
}

/// The MAIN return set for one counting page: the page's counted (top-level)
/// physical rows plus every child row physically inside their span
/// `[min, max]` inclusive, ascending. Counting, cursors and page edges stay
/// defined by the top-level selection alone; this only widens what is
/// returned so a historical Task card can expand from the rows already in
/// the window. An empty counting page returns empty.
///
/// There is deliberately NO physical cap on the widened span: one Task card
/// whose children span hundreds of physical rows returns them all, however
/// far that exceeds the counted page width. Capping the return set would
/// reintroduce the cold-open missing-child failure this widening exists to
/// fix, so the accepted cost is payload amplification on pathological
/// sessions; per-row text is still bounded downstream by
/// `record_to_ui_for_display` under the caller's `contentLimit`. The counted
/// page size (<=1000) bounds cursor arithmetic, never the returned rows.
pub(crate) fn main_return_indices(
    layout: &TranscriptLayout,
    counting_page: &[usize],
) -> Vec<usize> {
    let (Some(&lo), Some(&hi)) = (counting_page.iter().min(), counting_page.iter().max()) else {
        return Vec::new();
    };
    let counted: std::collections::HashSet<usize> = counting_page.iter().copied().collect();
    (lo..=hi)
        .filter(|index| counted.contains(index) || layout.parent_call_id(*index).is_some())
        .collect()
}

/// Canonical (rank-space) twin of [`main_return_indices`]: counted rows are
/// always returned; a child row inside the physical span rides along only
/// when its canonical rank also falls in this page's rank window
/// `[rank_lo, rank_hi)`. Adjacent canonical pages partition rank space into
/// disjoint windows, so no span child can repeat across pages even when
/// rank order inverts physical order and neighbouring pages' physical
/// spans overlap. A child whose rank falls in a different page's window
/// than its physical span is returned by no canonical page (the same rows
/// the pre-widening canonical read never returned); counted rows are
/// unaffected. No physical cap applies, exactly as in `main_return_indices`.
pub(crate) fn main_return_indices_ranked(
    layout: &TranscriptLayout,
    counting_page: &[usize],
    ranks: &[usize],
    rank_lo: usize,
    rank_hi: usize,
) -> Vec<usize> {
    let (Some(&lo), Some(&hi)) = (counting_page.iter().min(), counting_page.iter().max()) else {
        return Vec::new();
    };
    let counted: std::collections::HashSet<usize> = counting_page.iter().copied().collect();
    (lo..=hi)
        .filter(|index| {
            counted.contains(index)
                || (layout.parent_call_id(*index).is_some()
                    && ranks
                        .get(*index)
                        .is_some_and(|rank| *rank >= rank_lo && *rank < rank_hi))
        })
        .collect()
}

/// Resolve a nested physical row to its owning top-level row. Returns `None`
/// when the Task row that owns the row is missing or the chain cycles.
pub(crate) fn owning_top_level(layout: &TranscriptLayout, mut index: usize) -> Option<usize> {
    let mut steps = 0usize;
    loop {
        match layout.parent_call_id(index) {
            None => return Some(index),
            Some(parent_call_id) => {
                let task = layout.last_task_for_call(parent_call_id)?;
                index = task.message_index;
            }
        }
        steps += 1;
        if steps > layout.message_count() {
            return None;
        }
    }
}

/// One logical child session: the connected Task-call component around a
/// root delegation, resolved entirely from layout facts (task calls, the
/// parent pool, per-row ownership). Resume aliases join runs into one
/// logical session; the canonical id is the first component Task row's
/// delegation id (or its call id when it carries none), matching the
/// scoped-read canonical echo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DelegationRun {
    /// Stable logical child-session identity.
    pub(crate) canonical_id: String,
    /// Every delegation id in the component, physical order, deduplicated.
    pub(crate) delegation_ids: Vec<String>,
    /// Every Task call id in the component, physical order, deduplicated.
    pub(crate) call_ids: Vec<String>,
    /// Physical indexes of the component's Task rows, ascending.
    pub(crate) task_rows: Vec<usize>,
    /// Child physical indexes per owning Task call id, ascending.
    pub(crate) children_by_call: std::collections::HashMap<String, Vec<usize>>,
}

/// Resolve the logical child session containing `target` (a delegation id
/// or any Task call id of the run). `None` when no Task row names it.
pub(crate) fn resolve_delegation_run(
    layout: &TranscriptLayout,
    target: &str,
) -> Option<DelegationRun> {
    let target = target.trim();
    if target.is_empty() {
        return None;
    }
    let chain = chain_call_ids(layout, target);
    if chain.is_empty() {
        return None;
    }
    let mut run = DelegationRun {
        canonical_id: String::new(),
        delegation_ids: Vec::new(),
        call_ids: Vec::new(),
        task_rows: Vec::new(),
        children_by_call: std::collections::HashMap::new(),
    };
    for task in layout.task_calls() {
        if !chain.contains(&task.call_id) {
            continue;
        }
        if run.canonical_id.is_empty() {
            run.canonical_id = task
                .delegation_id
                .clone()
                .unwrap_or_else(|| task.call_id.clone());
        }
        if !run.call_ids.contains(&task.call_id) {
            run.call_ids.push(task.call_id.clone());
        }
        if let Some(delegation_id) = &task.delegation_id {
            if !run.delegation_ids.contains(delegation_id) {
                run.delegation_ids.push(delegation_id.clone());
            }
        }
        run.task_rows.push(task.message_index);
    }
    for index in 0..layout.message_count() {
        if let Some(parent) = layout.parent_call_id(index) {
            if chain.contains(parent) {
                run.children_by_call
                    .entry(parent.to_string())
                    .or_default()
                    .push(index);
            }
        }
    }
    Some(run)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcripts::layout::TaskCallIndex;

    /// One physical row: its owning `parentToolCallId`, then its own Task call.
    type Row<'a> = (Option<&'a str>, Option<(&'a str, Option<&'a str>)>);

    /// Build a physical-only layout from `(parentCallId, Task(callId, resume))`.
    fn layout(rows: &[Row<'_>]) -> TranscriptLayout {
        let mut layout = TranscriptLayout {
            message_offsets: (0..rows.len() as u64).collect(),
            ..TranscriptLayout::default()
        };
        for (index, (parent, task)) in rows.iter().enumerate() {
            let parent_index = parent.map(|parent| {
                if let Some(index) = layout
                    .parent_call_ids
                    .iter()
                    .position(|existing| existing == parent)
                {
                    return index as u32;
                }
                let index = layout.parent_call_ids.len() as u32;
                layout.parent_call_ids.push(parent.to_string());
                index
            });
            layout.message_parent.push(parent_index);
            if let Some((call_id, resume)) = task {
                layout.task_calls.push(TaskCallIndex {
                    message_index: index,
                    call_id: (*call_id).to_string(),
                    delegation_id: Some(format!("{call_id}-delegation")),
                    resume: resume.map(str::to_string),
                    nested_parent: false,
                });
            }
        }
        layout.rebuild_top_level();
        layout
    }

    #[test]
    fn main_return_indices_widen_the_counting_page_by_its_physical_span() {
        // Physical: 0 top, 1 child, 2 top (Task), 3 child.
        let layout = layout(&[
            (None, None),
            (Some("task-1"), None),
            (None, Some(("task-1", None))),
            (Some("task-1"), None),
        ]);
        // Counting set is unchanged: only top-level rows are selected.
        assert_eq!(select(&layout, &HistoryScope::Main).selected, vec![0, 2]);
        // A page over both counted rows returns the whole span, children included.
        assert_eq!(main_return_indices(&layout, &[0, 2]), vec![0, 1, 2]);
        // A single-row page returns just that row: span children outside the
        // span stay out, so pages never repeat a child.
        assert_eq!(main_return_indices(&layout, &[0]), vec![0]);
        assert_eq!(main_return_indices(&layout, &[2]), vec![2]);
        assert!(main_return_indices(&layout, &[]).is_empty());
    }

    #[test]
    fn main_selects_only_top_level_rows() {
        let layout = layout(&[
            (None, None),
            (Some("task-1"), None),
            (None, Some(("task-1", None))),
            (Some("task-1"), None),
        ]);
        let selected = select(&layout, &HistoryScope::Main);
        assert_eq!(selected.selected, vec![0, 2]);
        assert!(selected.context.is_empty());
        assert_eq!(selected.canonical, Some(HistoryScope::Main));
    }

    #[test]
    fn delegation_selects_direct_children_of_the_resume_chain() {
        // root Task, child, resume Task (delegation id form), child of resume.
        let layout = layout(&[
            (None, Some(("task-1", None))),
            (Some("task-1"), None),
            (None, Some(("task-2", Some("task-1-delegation")))), // resolves by delegation id
            (Some("task-2"), None),
            (Some("task-1"), None),
            (None, Some(("task-3", Some("task-2")))), // resolves by bare call id
            (Some("task-3"), None),
        ]);
        let selected = select(
            &layout,
            &HistoryScope::Delegation {
                id: "task-1-delegation".into(),
            },
        );
        assert_eq!(selected.selected, vec![1, 3, 4, 6]);
        assert_eq!(selected.context, vec![0, 2, 5]);
        assert_eq!(
            selected.canonical,
            Some(HistoryScope::Delegation {
                id: "task-1-delegation".into()
            })
        );
        // Entering by the bare call id closes the same chain.
        let by_call = select(
            &layout,
            &HistoryScope::Delegation {
                id: "task-2".into(),
            },
        );
        assert_eq!(by_call.selected, selected.selected);
        assert_eq!(
            by_call.canonical,
            Some(HistoryScope::Delegation {
                id: "task-1-delegation".into()
            })
        );
    }

    #[test]
    fn unknown_delegation_selects_nothing_so_the_read_reports_no_session() {
        let layout = layout(&[(None, None), (Some("task-1"), None)]);
        let selected = select(
            &layout,
            &HistoryScope::Delegation {
                id: "missing".into(),
            },
        );
        // Selection alone stays physical and empty; `scoped_read_parts`
        // turns an empty delegation context into `session: null`, because an
        // id no Task call answers to names no chain at all.
        assert!(selected.selected.is_empty());
        assert!(selected.context.is_empty());
    }

    #[test]
    fn paging_counts_selected_records_not_skipped_children() {
        let selected = vec![900];
        let page = page(&selected, None, Some(50), None);
        assert_eq!(page.from, 0);
        assert_eq!(page.to, 1);
        assert_eq!(page.start, 900);
        assert_eq!(page.end, 901);
        assert!(!page.has_more_before);
    }

    #[test]
    fn before_is_a_physical_exclusive_cursor_over_the_selection() {
        let selected = vec![10, 50, 90, 130];
        let page = page(&selected, Some(100), Some(2), None);
        assert_eq!(page.from, 1);
        assert_eq!(page.to, 3);
        assert_eq!(page.start, 50);
        assert_eq!(page.end, 91);
        assert!(page.has_more_before);
        assert!(page.has_more_after);
    }

    #[test]
    fn around_centers_on_the_selected_position() {
        let selected = vec![0, 2, 4];
        let centered = page(&selected, None, Some(3), Some(2));
        assert_eq!(centered.start, 0);
        assert_eq!(centered.end, 5);
        assert_eq!(centered.from, 0);
        assert_eq!(centered.to, 3);
        let tail = page(&selected, None, Some(2), Some(5));
        assert_eq!(tail.from, 1);
        assert!(tail.has_more_before);
    }

    #[test]
    fn owning_top_level_walks_resume_owned_rows() {
        let layout = layout(&[
            (None, Some(("task-1", None))),
            (Some("task-1"), Some(("task-2", None))),
            (Some("task-2"), None),
            (None, None),
        ]);
        assert_eq!(owning_top_level(&layout, 2), Some(0));
        assert_eq!(owning_top_level(&layout, 3), Some(3));
        assert_eq!(owning_top_level(&layout, 1), Some(0));
    }
}
