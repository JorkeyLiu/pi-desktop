import assert from "node:assert/strict";
import test from "node:test";
import {
  formatToolValue,
  formatToolDuration,
  getToolAction,
  getToolDisplayName,
  getToolIdentityKey,
  getToolSummary,
  getToolSummaryKey,
  getToolSummaryValue,
  isAskToolName,
  isDelegationStartTool,
  isTaskSteerTool,
  isUserMcpToolName,
  isToolPathSummary,
  delegationLifecycleKind,
  toolSummarySpec,
} from "../src/lib/tool-display.ts";
import { toolPathName } from "../src/lib/tool-path-display.ts";

test("maps built-in tools to concise Codex-style actions", () => {
  assert.equal(getToolAction("Read"), "read");
  assert.equal(getToolAction("list_files"), "list");
  assert.equal(getToolAction("Grep"), "search");
  assert.equal(getToolAction("apply_patch"), "edit");
  assert.equal(getToolAction("exec_command"), "run");
  assert.equal(getToolAction("functions.exec_command"), "run");
  assert.equal(getToolAction("web_search"), "fetch");
  assert.equal(getToolAction("fork"), "fork");
  assert.equal(getToolAction("functions.fork_agent"), "fork");
});
test("built-in identities are stable, localized action names and unknown tools retain their names", () => {
  for (const [name, key] of [
    ["Read", "chat.toolIdentityRead"],
    ["read_file", "chat.toolIdentityRead"],
    ["ReadFile", "chat.toolIdentityRead"],
    ["FileRead", "chat.toolIdentityRead"],
    ["functions.ReadFile", "chat.toolIdentityRead"],
    ["ListFiles", "chat.toolIdentityList"],
    ["Shell", "chat.toolIdentityRun"],
    ["ExecCommand", "chat.toolIdentityRun"],
    ["Write", "chat.toolIdentityWrite"],
    ["Edit", "chat.toolIdentityEdit"],
    ["apply_patch", "chat.toolIdentityEdit"],
    ["Grep", "chat.toolIdentitySearch"],
    ["Bash", "chat.toolIdentityRun"],
    ["functions.exec_command", "chat.toolIdentityRun"],
    ["Task", "chat.toolIdentityTask"],
    ["TaskWait", "chat.toolIdentityTaskWait"],
    ["TaskList", "chat.toolIdentityTaskList"],
    ["TaskStop", "chat.toolIdentityTaskStop"],
    ["TaskSteer", "chat.toolIdentityTaskSteer"],
    ["functions.TaskSteer", "chat.toolIdentityTaskSteer"],
    ["TodoWrite", "chat.toolIdentityTodo"],
    ["Skill", "chat.toolIdentitySkill"],
    ["ToolSearch", "chat.toolIdentityToolSearch"],
    ["EnterPlanMode", "chat.toolIdentityMode"],
    ["NewContext", "chat.toolIdentityContext"],
    ["BrowserPreview", "chat.toolIdentityBrowser"],
    ["GenerateImages", "chat.toolIdentityImage"],
    ["ScheduledTaskCreate", "chat.toolIdentitySchedule"],
    ["SubagentHandoff", "chat.toolIdentitySubagentHandoff"],
    ["functions.SubagentHandoff", "chat.toolIdentitySubagentHandoff"],
    ["ReadParentConversation", "chat.toolIdentityReadParentConversation"],
    ["functions.ReadParentConversation", "chat.toolIdentityReadParentConversation"],
  ]) {
    assert.equal(getToolIdentityKey(name), key, name);
  }
  for (const name of [
    "plugin_issue_tracker_create",
    "plugin_tasks_list",
    "plugin_read_file",
    "plugin_subagent_handoff",
    "plugin_tasksteer",
    "mcp__weather__tasksteer",
    "plugin_team_ReadParentConversation",
    "some_custom_read_file",
    "mcp__weather__forecast",
    "mcp__weather__read_file",
  ]) {
    assert.equal(getToolIdentityKey(name), null, name);
  }
  // The self-handoff keeps its protocol name as a name: it is a built-in only
  // for its displayed identity, not an action with its own card.
  assert.equal(getToolAction("SubagentHandoff"), "use");
  // The parent read is its own action (quoted-message icon), never `read`:
  // file-read presentation must not claim it, and an exact-name match keeps
  // a merely similar plugin tool on the generic wrench.
  assert.equal(getToolAction("ReadParentConversation"), "parentRead");
  assert.equal(getToolAction("functions.ReadParentConversation"), "parentRead");
  assert.equal(getToolAction("plugin_team_ReadParentConversation"), "use");
  assert.equal(getToolDisplayName("SubagentHandoff"), "Subagent Handoff");
  // Action/icon classification keeps its existing suffix behavior; identity
  // localization deliberately requires an exact built-in alias.
  assert.equal(getToolAction("plugin_tasks_list"), "list");
  assert.equal(getToolAction("mcp__weather__read_file"), "read");
});


