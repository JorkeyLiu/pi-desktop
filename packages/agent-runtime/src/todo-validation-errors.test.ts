import { describe, expect, it } from "vitest";
import { Type, validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { todoWriteParameters } from "./todo-tool.js";

const tool = {
  name: "TodoWrite",
  description: "Task checklist",
  parameters: Type.Object(todoWriteParameters),
};

function validationMessage(args: ToolCall["arguments"]): string {
  try {
    validateToolArguments(tool, { type: "toolCall", id: "todo-test", name: "TodoWrite", arguments: args });
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("expected validation to fail but the call was accepted");
}

describe("TodoWrite validation errors", () => {
  it("collapses a literal-union priority mismatch into one concise line", () => {
    const message = validationMessage({
      todos: [
        { content: "Write the migration", status: "in_progress" },
        { content: "Verify the checklist", status: "pending", priority: "completed" },
      ],
    });

    expect(message.startsWith('Validation failed for tool "TodoWrite":')).toBe(true);
    expect(message).toContain(
      'todos.1.priority: expected one of "high", "medium", "low"; received "completed"',
    );
    expect(message).toContain("Received arguments:");
    // The redundant siblings collapse: one line for the path, no raw fragments.
    expect(message.match(/todos\.1\.priority/g)).toHaveLength(1);
    expect(message).not.toContain("must be equal to constant");
    expect(message).not.toContain("must match a schema in anyOf");
  });

  it("collapses a literal-union status mismatch into one concise line", () => {
    const message = validationMessage({ todos: [{ content: "Write it", status: "bogus" }] });

    expect(message).toContain(
      'todos.0.status: expected one of "pending", "in_progress", "completed", "cancelled"; received "bogus"',
    );
    expect(message.match(/todos\.0\.status/g)).toHaveLength(1);
    expect(message).not.toContain("must be equal to constant");
    expect(message).not.toContain("must match a schema in anyOf");
  });

  it("preserves a missing required status error", () => {
    const message = validationMessage({ todos: [{ content: "Write it" }] });

    expect(message.startsWith('Validation failed for tool "TodoWrite":')).toBe(true);
    expect(message).toContain("todos.0.status");
    expect(message).toContain("must have required properties status");
    expect(message).toContain("Received arguments:");
  });

  it("accepts valid args unchanged", () => {
    const args: ToolCall["arguments"] = {
      todos: [
        { content: "Write it", status: "in_progress" },
        { content: "Verify it", status: "pending", priority: "high" },
      ],
    };
    const validated = validateToolArguments(tool, { type: "toolCall", id: "todo-test", name: "TodoWrite", arguments: args });
    expect(validated).toEqual(args);
  });
});
