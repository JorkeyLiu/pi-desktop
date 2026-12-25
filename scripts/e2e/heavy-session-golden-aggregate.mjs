// Streamed Golden correctness aggregation over bounded paged reads
// (test-only). Replaces the single unbounded full-transcript read in
// scripts/e2e-heavy-session-product.mjs with a per-row fold whose
// every check is byte-equivalent to the old whole-string/whole-array
// computation:
//
//   - Marker/root-final/token presence was tested against
//     JSON.stringify(allMessages). A marker cannot span the `},{`
//     separator the array framing inserts (markers are fixed
//     substrings without `}`/`{`... see note), and every expected
//     string is itself a substring of some single row's JSON, so
//     per-row testing is equivalent. The aggregator pins this with a
//     differential test against the old whole-array computation.
//     NOTE-COUNT caveat: split(NOTE_MARKER) over the whole string
//     counts occurrences across the whole serialization, including
//     repeated tokens inside one row. Per-row counting sums the same
//     occurrences because the separator `},{` contains no marker
//     prefix that could complete a cross-boundary match for the
//     fixture's markers (all start HV... and the separator cannot be
//     part of them). Differential-tested.
//   - Usage: only rows at global index >= seedRowCount contribute,
//     exactly the old slice(seedRows) — index is the paged physical
//     index, which the visitor proves contiguous and duplicate-free.
//   - Scoped worker tokens: per (worker, turn) booleans instead of
//     retaining joined worker texts; the identity rule is the shared
//     scopedWorkerIndexOfRow and the text rule is scopedRowTextOf.
//   - Error rows: light extracts for EVERY row (seed included —
//     classification is never downscoped to live rows) fed to the
//     shared classifyErrorExtracts tail with a later-success index
//     probe built from light extracts.

import { NOTE_MARKER } from "./heavy-session-product-config.mjs";
import { doneMarker, expectedRootFinalText, expectedWorkerTokens, workerKey } from "./heavy-session-product-model.mjs";
import {
  classifyErrorExtracts,
  isErrorRow,
  lightErrorRowExtract,
  rowToolNameOf,
  rowWorkerIndexOf,
} from "./heavy-session-product-recorder.mjs";
import { scopedRowTextOf, scopedWorkerIndexOfRow } from "./heavy-session-product-sustained.mjs";

/**
 * Create the Golden aggregator. `config` is the runner config;
 * `seedRowCount` is the measured seed row count; `sustainedTurns` is
 * the completed-turn count for sustained mode (1 otherwise);
 * `turnOfIndex` optionally maps a global index to its root turn for
 * live rows (defaults to the trigger-segmentation the aggregator
 * derives itself from user rows, mirroring classifyErrorRows).
 */
