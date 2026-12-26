//! Ignored synthetic measurement of Task snapshot sidecar append volume.
//! Run: `cargo test -p host-core --bin pi-desktop-host-core --locked -- --ignored --nocapture snapshot_bytes_perf_fixture_reports_work`
//!
//! Method: each step drives production `append_message` (Task updates route
//! to `transcripts::snapshots::accept`), then reads sidecar length/line
//! count from disk. A logical append is the file-length delta (disk line
//! incl. newline). At a fold the delta is negative: the appended line is
//! the last line of the rewritten file; `fold_rewrite_bytes` is that whole
//! file (survivors + appended line — the extra logical write), with
//! reclaimed obsolete bytes printed separately for that step.
//!
//! Attribution uses exact on-disk ranges (no re-serializing parsed values,
//! no custom parser): searches start after the block opener `"blocks":[{`
//! and each marker after the previous one (`"args":`…`,"callId":"<call>"`,
//! `"result":`…`,"status":"success"`, `"text":`…`,"type":"tool_call"`), so
//! envelope `callId` and nested `text` keys inside `result.details` are
//! never matched; serde_json here has no `preserve_order` (sorted keys).
//! Per line, disjoint ordering, block shape (`{…}`/`"…"`), and escape
//! canaries (`\"quoted\"` in args; `\"type\":\"text\"` in duplicate text)
//! are asserted. Disk ranges include JSON escaping exactly. `rest` =
//! line remainder (envelope, keys, punctuation, ids, meta); buckets sum
//! to the line. Marker/canary misses panic if layout changes.
//!
//! Shapes mirror producers, synthetic content only: rows follow
//! `taskMessageSnapshot`/`settledDelegationMessage` (`delegation-message.ts`:
//! `toolArgs {agent,task}`, `toolResult {content:[{type:"text",text:
//! "Delegation <id>: <status>."}], details}`, row `content` = JSON string of
//! that result — the duplicate escaped `text` bucket); summaries follow
//! `delegationSummary` (`subagent-progress.ts`); the checkpoint follows
//! `DelegationHandoffCheckpoint` (shared `subagent-handoff.ts`; no
//! `systemPrompt` field).
//!
//! "64 KiB prompt" = 64 KiB of raw `args.task` bytes pre-serialization. The
//! disk `args` bucket is larger: escaping adds a byte per `"`, `\`, newline
//! in the synthetic text, plus `{"agent":…,"task":…}` keys/punctuation; the
//! scenario line prints both. Checkpoint summary/`originalTask` similarly
//! appear in `result` and again escaped in `text`.
//!
//! Caveats: logical appends are file-length deltas, not physical I/O
//! (excluding fsync, page cache, transcript/SQLite writes). Elapsed per
//! step is the whole `append_message` update (a fold step includes the
//! rewrite); sums are for human before/after reading, no wall-clock
//! assertion. Assumes the current 8 MiB superseded-bytes fold floor in
//! `snapshots.rs`. This is the Task snapshot fold, not context compaction.
//! What-if accounting below (test-only, measurement-only — no codec, no
//! format change): on the actual persisted sidecar lines this fixture
//! captures, count hypothetical savings from (a) reusing prior `args`
//! raw bytes from the same `(callId, delegationId)` identity, only when
//! byte-identical to the last full emission (changed,
//! semantic-only-equal, missing, or null args fall back and reset/clear
//! the source; reconstruction asserts prior raw parses to this value),
//! and (b) deriving `text` only when it reproduces
//! `serde_json::to_string(result)` verbatim (noncanonical text falls
//! back). Each eligible value is charged an illustrative 14 B overhead
//! and counts only when its range exceeds that charge. Unparseable,
//! invalid-identity, or shape-unrecognized lines are preserved
//! fallbacks with no saving and no state change.
//! Restart = fresh state rescanned from the first line (first line per
//! identity is full). Fold/compaction: append-time bytes pre-fold only;
//! a real reuse scheme would need the full-args source retained or
//! materialized at fold time. Context compaction is untouched
//! (`result` is never transformed). The synthetic fixture text is
//! Rust-canonical by construction (`task_row` sets content via
//! `serde_json::to_string`), so its text savings do NOT transfer
//! directly: production text is JS `JSON.stringify(result)`
//! (`delegation-message.ts`), whose key order differs from Rust's
//! sorted serialization, and the snapshot `keep_stored` graft can make
//! persisted `result` differ from the result `text` was stringified
//! from. The production-shaped discriminator in the what-if module
//! measures those cases separately: JS-order and graft-mismatched text
//! fall back (zero text saving), while args reuse still applies.