test("delegation is its own action, matched exactly", () => {
  assert.equal(getToolAction("Task"), "delegate");
  assert.equal(getToolAction("functions.subagent"), "delegate");
  // The lifecycle tools of ADR 0087 share the delegation presentation...
  assert.equal(getToolAction("TaskWait"), "delegate");
  assert.equal(getToolAction("TaskList"), "delegate");
  assert.equal(getToolAction("TaskStop"), "delegate");
  // TaskSteer shares the delegation presentation with its own identity, but it
  // is never a lifecycle kind: it queues into one live run and must not join
  // chain rosters or pollution guards built on the lifecycle set.
  assert.equal(getToolAction("TaskSteer"), "delegate");
  assert.equal(getToolAction("functions.TaskSteer"), "delegate");
  assert.equal(isTaskSteerTool("TaskSteer"), true);
  assert.equal(isTaskSteerTool("functions.TaskSteer"), true);
  assert.equal(isTaskSteerTool("TaskStop"), false);
  assert.equal(isTaskSteerTool("plugin_tasksteer"), false);
  assert.equal(delegationLifecycleKind("TaskSteer"), null);
  // ...but only the start tool is a delegation activity item.
  assert.equal(isDelegationStartTool("Task"), true);
  assert.equal(isDelegationStartTool("functions.subagent"), true);
  assert.equal(isDelegationStartTool("TaskWait"), false);
  assert.equal(isDelegationStartTool("TaskStop"), false);
  assert.equal(isDelegationStartTool("TaskSteer"), false);
  // A plugin tool that merely mentions tasks keeps its generic presentation.
  assert.equal(getToolAction("CreateTask"), "use");
  assert.equal(getToolAction("plugin_tasks_list"), "list");
  assert.equal(getToolAction("plugin_tasksteer"), "use");
});

test("recognizes only the user MCP namespace, never changing the derived action", () => {
  // Canonical plugin-SDK userMcpToolName shape: `mcp_<server>_<tool>`.
  assert.equal(isUserMcpToolName("mcp_srv_probe"), true);
  // A historical double underscore still starts with the same prefix.
  assert.equal(isUserMcpToolName("mcp__legacy_tool"), true);
  // The existing `functions.` provider-namespace convention still applies.
  assert.equal(isUserMcpToolName("functions.mcp_srv_probe"), true);
  // The contract sanitizer keeps server/tool case, so only the literal
  // lowercase prefix is the boundary.
  assert.equal(isUserMcpToolName("mcp_MyServer_MyTool"), true);
  // Negative: plugin names (generic tools and plugin-embedded MCP share the
  // `plugin_` shape and stay unclaimed), loose `mcp` substrings, builtins,
  // and empty input.
  assert.equal(isUserMcpToolName("plugin_mcp_names"), false);
  assert.equal(isUserMcpToolName("plugin_notes_mcp_lookup"), false);
  assert.equal(isUserMcpToolName("my_mcp_tool"), false);
  assert.equal(isUserMcpToolName("amcp_tool"), false);
  assert.equal(isUserMcpToolName("mcp"), false);
  assert.equal(isUserMcpToolName("Read"), false);
  assert.equal(isUserMcpToolName("ToolSearch"), false);
  assert.equal(isUserMcpToolName("functions.ReadFile"), false);
  assert.equal(isUserMcpToolName(undefined), false);
  assert.equal(isUserMcpToolName(""), false);
  // Presentation-only: the derived action is untouched, so the sage tint
  // must win by rule order even for read/fetch derivatives.
  assert.equal(getToolAction("mcp_example_lookup"), "use");
  assert.equal(getToolAction("mcp_example_read_file"), "read");
  assert.equal(getToolAction("mcp_docs_webfetch"), "fetch");
  assert.equal(getToolAction("plugin_notes_mcp_lookup"), "use");
});

test("a delegation row shows its label, and the agent beside it", () => {
  assert.equal(
    getToolSummary("Task", {
      agent: "code-reviewer",
      description: "Review the store",
      task: "Read app-store.ts and report dead branches.",
    }),
    "Review the store",
  );
  assert.equal(
    getToolSummaryKey("Task", { agent: "code-reviewer", task: "..." }),
    "agent",
  );
});