export function createGoldenAggregator({ config, seedRowCount = 0, sustainedTurns = 1, sustained = false } = {}) {
  const workers = config.workers;
  const allReports = new Set(Array.from({ length: workers }, (_, i) => i + 1));
  const rowJsonHas = new Map(); // needle -> bool, accumulated per row
  const needles = new Set();
  const addNeedle = (n) => { if (typeof n === "string" && n.length > 0) needles.add(n); };
  // Turn-1 needles (always).
  addNeedle(expectedRootFinalText(config, allReports));
  for (let i = 1; i <= workers; i += 1) {
    addNeedle(doneMarker(i));
    for (const t of expectedWorkerTokens(config, i)) addNeedle(t);
  }
  if (sustained) {
    for (let t = 2; t <= sustainedTurns; t += 1) {
      addNeedle(expectedRootFinalText(config, allReports, t));
      for (let i = 1; i <= workers; i += 1) {
        for (const tok of expectedWorkerTokens(config, i, t)) addNeedle(tok);
      }
    }
  }
  addNeedle(NOTE_MARKER);

  let noteMarkerCount = 0;
  let persistedRows = 0;
  let persistedUsageTotal = 0;
  let persistedUsageRows = 0;
  const scopedRows = new Map(); // worker -> row count (structured rows)
  const scopedTextHas = new Map(); // `${worker}#${turn}` token -> bool via per-row text
  const extracts = []; // light extracts only (scalars), all rows
  const successIndex = []; // {index, turn, workerIndex} for Task-success rows

  // Turn segmentation identical to classifyErrorRows: trigger user
  // rows set the current turn; rows before any trigger are turn 1.
  let currentTurn = 1;
  const turnAtIndex = [];

  function onRow(row, index) {
    persistedRows += 1;
    const json = JSON.stringify(row ?? null);
    for (const needle of needles) {
      if (!rowJsonHas.get(needle) && json.includes(needle)) rowJsonHas.set(needle, true);
    }
    noteMarkerCount += json.split(NOTE_MARKER).length - 1;

    if (index >= seedRowCount && row?.usage && typeof row.usage.totalTokens === "number") {
      persistedUsageTotal += row.usage.totalTokens;
      persistedUsageRows += 1;
    }

    if (sustained) {
      const worker = scopedWorkerIndexOfRow(row, workers);
      if (worker !== null) {
        scopedRows.set(worker, (scopedRows.get(worker) ?? 0) + 1);
        const text = scopedRowTextOf(row);
        // Turn attribution for the token check is by the row's turn
        // segment (below); tokens for other turns cannot match here
        // because tokenFor encodes the turn in the token itself.
        for (let t = 1; t <= sustainedTurns; t += 1) {
          for (const tok of expectedWorkerTokens(config, worker, t)) {
            const key = `${worker}#${t}#${tok}`;
            if (!scopedTextHas.get(key) && text.includes(tok)) scopedTextHas.set(key, true);
          }
        }
      }
    }

    const extract = lightErrorRowExtract(row);
    extracts.push(extract);
    if (row?.role === "user" && extract.triggerTurn != null) {
      currentTurn = extract.triggerTurn;
    }
    turnAtIndex[index] = currentTurn;
    if (!isErrorRow(row) && rowToolNameOf(row) === "Task") {
      const wi = rowWorkerIndexOf(row);
      if (wi !== null) successIndex.push({ index, turn: currentTurn, workerIndex: wi });
    }
  }

  function finish({ completedTurnsForChecks, emittedTotal = NaN } = {}) {
    const turns = sustained ? (completedTurnsForChecks ?? sustainedTurns) : 1;
    const has = (n) => rowJsonHas.get(n) === true;
    const checks = {};
    checks.rootFinal = has(expectedRootFinalText(config, allReports));
    checks.workerDoneMarkers = {};
    checks.workerTokensPersisted = {};
    for (let i = 1; i <= workers; i += 1) {
      checks.workerDoneMarkers[workerKey(i)] = has(doneMarker(i));
      checks.workerTokensPersisted[workerKey(i)] = expectedWorkerTokens(config, i).every((t) => has(t));
    }
    checks.noteMarkerReports = noteMarkerCount >= workers * turns;
    if (sustained) {
      checks.scopedWorkerRows = {};
      checks.scopedTokensByTurn = {};
      for (let i = 1; i <= workers; i += 1) {
        checks.scopedWorkerRows[workerKey(i)] = scopedRows.get(i) ?? 0;
        checks.scopedTokensByTurn[i] = {};
        for (let t = 1; t <= turns; t += 1) {
          checks.scopedTokensByTurn[i][t] = (scopedRows.get(i) ?? 0) > 0
            && expectedWorkerTokens(config, i, t).every((tok) => scopedTextHas.get(`${i}#${t}#${tok}`) === true);
        }
      }
      checks.scopedBasis = "structured persisted fields only (agentName/parentToolCallId/tool description/agentId); workers with zero structured rows fail closed";
      checks.rootFinalByTurn = {};
      checks.workerTokensByTurn = {};
      for (let t = 1; t <= turns; t += 1) {
        checks.rootFinalByTurn[t] = has(expectedRootFinalText(config, allReports, t));
        checks.workerTokensByTurn[t] = {};
        for (let i = 1; i <= workers; i += 1) {
          checks.workerTokensByTurn[t][workerKey(i)] = expectedWorkerTokens(config, i, t).every((tok) => has(tok));
        }
      }
      checks.sustainedTurnsCompleted = turns;
    }
    const errorClassification = classifyErrorExtracts({
      extracts,
      seedRowCount,
      workers,
      workerDoneMarkers: checks.workerDoneMarkers,
      laterSuccessProbe: (index, turn, workerIndex) =>
        successIndex.some((s) => s.index > index && s.index >= seedRowCount && s.turn === turn && s.workerIndex === workerIndex),
    });
    const usageCheck = persistedUsageRows === 0
      ? { status: "not-measured", note: "no usage on persisted rows; emitted usage recorded in performance.emittedUsageByWorker" }
      : {
          status: persistedUsageTotal === emittedTotal ? "pass" : "fail",
          persistedTotal: persistedUsageTotal,
          emittedTotal,
          persistedRows: persistedUsageRows,
        };
    return { checks, errorClassification, usageCheck, persistedRows, noteMarkerCount };
  }


  return {
    onRow,
    finish,
    get persistedRows() { return persistedRows; },
  };
}
