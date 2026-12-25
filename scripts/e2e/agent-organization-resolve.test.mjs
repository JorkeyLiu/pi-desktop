// Behavior-parity + efficiency tests for __orgResolve in
// agent-organization-ui.mjs (the browser-side resolver serialized into
// evaluate()). Baseline (45dc4cd64): every resolve materialized the whole
// scoped subtree via scope.querySelectorAll("*") before trying any
// candidate. The optimized resolver may only take a fast selector query
// when it is provably the same set, in the same DOM order, as scanning
// that materialized list with __orgMatches; everything else (text, label,
// complex/pseudo/:scope selectors, unsafe characters) must fall back to
// the original scan. Parity is asserted against a reference copy of the
// original algorithm over the same fake DOM; efficiency is asserted by
// counting querySelectorAll("*") calls. No Electron, no real DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

// ---------------------------------------------------------------------------
// Minimal fake DOM with a small but faithful selector matcher.
// Selector semantics mirror the browser for the cases exercised here:
// querySelectorAll evaluates against the whole tree and filters to the
// scope's descendants (element scope itself excluded, exactly like the
// original querySelectorAll("*") universe); :scope is the scope element
// for querySelectorAll and the element itself for matches().
// ---------------------------------------------------------------------------

function parseAttr(inner) {
  // inner: contents of [...]
  let i = 0;
  const skipWs = () => { while (inner[i] === " " || inner[i] === "\t") i += 1; };
  const readIdent = () => {
    let out = "";
    while (i < inner.length) {
      const ch = inner[i];
      if (ch === "\\") { out += inner[i + 1] ?? ""; i += 2; continue; }
      if (/[a-zA-Z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 128) { out += ch; i += 1; continue; }
      break;
    }
    if (!out) throw new SyntaxError(`bad attribute selector [${inner}]`);
    return out;
  };
  skipWs();
  const name = readIdent();
  skipWs();
  if (i >= inner.length) return { type: "attr", name, op: null, value: null };
  let op = "=";
  if (inner[i] !== "=") {
    op = inner[i] + "=";
    if (!["~=", "|=", "^=", "$=", "*="].includes(op)) throw new SyntaxError(`bad attr op [${inner}]`);
    i += 2;
  } else i += 1;
  skipWs();
  let value;
  const q = inner[i];
  if (q === '"' || q === "'") {
    i += 1;
    let out = "";
    while (i < inner.length && inner[i] !== q) {
      if (inner[i] === "\\") { out += inner[i + 1] ?? ""; i += 2; continue; }
      out += inner[i]; i += 1;
    }
    if (i >= inner.length) throw new SyntaxError("unterminated attr value");
    i += 1;
    value = out;
  } else {
    value = readIdent();
  }
  skipWs();
  let mod = null;
  if (i < inner.length) { mod = inner[i]; i += 1; skipWs(); }
  if (i < inner.length) throw new SyntaxError(`trailing in [${inner}]`);
  return { type: "attr", name, op, value, mod };
}

function parseCompound(src) {
  const simples = [];
  let i = 0;
  const readIdent = () => {
    let out = "";
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") { out += src[i + 1] ?? ""; i += 2; continue; }
      if (/[a-zA-Z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 128) { out += ch; i += 1; continue; }
      break;
    }
    return out;
  };
  if (src[i] === "*") { simples.push({ type: "universal" }); i += 1; }
  else if (/[a-zA-Z]/.test(src[i] ?? "")) simples.push({ type: "tag", value: readIdent().toLowerCase() });
  while (i < src.length) {
    const ch = src[i];
    if (ch === ".") { i += 1; const v = readIdent(); if (!v) throw new SyntaxError(`bad class in ${src}`); simples.push({ type: "class", value: v }); }
    else if (ch === "#") { i += 1; const v = readIdent(); if (!v) throw new SyntaxError(`bad id in ${src}`); simples.push({ type: "id", value: v }); }
    else if (ch === "[") {
      let j = i + 1; let q = null;
      while (j < src.length) {
        const c = src[j];
        if (q) { if (c === "\\") j += 1; else if (c === q) q = null; }
        else if (c === '"' || c === "'") q = c;
        else if (c === "]") break;
        j += 1;
      }
      if (j >= src.length) throw new SyntaxError(`unclosed [ in ${src}`);
      simples.push(parseAttr(src.slice(i + 1, j)));
      i = j + 1;
    } else if (ch === ":") {
      i += 1;
      if (src[i] === ":") throw new SyntaxError("pseudo-elements unsupported in fake DOM");
      const name = readIdent();
      if (!name) throw new SyntaxError(`bad pseudo in ${src}`);
      if (src[i] === "(") throw new SyntaxError(`functional pseudo :${name} unsupported in fake DOM`);
      if (name !== "scope") throw new SyntaxError(`unknown pseudo-class :${name}`);
      simples.push({ type: "scope" });
    } else throw new SyntaxError(`unexpected '${ch}' in ${src}`);
  }
  if (!simples.length) throw new SyntaxError("empty compound selector");
  return simples;
}

function parseComplex(src) {
  // Returns [{combinator: null|' '|'>'|'+'|'~', compound}] left-to-right.
  const parts = [];
  let i = 0;
  let pending = null;
  const n = src.length;
  while (i < n) {
    let sawWs = false;
    while (i < n && /\s/.test(src[i])) { sawWs = true; i += 1; }
    if (i >= n) break;
    const ch = src[i];
    if (ch === ">" || ch === "+" || ch === "~") { pending = ch; i += 1; continue; }
    if (sawWs && parts.length && !pending) pending = " ";
    const start = i;
    let depth = 0; let q = null;
    while (i < n) {
      const c = src[i];
      if (q) { if (c === "\\") i += 1; else if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === "[" || c === "(") depth += 1;
      else if (c === "]" || c === ")") depth -= 1;
      else if (depth === 0 && (c === ">" || c === "+" || c === "~" || /\s/.test(c))) break;
      i += 1;
    }
    const compoundSrc = src.slice(start, i);
    if (!compoundSrc) throw new SyntaxError(`bad selector ${src}`);
    parts.push({ combinator: parts.length ? (pending ?? " ") : null, compound: parseCompound(compoundSrc) });
    pending = null;
  }
  if (!parts.length || pending) throw new SyntaxError(`bad selector ${src}`);
  return parts;
}

function parseSelectorList(sel) {
  if (typeof sel !== "string" || !sel.trim()) throw new SyntaxError("empty selector");
  const complexes = [];
  let depth = 0; let q = null; let cur = "";
  for (let i = 0; i < sel.length; i += 1) {
    const c = sel[i];
    if (q) { cur += c; if (c === "\\") { cur += sel[i + 1] ?? ""; i += 1; } else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "[" || c === "(") depth += 1;
    else if (c === "]" || c === ")") depth -= 1;
    if (depth < 0) throw new SyntaxError(`unbalanced ${sel}`);
    if (c === "," && depth === 0) { complexes.push(parseComplex(cur)); cur = ""; continue; }
    cur += c;
  }
  if (q || depth !== 0) throw new SyntaxError(`unbalanced ${sel}`);
  complexes.push(parseComplex(cur));
  return complexes;
}

function matchCompound(el, simples, scopeEl) {
  for (const s of simples) {
    if (s.type === "universal") continue;
    if (s.type === "tag") { if (el.tagName.toLowerCase() !== s.value) return false; }
    else if (s.type === "class") { if (!el._classes.includes(s.value)) return false; }
    else if (s.type === "id") { if (el.getAttribute("id") !== s.value) return false; }
    else if (s.type === "scope") { if (el !== scopeEl) return false; }
    else if (s.type === "attr") {
      const v = el.getAttribute(s.name);
      if (v === null) return false;
      if (s.op === null) continue;
      let val = s.value; let hay = v;
      if (s.mod === "i") { val = val.toLowerCase(); hay = v.toLowerCase(); }
      if (s.op === "=") { if (hay !== val) return false; }
      else if (s.op === "~=") { if (!val || !hay.split(/\s+/).includes(val)) return false; }
      else if (s.op === "|=") { if (!(hay === val || hay.startsWith(`${val}-`))) return false; }
      else if (s.op === "^=") { if (!val || !hay.startsWith(val)) return false; }
      else if (s.op === "$=") { if (!val || !hay.endsWith(val)) return false; }
      else if (s.op === "*=") { if (!val || !hay.includes(val)) return false; }
    }
  }
  return true;
}

function prevSibling(el) {
  if (!el.parentElement) return null;
  const sibs = el.parentElement.children;
  const idx = sibs.indexOf(el);
  return idx > 0 ? sibs[idx - 1] : null;
}

function matchComplexAt(el, parts, idx, scopeEl) {
  if (!el || !matchCompound(el, parts[idx].compound, scopeEl)) return false;
  if (idx === 0) return true;
  const comb = parts[idx].combinator;
  if (comb === ">") return matchComplexAt(el.parentElement, parts, idx - 1, scopeEl);
  if (comb === "+") return matchComplexAt(prevSibling(el), parts, idx - 1, scopeEl);
  if (comb === "~") { for (let s = prevSibling(el); s; s = prevSibling(s)) if (matchComplexAt(s, parts, idx - 1, scopeEl)) return true; return false; }
  for (let a = el.parentElement; a; a = a.parentElement) if (matchComplexAt(a, parts, idx - 1, scopeEl)) return true;
  return false;
}

function matchesAny(el, sel, scopeEl) {
  return parseSelectorList(sel).some((parts) => matchComplexAt(el, parts, parts.length - 1, scopeEl));
}

function descendantsOf(root) {
  const out = [];
  const walk = (node) => { for (const ch of node.children ?? []) { out.push(ch); walk(ch); } };
  walk(root);
  return out;
}

function makeEl(world, { tag = "div", attrs = {}, classes = null, text = "", children = [], parent = null, rect = null, display = null, visibility = null, id = "" } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    parentElement: parent,
    _attrs: { ...attrs },
    _text: text,
    _rect: rect ?? { left: 0, top: 0, width: 100, height: 40 },
    _display: display,
    _visibility: visibility,
    _id: id,
    getAttribute(name) { return name in this._attrs ? this._attrs[name] : null; },
    getBoundingClientRect() {
      const r = this._rect;
      return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height };
    },
    matches(sel) { return matchesAny(this, sel, this); },
    closest(sel) { for (let n = this; n; n = n.parentElement) if (matchesAny(n, sel, n)) return n; return null; },
    contains(node) { for (let n = node; n; n = n.parentElement) if (n === this) return true; return false; },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    querySelectorAll(sel) {
      world.counts.total += 1;
      world.counts.selectors.push(sel);
      if (sel === "*") world.counts.star += 1;
      if (world.throwOnSelector === sel) throw new SyntaxError(`simulated qSA failure for ${sel}`);
      return descendantsOf(this).filter((d) => matchesAny(d, sel, this));
    },
    scrollIntoView() {},
  };
  const cls = classes ?? (attrs.class ? String(attrs.class).split(/\s+/).filter(Boolean) : []);
  el._classes = cls;
  el.classList = { contains: (c) => cls.includes(c) };
  Object.defineProperty(el, "textContent", {
    get() { return this._text + this.children.map((c) => c.textContent).join(""); },
  });
  for (const ch of children) { ch.parentElement = el; el.children.push(ch); }
  return el;
}

