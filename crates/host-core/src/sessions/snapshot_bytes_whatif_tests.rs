//! Test-only measurement-only what-if for snapshot sidecar bytes. Not a
//! codec/protocol: counts hypothetical savings on actual persisted lines of
//! (a) reusing prior `args` raw bytes from the same `(callId, delegationId)`
//! identity and (b) deriving `text` verbatim from `result`, charging 14 B per
//! eligible value. Eligibility asserts reconstruction (prior raw parses to
//! current args; derived text == stored text). Fallback: invalid/empty
//! identity, unparseable, absent/null args, changed/byte-different args,
//! noncanonical text.

use super::*;

/// Illustrative per-value charge included in every hypothetical saving.
pub(super) const CHARGED_OVERHEAD: usize = 14;

const _: () = assert!(CHARGED_OVERHEAD > 0);

#[derive(Default)]
pub(super) struct LineWhatIf {
    pub(super) args_eligible: bool,
    pub(super) text_eligible: bool,
    pub(super) args_saved: usize,
    pub(super) text_saved: usize,
    /// Unparseable, invalid identity, or unrecognized shape: preserved.
    pub(super) preserved: bool,
}

#[derive(Default)]
pub(super) struct WhatIfTotals {
    pub(super) orig: usize,
    pub(super) args_saved: usize,
    pub(super) text_saved: usize,
    pub(super) args_eligible: usize,
    pub(super) text_eligible: usize,
    pub(super) preserved: usize,
}

fn find(line: &[u8], needle: &[u8], lo: usize, hi: usize, reverse: bool) -> Option<usize> {
    if needle.is_empty() || hi > line.len() || lo > hi || needle.len() > hi - lo {
        return None;
    }
    let mut w = line[lo..hi].windows(needle.len());
    let p = if reverse {
        w.rposition(|x| x == needle)
    } else {
        w.position(|x| x == needle)
    };
    p.map(|p| p + lo)
}

struct Ranges {
    args: Option<(usize, usize)>,
    text: (usize, usize),
}

fn line_ranges(line: &[u8], call_id: &str) -> Option<Ranges> {
    let end = line.len();
    let blk = find(line, b"\"blocks\":[{", 0, end, false)?;
    let call_m = find(
        line,
        format!("\"callId\":\"{call_id}\"").as_bytes(),
        blk,
        end,
        false,
    )?;
    let args = find(line, b"\"args\":", blk, end, false)
        .filter(|a| *a < call_m)
        .map(|a| {
            (
                a + 7,
                if line[call_m - 1] == b',' {
                    call_m - 1
                } else {
                    call_m
                },
            )
        });
    let result_m = find(line, b"\"result\":", call_m, end, false)?;
    let type_m = find(line, b",\"type\":\"tool_call\"", result_m, end, false)?;
    let text_m = find(line, b"\"text\":", result_m, type_m, true)?;
    Some(Ranges {
        args,
        text: (text_m + 7, type_m),
    })
}

fn scope(v: &Value) -> Option<(String, String)> {
    let s = |k: &str| {
        v.get(k)?
            .as_str()
            .filter(|x| !x.is_empty())
            .map(str::to_string)
    };
    Some((s("callId")?, s("delegationId")?))
}

fn block(v: &Value) -> Option<&Value> {
    v.get("message")?
        .get("blocks")?
        .as_array()?
        .iter()
        .find(|b| b["type"] == "tool_call")
}
type ArgsState = HashMap<(String, String), Vec<u8>>;

fn analyze_line(line: &[u8], state: &mut ArgsState) -> LineWhatIf {
    let mut out = LineWhatIf::default();
    let Ok(v) = serde_json::from_slice::<Value>(line) else {
        out.preserved = true;
        return out;
    };
    let (Some(scope), Some(blk)) = (scope(&v), block(&v)) else {
        out.preserved = true;
        return out;
    };
    let Some(ranges) = line_ranges(line, &scope.0) else {
        out.preserved = true;
        return out;
    };
    match blk.get("args") {
        Some(av) if !av.is_null() => {
            if let Some((s, e)) = ranges.args {
                let raw = &line[s..e];
                if e - s > CHARGED_OVERHEAD && state.get(&scope).is_some_and(|p| p == raw) {
                    // Reconstruction: prior raw bytes parse to this value.
                    assert_eq!(
                        serde_json::from_slice::<Value>(state.get(&scope).unwrap()).unwrap(),
                        *av
                    );
                    out.args_eligible = true;
                    out.args_saved = e - s - CHARGED_OVERHEAD;
                } else {
                    // First, changed, byte-different, or not worth it:
                    // this full raw range becomes the new reuse source.
                    state.insert(scope.clone(), raw.to_vec());
                }
            }
        }
        // Absent and null are distinct and neither is a reuse source.
        _ => {
            state.remove(&scope);
        }
    }
    if let (Some(Value::String(t)), Some(r)) = (blk.get("text"), blk.get("result")) {
        let derived = serde_json::to_string(r).unwrap();
        let len = ranges.text.1 - ranges.text.0;
        if derived == *t && len > CHARGED_OVERHEAD {
            assert_eq!(derived, *t, "derived text must reproduce stored verbatim");
            out.text_eligible = true;
            out.text_saved = len - CHARGED_OVERHEAD;
        }
    }
    out
}