test("builds a single-line bounded hint from the most useful argument", () => {
  assert.equal(
    getToolSummary("Bash", { command: "pnpm test\n  --filter desktop" }),
    "pnpm test --filter desktop",
  );
  assert.equal(
    getToolSummary("Read", { filePath: "/work/src/App.tsx", query: "ignored" }),
    "/work/src/App.tsx",
  );
  assert.ok(
    getToolSummary("custom", { prompt: "x".repeat(300) }).length <= 220,
  );
});

test("reports which argument the row summary already shows", () => {
  assert.equal(getToolSummaryKey("Bash", { command: "ls", timeout: 5 }), "command");
  assert.equal(getToolSummaryKey("Read", { filePath: "/a/b.ts" }), "filePath");
  assert.equal(getToolSummaryKey("Read", { limit: 20 }), null);
  assert.equal(getToolSummaryKey("Read", "not-a-record"), null);
});

test("hands back that argument whole, for copying out of the head", () => {
  // The summary squeezes a command onto one line to fit the row; copying it
  // has to give back the command as written (D226).
  const command = "pnpm test \\\n  --filter desktop";
  assert.equal(getToolSummaryValue("Bash", { command, timeout: 5 }), command);
  assert.equal(getToolSummaryValue("Bash", { timeout: 5 }), "");
  assert.equal(getToolSummaryValue("Bash", undefined), "");
});

test("formats cyclic values without throwing and humanizes plugin names", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(formatToolValue(cyclic), "[object Object]");
  assert.equal(getToolDisplayName("plugin_issue_tracker_create"), "Issue Tracker Create");
});

test("formats processing time in the compact transcript style", () => {
  assert.equal(formatToolDuration(0), "0s");
  assert.equal(formatToolDuration(59.9), "59s");
  assert.equal(formatToolDuration(60), "1m");
  assert.equal(formatToolDuration(65), "1m 5s");
  assert.equal(formatToolDuration(3_599), "59m 59s");
  assert.equal(formatToolDuration(3_600), "1h");
  assert.equal(formatToolDuration(3_665), "1h 1m 5s");
  assert.equal(formatToolDuration(5_400), "1h 30m");
});

test("provider-namespaced aliases reach the same action and summary", () => {
  assert.equal(getToolAction("functions.exec_command"), "run");
  assert.equal(getToolSummary("functions.exec_command", { cmd: "ls -la" }), "ls -la");
  assert.equal(getToolAction("functions.Skill"), "skill");
  assert.equal(getToolAction("functions.Glob"), "list");
  // The on-demand built-ins carry their own card only on their exact names: a
  // plugin tool that merely sounds similar keeps the generic presentation.
  assert.equal(getToolAction("EnterPlanMode"), "mode");
  assert.equal(getToolAction("plugin_EnterPlanMode"), "use");
});

test("a path summary keeps the whole value while the row names the file", () => {
  const path =
    "/Users/me/workspace/repos/pi-desktop/apps/desktop/src/components/transcript/nested/tool/ToolTerminal.tsx";
  const spec = toolSummarySpec("Read", { path, limit: 20 });
  // The literal value is what `title`, the copy menu, the preview target and the
  // row's description need, so it is never shortened, however long it is.
  assert.equal(spec.text, path);
  assert.equal(spec.path, true);
  assert.equal(spec.key, "path");
  assert.equal(isToolPathSummary("Read", { path }), true);
  assert.equal(getToolSummaryValue("Read", { path }), path);

  // The row prints the file's own name out of that value; the directory is not
  // painted and no omission is composed, because the row ellipsizes the name.
  assert.equal(toolPathName(spec.text), "ToolTerminal.tsx");
  assert.equal(toolPathName(spec.text), toolPathName(path));

  // A free-text summary is not a path: it is neither reduced to a name nor given
  // a file title, and a long one is bounded like every other hint.
  const query = toolSummarySpec("Grep", { pattern: "a/b/c" });
  assert.equal(query.path, false);
  assert.equal(isToolPathSummary("Grep", { pattern: "a/b/c" }), false);
  assert.equal(getToolSummary("Grep", { pattern: "x".repeat(400) }).length, 220);
  // A relative value with no directory is already the name it prints.
  assert.equal(toolPathName("App.tsx"), "App.tsx");
});

test("an unrecognized tool summarizes with the one scalar it was called with", () => {
  // A label beats a serialized argument object, which is what an unknown tool
  // used to put in the collapsed row.
  assert.equal(getToolSummary("plugin_issue_tracker_create", { title: "Bug 41" }), "Bug 41");
  assert.equal(getToolSummaryKey("plugin_issue_tracker_create", { title: "Bug 41" }), "title");
  // A bare number is reported with its own key, because "3" alone explains
  // nothing.
  assert.equal(getToolSummary("plugin_retry", { attempts: 3 }), "attempts: 3");
  // Nothing scalar to say: the row falls back to the tool's own name rather
  // than printing an object.
  assert.equal(getToolSummary("plugin_weird", { nested: { a: 1 } }), "Weird");
  // Even with nothing to summarize, the row names the tool rather than showing
  // an empty hint.
  assert.equal(getToolSummary("plugin_weird", null), "Weird");
});