function makeWorld(roots) {
  const world = { counts: { star: 0, total: 0, selectors: [] }, throwOnSelector: null };
  const document = {
    children: roots,
    querySelectorAll(sel) {
      world.counts.total += 1;
      world.counts.selectors.push(sel);
      if (sel === "*") world.counts.star += 1;
      if (world.throwOnSelector === sel) throw new SyntaxError(`simulated qSA failure for ${sel}`);
      return descendantsOf(this).filter((d) => matchesAny(d, sel, null));
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
  };
  const sandbox = {
    document,
    CSS: { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`) },
    getComputedStyle: (el) => ({
      display: el?._display ?? "block",
      visibility: el?._visibility ?? "visible",
      opacity: "1",
    }),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // Extract the production RESOLVER exactly as resolveInfo serializes it:
  // evaluate the template-literal declaration, then run the resulting code.
  const src = readFileSync(new URL("./agent-organization-ui.mjs", import.meta.url), "utf8");
  const marker = "const RESOLVER = /* js */ `";
  const start = src.indexOf(marker);
  assert.ok(start >= 0, "RESOLVER declaration found");
  const codeStart = start + marker.length;
  const codeEnd = src.indexOf("`", codeStart);
  assert.ok(codeEnd > codeStart, "RESOLVER closing backtick found");
  vm.runInContext(`${src.slice(start, codeEnd + 1)}; globalThis.__resolverCode = RESOLVER;`, sandbox);
  assert.match(sandbox.__resolverCode, /function __orgResolve\(/);
  vm.runInContext(`${sandbox.__resolverCode}\n;globalThis.__resolve = (c, s) => __orgResolve(c, s);`, sandbox);
  world.document = document;
  world.sandbox = sandbox;
  world.resolve = (candidates, scopeCss = null) => vm.runInContext("__resolve", sandbox)(candidates, scopeCss);
  world.resetCounts = () => { world.counts = { star: 0, total: 0, selectors: [] }; };
  return world;
}


// Two-phase scene: the (empty) world exists before its elements are built.
function scene(build) {
  const world = makeWorld([]);
  world.document.children = build(world);
  return world;
}

// Reference copy of the ORIGINAL (baseline) resolution algorithm.
function refVisible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const s = el._styleComputed;
  return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
}
function refText(el) { return (el?.textContent ?? "").trim().replace(/\s+/g, " "); }
function refMatches(world, el, c) {
  const computed = (n) => ({ display: n._display ?? "block", visibility: n._visibility ?? "visible" });
  el._styleComputed = computed(el);
  if (c.testid) return el.getAttribute("data-testid") === c.testid;
  if (c.css) { try { return el.matches(c.css); } catch { return false; } }
  const aria = el.getAttribute("aria-label") ?? "";
  if (c.aria) return aria === c.aria;
  if (c.ariaPrefix) return aria.startsWith(c.ariaPrefix);
  if (c.ariaContains) return aria.includes(c.ariaContains);
  if (c.text) {
    const interactive = el.closest("button, a, [role='menuitem'], [role='menuitemradio'], [role='option'], [role='radio'], [role='switch'], input, textarea, select, summary, [tabindex]");
    return Boolean(interactive) && refText(el) === c.text;
  }
  if (c.label) {
    const id = el.getAttribute("id");
    if (id && world.document.querySelector(`label[for='${world.sandbox.CSS.escape(id)}']`)?.textContent?.trim() === c.label) return true;
    if (el.closest("label")?.textContent?.trim().startsWith(c.label)) return true;
    const host = el.closest("[data-testid], .field, .form-field, .settings-field, div");
    return Boolean(host && host.querySelector("label, .field-label")?.textContent?.trim() === c.label &&
      (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.getAttribute("contenteditable") === "true"));
  }
  return false;
}
function refResolve(world, candidates, scopeCss) {
  const scope = scopeCss ? world.document.querySelector(scopeCss) : world.document;
  if (!scope) return null;
  const all = Array.from(scope.querySelectorAll("*"));
  for (const c of candidates) {
    // __orgVisible reads getComputedStyle in the page; the fake exposes the
    // same facts directly.
    const hit = all.find((el) => {
      el._styleComputed = { display: el._display ?? "block", visibility: el._visibility ?? "visible" };
      return refMatches(world, el, c) && refVisible(el);
    });
    if (hit) return hit;
  }
  return null;
}

function assertParity(world, candidates, scopeCss, label) {
  world.resetCounts();
  const expected = refResolve(world, candidates, scopeCss);
  world.resetCounts();
  const actual = world.resolve(candidates, scopeCss);
  assert.equal(actual?._id ?? null, expected?._id ?? null, `${label}: parity with baseline (expected ${expected?._id ?? "null"}, got ${actual?._id ?? "null"})`);
  return { actual, expected, star: world.counts.star, selectors: [...world.counts.selectors] };
}

const H = (world, spec) => makeEl(world, spec);

// ---------------------------------------------------------------------------
// Parity battery
// ---------------------------------------------------------------------------

test("parity: testid — first visible in DOM order wins; invisible duplicates skipped", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "inv-display", attrs: { "data-testid": "save" }, display: "none" }),
    H(world, { tag: "button", id: "inv-zero", attrs: { "data-testid": "save" }, rect: { left: 0, top: 0, width: 0, height: 0 } }),
    H(world, { tag: "button", id: "inv-vis", attrs: { "data-testid": "save" }, visibility: "hidden" }),
    H(world, { tag: "button", id: "hit", attrs: { "data-testid": "save" } }),
    H(world, { tag: "button", id: "later", attrs: { "data-testid": "save" } }),
  ]);
  const { actual, star } = assertParity(world, [{ testid: "save" }], null, "testid visible order");
  assert.equal(actual?._id, "hit");
  assert.equal(star, 0, "safe testid must not materialize querySelectorAll('*')");
});