pub(super) fn measure_whatif(lines: &[Vec<u8>]) -> WhatIfTotals {
    let (mut state, mut totals) = (ArgsState::new(), WhatIfTotals::default());
    for line in lines {
        totals.orig += line.len();
        let r = analyze_line(line, &mut state);
        totals.args_saved += r.args_saved;
        totals.text_saved += r.text_saved;
        totals.args_eligible += r.args_eligible as usize;
        totals.text_eligible += r.text_eligible as usize;
        totals.preserved += r.preserved as usize;
    }
    totals
}

fn result(turns: i64) -> Value {
    json!({
        "content": [{ "type": "text", "text": "Delegation d: running." }],
        "details": { "delegationId": "d", "status": "running", "turns": turns },
    })
}

fn crafted(call: &str, args: Option<Value>, text: &str, result: &Value) -> Vec<u8> {
    let deleg = "d";
    let mut blk = serde_json::Map::new();
    if let Some(a) = args {
        blk.insert("args".into(), a);
    }
    blk.insert("callId".into(), json!(call));
    blk.insert("result".into(), result.clone());
    blk.insert("status".into(), json!("success"));
    blk.insert("text".into(), json!(text));
    blk.insert("type".into(), json!("tool_call"));
    let env = json!({
        "callId": call, "delegationId": deleg, "schema": 1, "sessionId": "s1",
        "type": "snapshot",
        "message": { "blocks": [Value::Object(blk)], "createdAt": TS, "id": "m1", "role": "tool" },
    });
    let mut s = serde_json::to_string(&env).unwrap();
    s.push('\n');
    s.into_bytes()
}

fn crafted_reversed_args(call: &str, task: &str, text: &str, result: &Value) -> Vec<u8> {
    let args_raw = format!(
        "{{\"task\":{},\"agent\":\"explorer\"}}",
        serde_json::to_string(task).unwrap()
    );
    let blk = format!(
        "{{\"args\":{args_raw},\"callId\":{},\"result\":{},\"status\":\"success\",\"text\":{},\"type\":\"tool_call\"}}",
        serde_json::to_string(call).unwrap(),
        serde_json::to_string(result).unwrap(),
        serde_json::to_string(text).unwrap()
    );
    format!(
        "{{\"callId\":{},\"delegationId\":\"d\",\"message\":{{\"blocks\":[{blk}],\"createdAt\":{},\"id\":\"m1\",\"role\":\"tool\"}},\"schema\":1,\"sessionId\":\"s1\",\"type\":\"snapshot\"}}\n",
        serde_json::to_string(call).unwrap(),
        serde_json::to_string(TS).unwrap()
    )
    .into_bytes()
}

