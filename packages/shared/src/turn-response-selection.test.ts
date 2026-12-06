import { describe, expect, it } from "vitest";
import {
  selectTurnResponseIndexes,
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