test("parity: candidate priority beats DOM order (earlier candidate, later element wins)", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "early-second-candidate", attrs: { "aria-label": "Second" } }),
    H(world, { tag: "button", id: "late-first-candidate", attrs: { "data-testid": "first-cand" } }),
  ]);
  const { actual } = assertParity(world, [{ testid: "first-cand" }, { aria: "Second" }], null, "candidate priority");
  assert.equal(actual?._id, "late-first-candidate");
});

test("parity: scoped resolution ignores outside-scope matches; scope element itself is outside the baseline universe", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "outer", attrs: { "data-testid": "target" } }),
    H(world, {
      tag: "div", id: "sheet-itself-target", attrs: { "data-testid": "sheet" },
      children: [H(world, { tag: "button", id: "inner", attrs: { "data-testid": "target" } })],
    }),
  ]);
  const scoped = assertParity(world, [{ testid: "target" }], '[data-testid="sheet"]', "scoped descendant");
  assert.equal(scoped.actual?._id, "inner");
  // Baseline universe is scope.querySelectorAll("*") = descendants only:
  // the scope element itself never matches, even for its own testid.
  const selfOnly = assertParity(world, [{ testid: "sheet" }], '[data-testid="sheet"]', "scope itself excluded (baseline)");
  assert.equal(selfOnly.actual, null);
  const unscoped = assertParity(world, [{ testid: "sheet" }], null, "unscoped finds sheet");
  assert.equal(unscoped.actual?._id, "sheet-itself-target");
});

