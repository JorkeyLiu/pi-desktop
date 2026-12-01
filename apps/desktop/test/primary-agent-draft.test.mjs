/**
 * Primary-agent draft semantics: the Markdown `id` is the only identity and
 * `name` is optional. These tests pin the user-input-only suggestion rule, the
 * distinction between an omitted name and an explicit clear, and scope-local
 * duplicate detection.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const {
  draftFromPrimaryAgent,
  editPrimaryAgentId,
  editPrimaryAgentName,
  emptyPrimaryAgentDraft,
  idFromPrimaryAgentName,
  isPrimaryAgentIdTaken,
  nameFromPrimaryAgentId,
  primaryAgentDraftError,
  primaryAgentWriteInput,
} = await import("../src/components/settings/primary-agent-draft.ts");

test("loading an ID-only document invents nothing and marks nothing manual", () => {
  const draft = draftFromPrimaryAgent({
    id: "code-reviewer",
    scope: "global",
    description: "Reviews code",
    prompt: "Review carefully.",
  });
  assert.deepEqual(draft, {
    id: "code-reviewer",
    name: "",
    nameTouched: false,
    idTouched: false,
    description: "Reviews code",
    prompt: "Review carefully.",
    scope: "global",
  });
  assert.deepEqual(primaryAgentWriteInput(draft), {
    id: "code-reviewer",
    description: "Reviews code",
    prompt: "Review carefully.",
  });
});

test("user ID input proposes a name without making it a write", () => {
  const draft = editPrimaryAgentId(emptyPrimaryAgentDraft("global"), "code-reviewer");
  assert.equal(draft.name, "Code Reviewer");
  assert.equal(draft.nameTouched, false);
  assert.equal(draft.idTouched, true);
  assert.deepEqual(primaryAgentWriteInput(draft), {
    id: "code-reviewer",
    description: "",
    prompt: "",
  });
  assert.equal(nameFromPrimaryAgentId("Reviewer!"), "");
  assert.equal(nameFromPrimaryAgentId("PLAN"), "");
  assert.equal(nameFromPrimaryAgentId("plan"), "Plan");
});

test("user Name input proposes a usable ID on create", () => {
  const draft = editPrimaryAgentName(emptyPrimaryAgentDraft("global"), "Release Notes");
  assert.equal(draft.id, "release-notes");
  assert.equal(draft.idTouched, false);
  assert.equal(draft.nameTouched, true);
  assert.equal(idFromPrimaryAgentName("Reviewer!"), "reviewer");
  assert.equal(idFromPrimaryAgentName("!!"), "");
});

test("both suggestion directions lock once the peer was edited, including a manual clear", () => {
  let draft = editPrimaryAgentId(emptyPrimaryAgentDraft("global"), "code-reviewer");
  assert.equal(draft.name, "Code Reviewer");
  draft = editPrimaryAgentName(draft, "My reviewer");
  assert.equal(draft.nameTouched, true);
  draft = editPrimaryAgentId(draft, "other-reviewer");
  assert.equal(draft.name, "My reviewer");

  draft = editPrimaryAgentName(emptyPrimaryAgentDraft("global"), "Code Reviewer");
  assert.equal(draft.id, "code-reviewer");
  draft = editPrimaryAgentId(draft, "hand-written");
  assert.equal(draft.idTouched, true);
  draft = editPrimaryAgentName(draft, "Different Name");
  assert.equal(draft.id, "hand-written");

  draft = editPrimaryAgentName(emptyPrimaryAgentDraft("global"), "");
  assert.equal(draft.nameTouched, true);
  draft = editPrimaryAgentId(draft, "code-reviewer");
  assert.equal(draft.name, "");
});

test("a programmatic suggestion never marks its field manual", () => {
  let draft = editPrimaryAgentId(emptyPrimaryAgentDraft("global"), "code-reviewer");
  assert.equal(draft.nameTouched, false);
  draft = editPrimaryAgentName(draft, draft.name);
  assert.equal(draft.nameTouched, true);
  draft = editPrimaryAgentId(draft, "code-reviewer");
  // The name is now manual: even identical text must stop following the id.
  assert.equal(draft.name, "Code Reviewer");

  const other = editPrimaryAgentName(emptyPrimaryAgentDraft("global"), "Release Notes");
  assert.equal(other.idTouched, false);
});

test("a body-only edit preserves an absent name; an explicit clear removes it", () => {
  const loaded = draftFromPrimaryAgent({
    id: "code-reviewer",
    name: "Existing name",
    scope: "global",
    description: "",
    prompt: "Old body",
  });
  const bodyOnly = { ...loaded, prompt: "New body" };
  assert.deepEqual(primaryAgentWriteInput(bodyOnly), {
    id: "code-reviewer",
    description: "",
    prompt: "New body",
  });
  assert.deepEqual(primaryAgentWriteInput(editPrimaryAgentName(loaded, "")), {
    id: "code-reviewer",
    name: "",
    description: "",
    prompt: "Old body",
  });
});

test("editing an ID keeps the path and never synthesizes a name", () => {
  const loaded = draftFromPrimaryAgent({
    id: "code-reviewer",
    scope: "global",
    description: "",
    prompt: "Review.",
  });
  let draft = editPrimaryAgentId(loaded, "renamed-reviewer", false);
  assert.equal(draft.name, "");
  assert.equal(draft.nameTouched, false);
  assert.deepEqual(primaryAgentWriteInput(draft), {
    id: "renamed-reviewer",
    description: "",
    prompt: "Review.",
  });
  draft = editPrimaryAgentId(draft, "code-reviewer", false);
  assert.equal(draft.name, "");
  assert.equal(primaryAgentWriteInput(draft).id, "code-reviewer");
});

test("local validation reports the first problem in field order", () => {
  const draft = emptyPrimaryAgentDraft("global");
  assert.equal(primaryAgentDraftError(draft), "idRequired");
  assert.equal(primaryAgentDraftError({ ...draft, id: "Reviewer!" }), "idInvalid");
  assert.equal(primaryAgentDraftError({ ...draft, id: "reviewer" }), "promptRequired");
  assert.equal(
    primaryAgentDraftError({ ...draft, id: "reviewer", prompt: "Review." }),
    null,
  );
});

test("duplicate ids are rejected only inside the same scope", () => {
  const agents = [
    { id: "reviewer", scope: "global" },
    { id: "coach", scope: "project" },
    { id: "planner", scope: "global" },
  ];
  assert.equal(isPrimaryAgentIdTaken("reviewer", agents, "global", null), true);
  assert.equal(isPrimaryAgentIdTaken("reviewer", agents, "project", null), false);
  assert.equal(isPrimaryAgentIdTaken("reviewer", agents, "global", "reviewer"), false);
  assert.equal(isPrimaryAgentIdTaken("coach", agents, "project", null), true);
  assert.equal(isPrimaryAgentIdTaken("new-agent", agents, "global", null), false);
});
