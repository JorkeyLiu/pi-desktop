import assert from "node:assert/strict";
import { readComposerModule } from "./helpers/source-contracts.mjs";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const picker = await readComposerModule("ComposerAgentPicker.tsx");
const styles = await loadStyles();

function rule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing CSS rule: ${selector}`);
  return match[1];
}

function declaration(body, property) {
  const match = body.match(new RegExp(`(?:^|[;\\n])\\s*${property}:\\s*([^;]+);`));
  assert.ok(match, `missing CSS declaration: ${property}`);
  return match[1].trim().replace(/\s+/g, " ");
}

test("the Agent menu is a viewport-bounded fixed layer above the trigger", () => {
  const surface = rule(styles, ".composer-agent-menu");
  assert.equal(declaration(surface, "position"), "fixed");
  assert.equal(declaration(surface, "top"), "0");
  assert.equal(declaration(surface, "left"), "0");
  assert.equal(declaration(surface, "width"), "min(300px, calc(100vw - 24px))");
  assert.equal(declaration(surface, "max-height"), "min(520px, calc(100vh - 92px))");
  assert.equal(declaration(surface, "visibility"), "hidden");
  assert.equal(declaration(surface, "opacity"), "0");
  assert.ok(Number(declaration(surface, "z-index")) >= 40);

  const open = rule(styles, ".composer-agent-menu.is-open");
  assert.equal(declaration(open, "visibility"), "visible");
  assert.equal(declaration(open, "opacity"), "1");
  assert.equal(declaration(open, "pointer-events"), "auto");
});

test("one scroll-bounded option list keeps the footer reachable", () => {
  const list = rule(styles, ".composer-agent-list");
  assert.equal(declaration(list, "overflow-y"), "auto");
  assert.equal(declaration(list, "max-height"), "280px");
  assert.equal(declaration(list, "min-height"), "0");

  const footer = rule(styles, ".composer-agent-footer");
  assert.equal(declaration(footer, "flex"), "0 0 auto");
  assert.match(declaration(footer, "border-top"), /^1px solid var\(--ds-border-subtle\)$/);

  assert.match(picker, /className="composer-agent-list"/);
  assert.match(picker, /className="composer-agent-footer"/);
  assert.match(picker, /className="composer-plus-item composer-agent-manage"/);
});

test("each row stacks a name and description with a stable selection slot", () => {
  const copy = rule(styles, ".composer-agent-copy");
  assert.equal(declaration(copy, "display"), "flex");
  assert.equal(declaration(copy, "flex-direction"), "column");
  assert.equal(declaration(copy, "min-width"), "0");

  const name = rule(styles, ".composer-agent-name");
  assert.equal(declaration(name, "text-overflow"), "ellipsis");
  assert.equal(declaration(name, "white-space"), "nowrap");
  assert.equal(declaration(name, "overflow"), "hidden");

  const description = rule(styles, ".composer-agent-description");
  assert.equal(declaration(description, "overflow-wrap"), "anywhere");
  assert.equal(declaration(description, "-webkit-line-clamp"), "2");

  const slot = rule(styles, ".composer-agent-check");
  assert.equal(declaration(slot, "width"), "13px");
  const badge = rule(styles, ".composer-agent-scope");
  assert.equal(declaration(badge, "flex"), "0 0 auto");

  assert.match(picker, /className="composer-agent-copy"/);
  assert.match(picker, /className="composer-agent-check" aria-hidden="true"/);
  assert.match(picker, /className="composer-agent-scope"/);
});

test("the chip resolves the catalog before opening and never falls back on open", () => {
  // Mount and project changes resolve the catalog without an open menu.
  assert.match(picker, /useEffect\(\(\) => \{\n    refresh\(\);/);
  assert.match(
    picker,
    /if \(lastAgentIdRef\.current === agentId\) return;\n    lastAgentIdRef\.current = agentId;\n    refresh\(\);/,
  );
  // Opening refreshes in place; it must not clear the resolved catalog.
  assert.match(picker, /if \(!open\) return;\n    refresh\(\);/);
  assert.doesNotMatch(picker, /setAgents\(null\)/);
  // A late reply from a previous project or id is dropped.
  assert.match(picker, /const request = requestRef\.current \+ 1;/);
  assert.match(picker, /if \(request !== requestRef\.current\) return;/);
  assert.match(picker, /requestRef\.current \+= 1;/);
  // Catalog mutations subscribe through the host event when it exists.
  assert.match(picker, /onPrimaryAgentChanged\?: \(listener: \(\) => void\)/);
  assert.match(picker, /return onPrimaryAgentChanged\(\(\) => refresh\(\)\);/);
});