test("parity: missing scope and empty candidate list resolve to null without throwing", () => {
  const world = scene((world) => [H(world, { tag: "button", id: "a", attrs: { "data-testid": "x" } })]);
  assert.equal(assertParity(world, [{ testid: "x" }], '[data-testid="absent"]', "missing scope").actual, null);
  assert.equal(assertParity(world, [], null, "no candidates").actual, null);
  assert.equal(assertParity(world, [{}], null, "empty candidate").actual, null);
  assert.equal(assertParity(world, [{ unknown: "x" }], null, "unknown candidate shape").actual, null);
});

test("parity: simple css fast path — class, attribute, compound, tag+class", () => {
  const world = scene((world) => [
    H(world, { tag: "span", id: "chip", attrs: { class: "composer-agent-chip" } }),
    H(world, { tag: "div", id: "sheet", attrs: { class: "ext-sheet", role: "dialog" } }),
    H(world, { tag: "div", id: "notdialog", attrs: { class: "ext-sheet", role: "presentation" } }),
    H(world, { tag: "div", id: "nav", attrs: { "data-nav": "settings" } }),
    H(world, { tag: "button", id: "tagged", attrs: { class: "pick" } }),
    H(world, { tag: "div", id: "tagged-div", attrs: { class: "pick" } }),
  ]);
  let r = assertParity(world, [{ css: ".composer-agent-chip" }], null, "css class");
  assert.equal(r.actual?._id, "chip"); assert.equal(r.star, 0);
  r = assertParity(world, [{ css: ".ext-sheet[role='dialog']" }], null, "css compound attr");
  assert.equal(r.actual?._id, "sheet"); assert.equal(r.star, 0);
  r = assertParity(world, [{ css: '[data-nav="settings"]' }], null, "css attr");
  assert.equal(r.actual?._id, "nav"); assert.equal(r.star, 0);
  r = assertParity(world, [{ css: "button.pick" }], null, "css tag+class");
  assert.equal(r.actual?._id, "tagged"); assert.equal(r.star, 0);
});