test("summaries that name no argument fall back to the action label", () => {
  // A checklist's state is its body, and a mode change is named by its tool.
  assert.deepEqual(toolSummarySpec("TodoWrite", { todos: [{ content: "x" }] }), {
    key: null,
    text: "",
    path: false,
  });
  assert.equal(getToolSummary("EnterPlanMode", {}), "Plan");
  assert.equal(getToolSummary("SubmitGoal", {}), "Goal");
  assert.equal(
    getToolSummary("GenerateImages", {
      items: [{ prompt: "a cat" }, { prompt: "a dog" }],
    }),
    "a cat (+1)",
  );
});

test("asktool is named as itself, namespace or not, and never as a plugin name", () => {
  // A provider namespace does not change which tool ran, so the history row
  // still names it in the session language instead of printing "Asktool".
  for (const name of ["asktool", "AskTool", "functions.asktool", "functions.AskTool"]) {
    assert.equal(isAskToolName(name), true, name);
    assert.equal(getToolIdentityKey(name), "chat.toolIdentityAskTool", name);
  }
  // A plugin tool that only contains the word is not the question tool.
  for (const name of ["plugin_asktool", "asktool_history", "mcp__asktool__ask"]) {
    assert.equal(isAskToolName(name), false, name);
    assert.equal(getToolIdentityKey(name), null, name);
  }
});

test("an asktool summary is the model's own description, not the first question", () => {
  const questions = [
    { question: "Which **deployment** target?", options: ["Web", "Desktop"] },
    { question: "Pick the `runtime` to ship in", options: ["Node", "Bun"] },
    { question: "Should beta updates be enabled?", options: ["Yes", "No"] },
  ];
  // A question is Markdown and its wording belongs to the card, so the collapsed
  // row shows the short, user-facing summary the model wrote for the call — the
  // same display-only `description` a Bash row shows.
  assert.equal(
    getToolSummary("asktool", { description: "Choose the deployment target", questions }),
    "Choose the deployment target",
  );
  assert.equal(
    getToolSummaryKey("asktool", { description: "Choose the deployment target", questions }),
    "description",
  );
  // A provider namespace reaches the same rule, and the summary is the model's
  // own text: it is never counted, appended to, or derived from the questions.
  assert.equal(
    getToolSummary("functions.asktool", { description: "确认部署范围", questions }),
    "确认部署范围",
  );
  assert.doesNotMatch(
    getToolSummary("asktool", { description: "Choose the deployment target", questions }),
    /\(\+\d+\)/,
  );
  // The row's single-line and bound rules apply like any display metadata: the
  // source stays as written, only its line breaks and length are handled.
  assert.equal(
    getToolSummary("asktool", {
      description: "Choose the\n**deployment** target",
      questions,
    }),
    "Choose the **deployment** target",
  );
  assert.equal(
    getToolSummary("asktool", { description: "x".repeat(400), questions }).length,
    220,
  );
  // The whole argument the row summarized is still available unwrapped.
  assert.equal(
    getToolSummaryValue("asktool", {
      description: "Choose the\ndeployment target",
      questions,
    }),
    "Choose the\ndeployment target",
  );
});

test("an asktool row without a usable description states no summary", () => {
  const questions = [
    { question: "Which deployment target?", options: ["Web", "Desktop"] },
    { question: "Should beta updates be enabled?", options: ["Yes", "No"] },
  ];
  const none = { key: null, text: "", path: false };
  // Nothing is invented from the questions: no first-question summary and no
  // `(+N)` remainder. The row keeps its identity and its answered chip.
  for (const args of [
    { questions },
    { description: "", questions },
    { description: "   \n ", questions },
    { description: 42, questions },
    { description: null, questions },
    { description: { text: "nope" }, questions },
  ]) {
    const label = JSON.stringify(args);
    assert.deepEqual(toolSummarySpec("asktool", args), none, label);
    assert.equal(getToolSummary("asktool", args), "", label);
    assert.equal(getToolSummaryKey("asktool", args), null, label);
  }
  // A plugin tool that merely contains the word keeps the generic presentation
  // of any other unknown tool instead of the asktool rule.
  assert.equal(
    getToolSummary("plugin_asktool", { description: "Choose the deployment target" }),
    "Choose the deployment target",
  );
});