use super::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Instant;

const TS: &str = "2026-10-11T00:00:00.000Z";
const START_MS: i64 = 1_761_000_000_000;
const DELEG: &str = "delegation-synthetic";

fn synthetic(tag: &str, len: usize) -> String {
    let pat = format!("{tag} line: inspect \"quoted\" path C:\\synthetic\\row.rs\n");
    let mut text = pat.repeat(len / pat.len() + 1);
    text.truncate(len);
    text
}

fn summary(status: &str, turns: i64, last: Option<&str>, cp: Option<Value>, done: bool) -> Value {
    let mut s = json!({
        "delegationId": DELEG, "agent": "explorer", "modelId": "synthetic-model",
        "thinkingLevel": "high", "status": status, "startedAt": START_MS,
        "turns": turns, "toolCalls": turns * 3,
        "usage": { "inputTokens": 40_000 + turns * 1_000, "outputTokens": 3_000 + turns * 200,
                   "cacheReadTokens": 12_000, "cacheWriteTokens": 500,
                   "totalTokens": 55_000 + turns * 1_200 },
        "contextTokens": 60_000 + turns * 1_500,
    });
    let d = s.as_object_mut().unwrap();
    if let Some(t) = last {
        d.insert("lastToolName".into(), json!(t));
    }
    if done {
        d.insert("completedAt".into(), json!(START_MS + 3_600_000));
        d.insert("contextCompactions".into(), json!(1));
    }
    if let Some(c) = cp {
        d.insert("handoffCheckpoint".into(), c);
    }
    s
}

fn checkpoint(call: &str, through: &str, sum: &str, original: &str, dir: &str) -> Value {
    json!({
        "version": 1, "delegateSessionId": "chain-synthetic",
        "delegationId": DELEG, "sourceToolCallId": call, "agentName": "explorer",
        "generation": 1, "throughRowId": through, "summary": sum,
        "originalTask": original,
        "directives": [{ "rowId": "direction-1", "text": dir }],
        "installedAt": TS, "contextTokens": 180_000,
    })
}

fn task_row(id: &str, call: &str, args: &Value, sum: &Value) -> UiMessage {
    let result = json!({
        "content": [{ "type": "text",
                      "text": format!("Delegation {DELEG}: {}.", sum["status"].as_str().unwrap()) }],
        "details": sum,
    });
    serde_json::from_value(json!({
        "id": id, "role": "tool",
        "content": serde_json::to_string(&result).unwrap(),
        "createdAt": TS, "toolCallId": call, "toolName": "Task",
        "toolArgs": args, "toolStatus": "success", "toolResult": result,
        "toolCompletedAt": TS, "toolDurationMs": 0, "status": "complete", "isError": false,
    }))
    .unwrap()
}

fn sidecar(path: &std::path::Path) -> (usize, usize, Vec<u8>) {
    let Ok(bytes) = std::fs::read(path) else {
        return (0, 0, Vec::new());
    };
    let body = if bytes.last() == Some(&b'\n') {
        &bytes[..bytes.len() - 1]
    } else {
        &bytes[..]
    };
    let start = body
        .iter()
        .rposition(|b| *b == b'\n')
        .map(|i| i + 1)
        .unwrap_or(0);
    (
        bytes.len(),
        bytes.iter().filter(|b| **b == b'\n').count(),
        bytes[start..].to_vec(),
    )
}