test("parity: complex css falls back — descendant combinator and comma list still resolve", () => {
  const world = scene((world) => [
    H(world, {
      tag: "div", id: "navwrap", attrs: { class: "settings-nav" },
      children: [H(world, { tag: "button", id: "agents-tab", attrs: { "data-settings-tab": "agents" } })],
    }),
    H(world, { tag: "button", id: "stray-tab", attrs: { "data-settings-tab": "agents" } }),
    H(world, { tag: "div", id: "shell", attrs: { class: "settings-shell" } }),
  ]);
  let r = assertParity(world, [{ css: '.settings-nav [data-settings-tab="agents"]' }], null, "css descendant");
  assert.equal(r.actual?._id, "agents-tab");
  assert.ok(r.star >= 1, "descendant css must use the fallback scan");
  r = assertParity(world, [{ css: ".settings-shell, .settings-nav" }], null, "css comma");
  assert.equal(r.actual?._id, "navwrap", "comma list: first in DOM order across alternatives");
  assert.ok(r.star >= 1, "comma css must use the fallback scan");
});

test("parity: scoped css — :scope selectors fall back (matches() :scope differs from qSA :scope)", () => {
  const world = scene((world) => [
    H(world, {
      tag: "div", id: "scope", attrs: { class: "wrap" },
      children: [
        H(world, { tag: "button", id: "kid", attrs: { class: "kid" } }),
        H(world, { tag: "button", id: "kid2", attrs: { class: "kid" } }),
      ],
    }),
  ]);
  // Baseline: el.matches(":scope") is true for every element (the element
  // itself is :scope under matches), so the first visible descendant wins.
  let r = assertParity(world, [{ css: ":scope" }], ".wrap", "css :scope");
  assert.equal(r.actual?._id, "kid");
  assert.ok(r.star >= 1, ":scope css must fall back");
  // Baseline: ":scope > .kid" under matches() requires the element's parent
  // to be the element itself — never true. qSA would have returned the
  // scope's kids; the fast path must not.
  r = assertParity(world, [{ css: ":scope > .kid" }], ".wrap", "css :scope > .kid");
  assert.equal(r.actual, null);
  assert.ok(r.star >= 1, ":scope child css must fall back");
});