#[test]
fn snapshot_whatif_eligibility_and_fallbacks() {
    let canon = |r: &Value| serde_json::to_string(r).unwrap();
    let task_a = "synthetic task alpha ".repeat(4);
    let args_a = json!({ "agent": "explorer", "task": task_a });
    let args_b = json!({ "agent": "explorer", "task": "synthetic task beta changed ".repeat(4) });
    let (r1, r2) = (result(1), result(2));
    let noncanon = format!(
        "{{\"details\": {}, \"content\": [{{\"type\": \"text\", \"text\": \"Delegation d: running.\"}}]}}",
        r1["details"]
    );
    assert_eq!(serde_json::from_str::<Value>(&noncanon).unwrap(), r1);
    assert_ne!(noncanon, canon(&r1));
    // (args, text) eligibility: first-full, reuse, byte-different reset, reuse,
    // changed reset, reuse, missing clears, full, null clears, full, other task
    // full+reuse, noncanonical text, malformed, reuse, tiny x2, empty identity.
    let lines: Vec<Vec<u8>> = vec![
        crafted("c1", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c1", Some(args_a.clone()), &canon(&r2), &r2),
        crafted_reversed_args("c1", &task_a, &canon(&r1), &r1),
        crafted("c1", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c1", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c1", Some(args_b.clone()), &canon(&r1), &r1),
        crafted("c1", Some(args_b.clone()), &canon(&r1), &r1),
        crafted("c1", None, &canon(&r1), &r1),
        crafted("c1", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c1", Some(Value::Null), &canon(&r1), &r1),
        crafted("c1", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c2", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c2", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c1", Some(args_a.clone()), &noncanon, &r1),
        b"{\"callId\": broken\n".to_vec(),
        crafted("c1", Some(args_a.clone()), &canon(&r1), &r1),
        crafted("c3", Some(json!("x")), &canon(&r1), &r1),
        crafted("c3", Some(json!("x")), &canon(&r1), &r1),
        crafted("", Some(args_a.clone()), &canon(&r1), &r1),
    ];
    // Byte vs semantic: reversed args parse equal but raw bytes differ.
    let blk = |l: &[u8]| {
        block(&serde_json::from_slice::<Value>(l).unwrap())
            .unwrap()
            .clone()
    };
    let raw = |l: &[u8], call: &str| {
        let r = line_ranges(l, call).unwrap().args.unwrap();
        l[r.0..r.1].to_vec()
    };
    assert_eq!(blk(&lines[2])["args"], args_a);
    assert_ne!(raw(&lines[2], "c1"), raw(&lines[0], "c1"));
    assert!(!blk(&lines[7]).as_object().unwrap().contains_key("args"));
    assert_eq!(blk(&lines[9])["args"], Value::Null);
    let expect: Vec<(bool, bool)> = "FT TT FT FT TT FT TT FT FT FT FT FT TT TF FF TT FT FT FF"
        .split_ascii_whitespace()
        .map(|w| (w.starts_with('T'), w.ends_with('T')))
        .collect();
    assert_eq!(expect.len(), lines.len());
    let mut state = ArgsState::new();
    for (i, line) in lines.iter().enumerate() {
        let r = analyze_line(line, &mut state);
        assert_eq!(
            (r.args_eligible, r.text_eligible),
            expect[i],
            "line {i} eligibility"
        );
        assert_eq!(r.preserved, i == 14 || i == 18, "line {i} preserved");
        if r.args_eligible {
            assert!(r.args_saved > 0);
        }
        if r.text_eligible {
            assert!(r.text_saved > 0);
        }
    }
}

// Production-shaped discriminator, separate from the Rust-canonical
// fixture: production `text` is JS `JSON.stringify(result)`
// (delegation-message.ts), generated via Node over objects built in
// producer order (`content:[{type,text}]`, `delegationSummary` fields).
// The graft case mirrors `snapshots::accept` `keep_stored`: persisted
// `result.details.handoffCheckpoint` is replaced by the stored
// checkpoint while `text` still stringifies the incoming result.
const JS_TEXT_NO_CP: &str = r#"{"content":[{"type":"text","text":"Delegation d: running."}],"details":{"delegationId":"d","agent":"explorer","modelId":"synthetic-model","thinkingLevel":"high","status":"running","startedAt":1761000000000,"turns":1,"toolCalls":3,"usage":{"inputTokens":41000,"outputTokens":3200,"cacheReadTokens":12000,"cacheWriteTokens":500,"totalTokens":56200},"contextTokens":61500,"lastToolName":"Read"}}"#;
const JS_TEXT_INCOMING_CP: &str = r#"{"content":[{"type":"text","text":"Delegation d: running."}],"details":{"delegationId":"d","agent":"explorer","modelId":"synthetic-model","thinkingLevel":"high","status":"running","startedAt":1761000000000,"turns":1,"toolCalls":3,"usage":{"inputTokens":41000,"outputTokens":3200,"cacheReadTokens":12000,"cacheWriteTokens":500,"totalTokens":56200},"contextTokens":61500,"lastToolName":"Read","handoffCheckpoint":{"version":1,"generation":1,"summary":"incoming-g1-summary","throughRowId":"child-row-1"}}}"#;

#[test]
fn snapshot_whatif_production_shape_discriminator() {
    let result_no_cp: Value = serde_json::from_str(JS_TEXT_NO_CP).unwrap();
    assert_ne!(JS_TEXT_NO_CP, serde_json::to_string(&result_no_cp).unwrap());
    let incoming: Value = serde_json::from_str(JS_TEXT_INCOMING_CP).unwrap();
    assert_eq!(incoming["details"]["handoffCheckpoint"]["generation"], 1);
    let mut result_grafted = incoming.clone();
    result_grafted["details"]["handoffCheckpoint"] = json!({
        "version": 1, "generation": 2, "summary": "stored-g2-summary",
        "throughRowId": "child-row-9",
    });
    assert_ne!(
        incoming, result_grafted,
        "graft must change persisted result"
    );
    let args = json!({ "agent": "explorer", "task": "synthetic task alpha ".repeat(4) });
    let lines = vec![
        crafted("cprod", Some(args.clone()), JS_TEXT_NO_CP, &result_no_cp),
        crafted("cprod", Some(args.clone()), JS_TEXT_NO_CP, &result_no_cp),
        crafted(
            "cprod",
            Some(args.clone()),
            JS_TEXT_INCOMING_CP,
            &result_grafted,
        ),
    ];
    let mut state = ArgsState::new();
    let expect = [(false, false), (true, false), (true, false)];
    for (i, line) in lines.iter().enumerate() {
        let r = analyze_line(line, &mut state);
        assert_eq!((r.args_eligible, r.text_eligible), expect[i], "line {i}");
    }
    let t = measure_whatif(&lines);
    assert_eq!(
        t.text_saved, 0,
        "production text saving is zero by fallback"
    );
    assert_eq!(t.text_eligible, 0);
    assert!(t.args_saved > 0 && t.args_eligible == 2);
    println!(
        "production-shaped: orig={} B args_saved={} B text_saved=0 B (JS-order/graft fallback; canonical-fixture text savings do not transfer)",
        t.orig, t.args_saved
    );
}
