import { describe, expect, it } from "vitest";
import {
  selectTurnResponseIndexes,
  TurnResponseSelector,
  type TurnPartShape,
} from "./turn-response-selection.js";

function message(
  hasContent: boolean | undefined,
  hasError?: boolean,
): TurnPartShape {
  return hasError === undefined
    ? { kind: "message", hasContent }
    : { kind: "message", hasContent, hasError };
}

const activity = (hasError?: boolean): TurnPartShape =>
  hasError === undefined ? { kind: "activity" } : { kind: "activity", hasError };

describe("selectTurnResponseIndexes", () => {
  it("selects only the content-bearing trailing message of a turn", () => {
    expect(
      selectTurnResponseIndexes([
        message(true),
        activity(),
        message(true),
      ]),
    ).toEqual([2]);
  });

  it("treats a trailing activity as proof that earlier text was progress", () => {
    expect(
      selectTurnResponseIndexes([message(true), activity()]),
    ).toEqual([]);
    expect(
      selectTurnResponseIndexes([
        message(true),
        activity(),
        message(true),
        activity(),
      ]),
    ).toEqual([]);
  });

  it("keeps every error record, even when more activity follows it", () => {
    expect(selectTurnResponseIndexes([message(false, true), activity()])).toEqual([
      0,
    ]);
    expect(
      selectTurnResponseIndexes([
        message(false, true),
        activity(),
        message(true),
      ]),
    ).toEqual([0, 2]);
  });

  it("never promotes an activity part, whatever flags it carries", () => {
    expect(selectTurnResponseIndexes([activity(), activity(true)])).toEqual([]);
    expect(
      selectTurnResponseIndexes([activity(true), message(true)]),
    ).toEqual([1]);
  });

  it("does not treat a content-free or unmarked message as an answer", () => {
    expect(selectTurnResponseIndexes([message(false)])).toEqual([]);
    expect(selectTurnResponseIndexes([message(undefined)])).toEqual([]);
    expect(selectTurnResponseIndexes([message(true, false)])).toEqual([0]);
  });

  it("reports no response for an empty turn", () => {
    expect(selectTurnResponseIndexes([])).toEqual([]);
  });
});

describe("TurnResponseSelector (incremental form of the same rule)", () => {
  it("matches the batch selector after every prefix of a turn", () => {
    const turns: TurnPartShape[][] = [
      [message(true), activity(), message(true)],
      [message(true), activity()],
      [message(false, true), activity(), message(true)],
      [message(true, true)],
      [activity(), message(undefined), message(true)],
      [message(true), message(false)],
    ];
    for (const parts of turns) {
      const selector = new TurnResponseSelector();
      for (let index = 0; index < parts.length; index += 1) {
        selector.push(parts[index]!);
        expect(selector.selectedIndexes()).toEqual(
          selectTurnResponseIndexes(parts.slice(0, index + 1)),
        );
        expect(selector.candidateIndex()).toEqual(
          selectTurnResponseIndexes(parts.slice(0, index + 1)).filter(
            (selected) => parts[selected]!.kind === "message" && parts[selected]!.hasContent === true,
          ).at(-1) ?? -1,
        );
      }
    }
  });

  it("matches the batch selector on seeded random turn shapes (differential)", () => {
    // Deterministic LCG: the same shapes every run, no clock or entropy.
    let state = 0x2f6e2b1;
    const next = () => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state / 0x7fffffff;
    };
    const shapes: TurnPartShape[] = [
      message(true),
      message(false),
      message(true, true),
      message(false, true),
      message(undefined),
      activity(),
      activity(true),
    ];
    for (let trial = 0; trial < 300; trial += 1) {
      const length = Math.floor(next() * 9);
      const parts: TurnPartShape[] = [];
      for (let index = 0; index < length; index += 1) {
        parts.push(shapes[Math.floor(next() * shapes.length)]!);
      }
      const selector = new TurnResponseSelector();
      for (const part of parts) selector.push(part);
      expect(selector.selectedIndexes()).toEqual(selectTurnResponseIndexes(parts));
    }
  });

  it("resets to an empty turn without leaking the previous candidate or errors", () => {
    const selector = new TurnResponseSelector();
    selector.push(message(false, true));
    selector.push(message(true));
    expect(selector.selectedIndexes()).toEqual([0, 1]);
    selector.reset();
    expect(selector.selectedIndexes()).toEqual([]);
    expect(selector.candidateIndex()).toBe(-1);
    selector.push(activity());
    expect(selector.selectedIndexes()).toEqual([]);
  });
});