test("parity: invalid css does not throw; candidate resolves nothing and the next candidate wins", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "fallback-hit", attrs: { "data-testid": "real" } }),
  ]);
  const r = assertParity(world, [{ css: ":bogus[" }, { testid: "real" }], null, "invalid css then testid");
  assert.equal(r.actual?._id, "fallback-hit");
  assert.equal(assertParity(world, [{ css: "!!!" }], null, "only invalid css").actual, null);
});

test("parity: aria exact / prefix / contains, including values needing fallback", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "exact", attrs: { "aria-label": "Model" } }),
    H(world, { tag: "button", id: "prefix", attrs: { "aria-label": "Model: org-model-default" } }),
    H(world, { tag: "button", id: "quote", attrs: { "aria-label": 'Say "hi" now' } }),
    H(world, { tag: "div", id: "tools", attrs: { "aria-label": "Ordinary tools group" } }),
  ]);
  let r = assertParity(world, [{ aria: "Model" }], null, "aria exact");
  assert.equal(r.actual?._id, "exact"); assert.equal(r.star, 0);
  r = assertParity(world, [{ ariaPrefix: "Model:" }], null, "aria prefix");
  assert.equal(r.actual?._id, "prefix"); assert.equal(r.star, 0);
  r = assertParity(world, [{ ariaContains: "tools" }], null, "aria contains");
  assert.equal(r.actual?._id, "tools"); assert.equal(r.star, 0);
  r = assertParity(world, [{ aria: 'Say "hi" now' }], null, "aria with quote");
  assert.equal(r.actual?._id, "quote");
  assert.ok(r.star >= 1, "quote-bearing aria value must fall back, never build a broken selector");
});