fn buckets(line: &[u8], call: &str) -> (usize, usize, usize) {
    let find = |needle: &[u8], from: usize| {
        line[from..]
            .windows(needle.len())
            .position(|w| w == needle)
            .map(|p| p + from)
            .expect("sidecar marker missing; layout changed")
    };
    let blk = find(b"\"blocks\":[{", 0);
    let a0 = find(b"\"args\":", blk) + 7;
    let a1 = find(format!(",\"callId\":\"{call}\"").as_bytes(), a0);
    let r0 = find(b"\"result\":", a1) + 9;
    let r1 = find(b",\"status\":\"success\"", r0);
    let t0 = find(b"\"text\":", r1) + 7;
    let t1 = find(b",\"type\":\"tool_call\"", t0);
    assert!(
        blk < a0 && a0 < a1 && a1 < r0 && r0 < r1 && r1 < t0 && t0 < t1 && t1 <= line.len(),
        "bucket markers must be disjoint and ordered"
    );
    assert!(
        line[a0] == b'{'
            && line[a1 - 1] == b'}'
            && line[r0] == b'{'
            && line[r1 - 1] == b'}'
            && line[t0] == b'"'
            && line[t1 - 1] == b'"',
        "bucket shape canaries"
    );
    let has = |s: &[u8], n: &[u8]| s.windows(n.len()).any(|w| w == n);
    assert!(has(&line[a0..a1], b"\\\"quoted\\\""), "args escape canary");
    assert!(
        has(&line[t0..t1], b"\\\"type\\\":\\\"text\\\""),
        "duplicate-text escape canary"
    );
    (a1 - a0, r1 - r0, t1 - t0)
}

struct Obs {
    appended: usize,
    ms: f64,
    fold: Option<(usize, usize, usize)>, // (reclaimed, fold_rewrite_bytes incl. appended line, dropped_lines)
    b: (usize, usize, usize),
}

fn append_once(db: &Database, sid: &str, p: &std::path::Path, call: &str, m: &UiMessage) -> Obs {
    let (before, before_lines, _) = sidecar(p);
    let t = Instant::now();
    append_message(db, sid, m, None).unwrap();
    let ms = t.elapsed().as_secs_f64() * 1_000.0;
    let (after, after_lines, last) = sidecar(p);
    let (appended, fold) = if after > before {
        assert_eq!(after_lines, before_lines + 1);
        assert_eq!(after - before, last.len());
        (after - before, None)
    } else if after < before {
        assert!(
            after_lines < before_lines + 1,
            "fold must drop superseded lines"
        );
        (
            last.len(),
            Some((
                before + last.len() - after,
                after,
                before_lines + 1 - after_lines,
            )),
        )
    } else {
        (0, None)
    };
    let b = if appended > 0 {
        buckets(&last, call)
    } else {
        (0, 0, 0)
    };
    Obs {
        appended,
        ms,
        fold,
        b,
    }
}

