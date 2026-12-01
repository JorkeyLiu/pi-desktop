# 01. Product Scope

## 1. Positioning

PI-Desktop is for developers and power users who want a local agent that can read/modify projects with visible control.

It combines:

- strong desktop UX
- pi agent capabilities
- Rust-backed local host operations
- user-extensible plugins
- standalone MCP servers, Skills, and Subagents

## 2. Target users

### Primary
- Developers using coding agents daily
- Users who need local file/command execution
- Users in the pi ecosystem

### Secondary
- Teams needing custom providers/base URLs
- Plugin authors extending workflows

## 3. Core scenarios

### A. Project Q&A
Open a repository and ask architecture/code questions.

### B. Controlled edits
Request a code change, review tool calls, approve writes.

### C. Run and diagnose
Run tests/commands, inspect outputs, iterate.

### D. Multi-session work
Keep parallel sessions for refactor, debugging, docs, etc.

### E. Custom plugin extension
Install or develop local plugins for commands, panels, tools, skills, themes,
MCP servers, resident services, and message-bus integrations.

### F. User-owned primary Agents *(replaces approved plans and goals — D670 / ADR 0343)*
Choose a primary Agent persona for the session: the builtin `default` or a
user-authored Markdown prompt from `~/.agents/agents/*.md` (global) or
`<project>/.agents/agents/*.md` (project; shadows global). Every primary
Agent runs the same open harness — same tools, MCP, permission mechanism,
model selection, and normal termination/cancellation — so steering behavior
is a persona choice, not a mode switch. The former Plan checkpoint review and
Goal outcome-contract approvals are removed; their history is retained in
past transcripts only.

### G. Daily workflow support
Import sessions from other local agents, prepare file references in the
composer, use the work panel for review/browser/files, manage
notifications, and run scheduled prompts manually or on a remembered cadence.

### H. Portable configuration sync

Configure an encrypted S3 vault for portable preferences and user-owned
capabilities, review category and credential inclusion, and reconcile changes
across devices without synchronizing conversation history or source files.

## 4. Current shipped scope

- Electron desktop app for macOS arm64 and Intel x64, Windows x64, and Linux x64 and arm64 release lanes
- English default UI + i18n framework
- Session create/switch/restore
- Multi-provider configuration
- Secure API key storage
- Streaming output + abort
- Workspace binding
- User-owned primary Agents: builtin `default` plus Markdown persona prompts from `~/.agents/agents/*.md` and `<project>/.agents/agents/*.md`, all on one open harness (D670 / ADR 0343)
- Builtin tools: Read / Write / Edit / Glob / Bash (+ Grep)
- Tool-call visualization
- Permission confirmations
- JSONL transcript persistence with a SQLite index
- *(superseded by D670 / ADR 0343 — historical)* Agent / Plan / Goal operating contracts with host-owned approval artifacts; replaced by user-owned primary Agents on one open harness (line above)
- Work panel: Review artifacts, Browser previews, transcript-linked files, and the vendored file manager view
- Project archive, multi-project sidebar, session fork/import, and notifications
- Opt-in local MCP control for project, session, Agent, workspace, and reviewed
  desktop operations
- Extensions page: local plugins, marketplace packages, MCP, Skills, and
  Subagents with activation scopes
- Scheduled task records with manual execution and cadence metadata
- Host-owned encrypted S3 configuration backup/sync with category selection,
  conditional-write probing, three-way merge, and local activation review
- Rust host core skeleton for privileged operations

## 5. Out of scope (current phase)

- Remote Gateway / browser remote control; local loopback MCP control is the
  explicitly bounded exception described by ADR 0203
- Full IDE experience
- Trusted plugin provenance/signatures and a capability sandbox for raw plugin
  Node APIs
- Mobile clients
- Billing systems
- Computer Use browser takeover

## 6. Primary Agents (no operating modes)

*(D670 / ADR 0343: this section supersedes the former Agent/Plan/Goal selector
table, the contract-mode paragraphs, and the Chat → Plan migration note below,
which are retained in history and not rewritten.)*

There is no product mode selector. Every primary Agent runs one open common
harness — the same tools, MCP, permission mechanism, model selection, and
normal termination/cancellation — under the session's selected permission
policy. A primary Agent is only a user-owned Markdown persona prompt:
builtin `default` (original PI-Desktop prompt, displayed as Default),
`~/.agents/agents/*.md` (global), or `<project>/.agents/agents/*.md`
(project; shadows global; user files shadow the builtin by id, so a
`default.md` supplies the prompt under the same id). Definitions carry only
`id`, `name`, `description`, `prompt`, `scope` — no tools, model, permission,
or thinking configuration. The document's frontmatter `id` is the sole
identity; the `.md` file name is arbitrary, and an optional `name` is display
text, so a document without one shows its id. Model choice and execution
permission stay in the composer runtime controls.

Legacy persisted `plan` / `goal` / `chat` values resolve to the ordinary
agent (`agent_id = 'agent'`) with rows and transcript history preserved
(schema v24 → v25); legacy approval tables may remain inert. The conversation
surface may continue to use the internal `page = "chat"` route value; that
value is not a primary Agent.

## 7. Success criteria

1. First useful chat in under 5 minutes
2. Complete one controlled local edit on a real project
3. Tool calls are readable and interruptible
4. Sessions survive restart
5. Renderer never has direct Node/FS privileges
6. UI is fully usable in English
7. *(superseded by D670 / ADR 0343 — historical)* A submitted Plan or Goal could not cross into execution without a separate matching approval; its exact Markdown bytes were preserved in a unique `.pi/<kind>/*.md` artifact. The current product has no approval pipeline: a primary Agent persona steers the same open harness and every tool call follows the session permission policy.

## 8. Naming

- Product: `PI-Desktop`
- Package: `pi-desktop`
- Application ID: `net.aiuo.pi-desktop`
- Window title: `PI-Desktop`

## 9. Platform strategy

| Platform | MVP | Notes |
|---|---|---|
| macOS Apple Silicon | Published | Primary development and acceptance platform; signing/notarization remains credential-gated |
| macOS Intel | Published | Native x64 DMG/ZIP release lane; signing/notarization remains credential-gated |
| Windows x64 | Published | NSIS installer, portable ZIP, and in-app update lane for NSIS; native qualification continues |
| Linux x64 and arm64 | Published | AppImage, deb, and rpm packages; AppImage update lane; glibc 2.35+ (Ubuntu 22.04, Debian 12, Fedora 36+); native qualification continues |