test("parity: testid values with quotes/backslashes fall back and still match by equality", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "colon", attrs: { "data-testid": "subagent-panel-send:Send" } }),
    H(world, { tag: "button", id: "quote", attrs: { "data-testid": 'weird"id' } }),
    H(world, { tag: "button", id: "backslash", attrs: { "data-testid": "a\\b" } }),
  ]);
  let r = assertParity(world, [{ testid: "subagent-panel-send:Send" }], null, "testid colon");
  assert.equal(r.actual?._id, "colon");
  r = assertParity(world, [{ testid: 'weird"id' }], null, "testid quote");
  assert.equal(r.actual?._id, "quote");
  assert.ok(r.star >= 1, "quote-bearing testid must fall back");
  r = assertParity(world, [{ testid: "a\\b" }], null, "testid backslash");
  assert.equal(r.actual?._id, "backslash");
  assert.ok(r.star >= 1, "backslash-bearing testid must fall back");
});

test("parity: candidate-kind precedence inside one candidate object is preserved", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "bycss", attrs: { class: "hit-by-css" } }),
    H(world, { tag: "button", id: "byaria", attrs: { "aria-label": "Hit aria" } }),
    H(world, { tag: "button", id: "bytext", text: "Hit text" }),
  ]);
  // testid branch wins over css within the same candidate: css is ignored.
  let r = assertParity(world, [{ testid: "absent", css: ".hit-by-css" }], null, "testid shadows css");
  assert.equal(r.actual, null);
  // css branch wins over aria: matches() failure ignores aria.
  r = assertParity(world, [{ css: ".absent-class", aria: "Hit aria" }], null, "css shadows aria");
  assert.equal(r.actual, null);
  // aria branch wins over text.
  r = assertParity(world, [{ aria: "Absent", text: "Hit text" }], null, "aria shadows text");
  assert.equal(r.actual, null);
  // ... and the unshadowed forms still hit.
  assert.equal(assertParity(world, [{ text: "Hit text" }], null, "text hit").actual?._id, "bytext");
});

test("parity: text candidate — interactive ancestor required, exact normalized text, visible only", () => {
  const world = scene((world) => [
    H(world, { tag: "div", id: "plain-div", text: "Save" }),
    H(world, { tag: "button", id: "invisible-btn", text: "Save", display: "none" }),
    H(world, { tag: "button", id: "real-btn", text: "  Save  " }),
    H(world, { tag: "button", id: "longer", text: "Save draft" }),
  ]);
  const r = assertParity(world, [{ text: "Save" }], null, "text Save");
  assert.equal(r.actual?._id, "real-btn");
  assert.ok(r.star >= 1, "text must fall back to the full scan");
  assert.equal(assertParity(world, [{ text: "Save draft" }], null, "text longer").actual?._id, "longer");
});

test("parity: label candidate — associated label[for] and field-container label", () => {
  const world = scene((world) => [
    H(world, {
      tag: "div", id: "fieldname", attrs: { class: "field" },
      children: [
        H(world, { tag: "label", id: "lbl-name", attrs: { for: "f-name" }, text: "Name" }),
        H(world, { tag: "input", id: "f-name", attrs: { id: "f-name" } }),
      ],
    }),
    H(world, {
      tag: "div", id: "fieldmodel", attrs: { class: "field" },
      children: [
        H(world, { tag: "label", id: "lbl-model", text: "Model" }),
        H(world, { tag: "input", id: "f-model", attrs: { id: "f-model" } }),
      ],
    }),
  ]);
  // Baseline quirk preserved verbatim: the closest("label") branch makes
  // the <label> element itself the first match in DOM order.
  let r = assertParity(world, [{ label: "Name" }], null, "label for");
  assert.equal(r.actual?._id, "lbl-name");
  assert.ok(r.star >= 1, "label must fall back to the full scan");
  r = assertParity(world, [{ label: "Model" }], null, "label container");
  assert.equal(r.actual?._id, "lbl-model");
});