fn run(
    label: &str,
    prompt_len: usize,
    steps: usize,
    cp_from: Option<usize>,
    fold_ok: bool,
) -> usize {
    let db = super::tests::test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let path = transcripts::transcript_path(db.data_dir(), &session.id)
        .unwrap()
        .with_extension("snapshots.jsonl");
    let (call, id) = (format!("call-{label}"), format!("task-{label}-msg"));
    let prompt = synthetic("synthetic task", prompt_len);
    let args = json!({ "agent": "explorer", "task": prompt });
    let sum_text = synthetic("installed handoff summary", 96 * 1024);
    let directive = synthetic("direction", 2 * 1024);
    let cp = |step: usize| {
        cp_from.filter(|f| step >= *f).map(|_| {
            checkpoint(
                &call,
                &format!("child-row-{step}"),
                &sum_text,
                args["task"].as_str().unwrap(),
                &directive,
            )
        })
    };
    let tools = ["Read", "Grep", "Bash", "Edit"];
    let (mut cum, mut elapsed, mut accepted, mut dropped) = (0usize, 0f64, 0usize, 0usize);
    let (mut b_args, mut b_result, mut b_text, mut first_args) = (0usize, 0usize, 0usize, 0usize);
    let (mut folds, mut reclaimed, mut fold_rewrite) = (0usize, 0usize, 0usize);
    let (mut launch_step, mut first_step, mut terminal_step) = (0usize, 0usize, 0usize);
    let mut record = |o: &Obs, step_label: &str| {
        cum += o.appended;
        elapsed += o.ms;
        match step_label {
            "launch" => launch_step = o.appended,
            "progress-1" => first_step = o.appended,
            "terminal" => terminal_step = o.appended,
            _ => {}
        }
        if o.appended > 0 {
            accepted += 1;
            if first_args == 0 {
                first_args = o.b.0;
            }
            b_args += o.b.0;
            b_result += o.b.1;
            b_text += o.b.2;
        }
        if let Some((rec, rw, drop)) = o.fold {
            folds += 1;
            reclaimed += rec;
            fold_rewrite += rw;
            dropped += drop;
            println!("{label} {step_label}: FOLD appended={} fold_rewrite_bytes={rw} reclaimed={rec} update_elapsed_ms={:.2}", o.appended, o.ms);
        }
    };
    // Launch is a transcript row, not a snapshot: sidecar stays empty.
    let launch = task_row(&id, &call, &args, &summary("running", 0, None, None, false));
    let o = append_once(&db, &session.id, &path, &call, &launch);
    assert_eq!(
        (o.appended, sidecar(&path).0),
        (0, 0),
        "launch appends no snapshot"
    );
    record(&o, "launch");

    let mut last_progress = None;
    for step in 1..=steps {
        let msg = task_row(
            &id,
            &call,
            &args,
            &summary(
                "running",
                step as i64,
                Some(tools[step % 4]),
                cp(step),
                false,
            ),
        );
        let o = append_once(&db, &session.id, &path, &call, &msg);
        assert!(o.appended > 0, "progress-{step} must append");
        record(&o, &format!("progress-{step}"));
        last_progress = Some(msg.clone());
        if step == 3 {
            // identical replay: equivalence dedup, zero bytes
            let o = append_once(&db, &session.id, &path, &call, &msg);
            assert_eq!(o.appended, 0, "identical progress replay must be zero");
            record(&o, "replay-3");
        }
    }

    let terminal = task_row(
        &id,
        &call,
        &args,
        &summary(
            "completed",
            steps as i64 + 1,
            Some("Read"),
            cp(steps + 1),
            true,
        ),
    );
    let o = append_once(&db, &session.id, &path, &call, &terminal);
    assert!(o.appended > 0, "terminal must append");
    record(&o, "terminal");

    for (label2, msg) in [
        ("settled-replay", &terminal),
        ("late-progress", last_progress.as_ref().unwrap()),
    ] {
        let o = append_once(&db, &session.id, &path, &call, msg);
        assert_eq!(o.appended, 0, "{label2} after settlement must be zero");
        record(&o, label2);
    }

    let rest = cum - (b_args + b_result + b_text);
    let pct = |n: usize| 100.0 * n as f64 / cum.max(1) as f64;
    println!("{label}: prompt_raw={prompt_len} B first_args_bucket={first_args} B accepted={accepted} \
              cumulative={cum} B args={} B ({:.1}%) result={} B ({:.1}%) duplicate_text={} B ({:.1}%) \
              rest={rest} B ({:.1}%) launch_snapshot={launch_step} B first_progress={first_step} B terminal={terminal_step} B fold_rewrite_bytes={fold_rewrite} update_elapsed_sum_ms={elapsed:.2} dedup_zero=true",
        b_args, pct(b_args), b_result, pct(b_result), b_text, pct(b_text), pct(rest));
    let (final_len, final_lines, _) = sidecar(&path);
    assert_eq!(final_lines, accepted - dropped, "{label}: survivor lines");
    if fold_ok {
        assert!(folds > 0, "{label}: expected snapshot fold (8 MiB floor)");
        assert_eq!(
            final_len + reclaimed,
            cum,
            "{label}: final + reclaimed = cumulative"
        );
    } else {
        assert_eq!((folds, final_len), (0, cum), "{label}: no fold below floor");
    }
    let detail = get_session(&db, &session.id).unwrap().unwrap();
    let task = detail
        .messages
        .iter()
        .find(|m| m.id == id)
        .expect("Task row");
    let d = &task.tool_result.as_ref().unwrap()["details"];
    assert_eq!(d["status"], "completed");
    assert_eq!(d["turns"], steps as i64 + 1);
    fold_rewrite
}

#[test]
#[ignore = "snapshot byte measurement fixture: run explicitly with --ignored --nocapture"]
fn snapshot_bytes_perf_fixture_reports_work() {
    println!("\n== Task snapshot sidecar bytes (logical appends, disk ranges) ==");
    let small_rewrite = run("small", 160, 20, None, false);
    let big_rewrite = run("substantial", 64 * 1024, 20, None, false);
    let fold_rewrite = run("fold", 384 * 1024, 10, Some(2), true);
    assert_eq!(small_rewrite, 0);
    assert_eq!(big_rewrite, 0);
    assert!(
        fold_rewrite > 0,
        "fold_rewrite_bytes (incl. appended line) must be reported"
    );
}

