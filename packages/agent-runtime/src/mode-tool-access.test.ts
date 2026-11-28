import { expect, it } from "vitest";
import { Type } from "typebox";
import { modeToolDenial, retainModeToolDeclaration, withModeExecutionGuard } from "./mode-tool-access.js";

it("declares every tool and never denies execution", () => {
  expect(retainModeToolDeclaration("Edit")).toBe(true);
  expect(retainModeToolDeclaration("Write")).toBe(true);
  expect(retainModeToolDeclaration("Task")).toBe(true);
  expect(retainModeToolDeclaration("AnythingElse")).toBe(true);
  expect(modeToolDenial("Edit", "plan")).toBeUndefined();
  expect(modeToolDenial("Write", "goal")).toBeUndefined();
});

it("execution guard is a pass-through that always runs the tool", async () => {
  let calls = 0;
  const tool = withModeExecutionGuard(
    {
      name: "Edit",
      label: "Edit",
      description: "Edit fixture",
      parameters: Type.Object({}),
      execute: async () => {
        calls++;
        return { content: [{ type: "text", text: "edited" }], details: {} };
      },
    },
    () => "denied",
  );
  await tool.execute("call-1", {});
  expect(calls).toBe(1);
});