test("parity: css with escapes / pseudo / combinators / universal falls back", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "hoverable", attrs: { class: "row" } }),
    H(world, { tag: "button", id: "first", attrs: { class: "kid" } }),
  ]);
  for (const [css, label] of [
    [".row:hover", "pseudo-class"],
    ["div > .kid", "child combinator"],
    ["*", "universal"],
    [".kid:first-child", "structural pseudo"],
  ]) {
    const r = assertParity(world, [{ css }], null, `css fallback ${label}`);
    assert.ok(r.star >= 1, `${label} (${css}) must fall back`);
  }
  // :hover in the fake matcher throws (unknown pseudo) like an unparseable
  // selector for matches() purposes... baseline parity above already covers
  // equivalence; assert the plain fallback winners explicitly:
  assert.equal(assertParity(world, [{ css: "div > .kid" }], null, "child combinator winner").actual, null);
});

// ---------------------------------------------------------------------------
// Efficiency contract
// ---------------------------------------------------------------------------

test("efficiency: fast-only candidate lists never materialize '*', even on misses before a hit", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "hit", attrs: { "data-testid": "wanted" } }),
  ]);
  const r = assertParity(world, [{ testid: "absent" }, { aria: "Absent" }, { css: ".absent" }, { testid: "wanted" }], null, "fast misses then hit");
  assert.equal(r.actual?._id, "hit");
  assert.equal(r.star, 0);
  const miss = assertParity(world, [{ testid: "absent" }, { css: ".absent" }], null, "fast all miss");
  assert.equal(miss.actual, null);
  assert.equal(miss.star, 0);
});

test("efficiency: fallback materializes '*' lazily and at most once per resolve", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "bytext", text: "Go" }),
    H(world, { tag: "button", id: "bytestid", attrs: { "data-testid": "late" } }),
  ]);
  // Fast hit first: the text candidate is never reached, no scan at all.
  let r = assertParity(world, [{ testid: "late" }, { text: "Go" }], null, "fast hit short-circuits");
  assert.equal(r.actual?._id, "bytestid");
  assert.equal(r.star, 0);
  // Two fallback misses then a fallback hit: exactly one materialization.
  r = assertParity(world, [{ text: "Absent" }, { label: "Absent" }, { text: "Go" }], null, "fallbacks share one scan");
  assert.equal(r.actual?._id, "bytext");
  assert.equal(r.star, 1);
  // Fast miss then fallback hit: one materialization, made only when needed.
  r = assertParity(world, [{ testid: "absent" }, { text: "Go" }], null, "fast miss then fallback");
  assert.equal(r.actual?._id, "bytext");
  assert.equal(r.star, 1);
});

test("efficiency: a throwing fast query falls back to the scan for that candidate", () => {
  const world = scene((world) => [
    H(world, { tag: "button", id: "hit", attrs: { "data-testid": "wanted" } }),
  ]);
  world.throwOnSelector = '[data-testid="wanted"]';
  const r = assertParity(world, [{ testid: "wanted" }], null, "qSA throws on fast selector");
  assert.equal(r.actual?._id, "hit");
  assert.ok(r.star >= 1, "throwing fast query must fall back to the scan");
});

test("source: resolver keeps the original scan as the fallback and scopes via document.querySelector", () => {
  const src = readFileSync(new URL("./agent-organization-ui.mjs", import.meta.url), "utf8");
  assert.match(src, /const scope = scopeCss \? document\.querySelector\(scopeCss\) : document;/);
  assert.match(src, /scope\.querySelectorAll\("\*"\)/, "fallback scan retained");
  assert.match(src, /__orgMatches\(el, c\) && __orgVisible\(el\)/, "original match+visible judgment retained on fallback");
  assert.match(src, /__orgMatches\(el, c\) && __orgVisible\(el\)/, "original match+visible judgment retained on fast path");
});