#[cfg(test)]
#[path = "snapshot_bytes_whatif_tests.rs"]
mod whatif;
use whatif::{measure_whatif, CHARGED_OVERHEAD};

fn capture_lifecycle(
    label: &str,
    prompt_len: usize,
    steps: usize,
    cp_from: Option<usize>,
) -> Vec<Vec<u8>> {
    let db = super::tests::test_db();
    let session = create_session(&db, None, None, None, None, None).unwrap();
    let path = transcripts::transcript_path(db.data_dir(), &session.id)
        .unwrap()
        .with_extension("snapshots.jsonl");
    let call = format!("call-{label}");
    let args = json!({ "agent": "explorer", "task": synthetic("synthetic task", prompt_len) });
    let cp = |step: usize| {
        cp_from.filter(|f| step >= *f).map(|_| {
            checkpoint(
                &call,
                &format!("child-row-{step}"),
                &synthetic("installed handoff summary", 96 * 1024),
                args["task"].as_str().unwrap(),
                &synthetic("direction", 2 * 1024),
            )
        })
    };
    let mut lines = Vec::new();
    let launch = task_row(
        &format!("task-{label}-msg"),
        &call,
        &args,
        &summary("running", 0, None, None, false),
    );
    let o = append_once(&db, &session.id, &path, &call, &launch);
    assert_eq!(o.appended, 0, "launch appends no snapshot");
    for step in 1..=steps {
        let msg = task_row(
            &format!("task-{label}-msg"),
            &call,
            &args,
            &summary("running", step as i64, Some("Read"), cp(step), false),
        );
        let o = append_once(&db, &session.id, &path, &call, &msg);
        assert!(o.appended > 0, "progress-{step} must append");
        lines.push(sidecar(&path).2);
    }
    let terminal = task_row(
        &format!("task-{label}-msg"),
        &call,
        &args,
        &summary(
            "completed",
            steps as i64 + 1,
            Some("Read"),
            cp(steps + 1),
            true,
        ),
    );
    let o = append_once(&db, &session.id, &path, &call, &terminal);
    assert!(o.appended > 0, "terminal must append");
    lines.push(sidecar(&path).2);
    lines
}

#[test]
#[ignore = "snapshot what-if measurement: run explicitly with --ignored --nocapture"]
fn snapshot_bytes_whatif_reports_work() {
    println!("\n== Task snapshot sidecar what-if accounting (append-time bytes pre-fold, {CHARGED_OVERHEAD} B charged per eligible value; synthetic text is Rust-canonical — production JS-order/graft cases are measured separately by snapshot_whatif_production_shape_discriminator) ==");
    for (label, prompt_len, steps, cp_from) in [
        ("small", 160usize, 20usize, None),
        ("substantial", 64 * 1024, 20, None),
        ("handoff-fold", 384 * 1024, 10, Some(2)),
    ] {
        let lines = capture_lifecycle(label, prompt_len, steps, cp_from);
        let t = measure_whatif(&lines);
        let combined_saved = t.args_saved + t.text_saved;
        let pct = |n: usize| 100.0 * n as f64 / t.orig.max(1) as f64;
        println!(
            "{label}: lines={} orig={} B args_saved={} B ({:.1}%, {} eligible) text_saved={} B ({:.1}%, {} eligible) \
             combined_hypothetical={} B combined_saved={} B ({:.1}%) preserved_fallback_lines={}",
            lines.len(),
            t.orig,
            t.args_saved,
            pct(t.args_saved),
            t.args_eligible,
            t.text_saved,
            pct(t.text_saved),
            t.text_eligible,
            t.orig - combined_saved,
            combined_saved,
            pct(combined_saved),
            t.preserved
        );
        assert!(t.args_saved > 0, "{label}: args reuse must save");
        assert!(t.args_saved <= t.orig && combined_saved <= t.orig);
        if label == "substantial" {
            assert!(t.text_saved > 0, "canonical fixture text must be derivable");
        }
        if label == "handoff-fold" {
            println!(
                "{label}: append-time lines pre-fold only (fold rewrite_bytes excluded, as in the fixture above); \
                 a real reuse scheme must retain/materialize the full-args source at fold time"
            );
        }
    }
}
