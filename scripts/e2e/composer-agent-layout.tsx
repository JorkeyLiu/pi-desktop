import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import type {
  PrimaryAgentDefinition,
  SessionSummary,
  SessionThinkingLevel,
} from "@pi-desktop/shared";
import { ComposerAgentPicker } from "../../apps/desktop/src/features/chat/composer/ComposerAgentPicker";
import { SessionHoverCard } from "../../apps/desktop/src/features/sessions/SessionHoverCard";
import {
  emitPrimaryAgentChanged,
  pendingCatalogRequests,
  resetProjectCatalogs,
  resolveCatalogRequest,
  setAgentCatalog,
  setManualResolution,
  setProjectCatalog,
} from "./fixtures/composer-agent-layout-api";
import {
  agentMemory,
  preferredAgentFor,
  reloadAgentMemory,
  resetAgentMemory,
  resetSettingsTabRequests,
  settingsTabRequests,
} from "./fixtures/composer-agent-layout-store";

const i18n = createInstance();
const thinkingLevel: SessionThinkingLevel = "high";

type Configuration = {
  agentId: string;
  providerId?: string;
  modelId?: string;
  thinkingLevel: SessionThinkingLevel;
};

const configurations: Configuration[] = [];
const toasts: string[] = [];

type CaseConfig = {
  key: string;
  width: number;
  left: number;
  language: "en" | "zh-CN";
  agents: PrimaryAgentDefinition[];
  initialAgentId: string;
  longNameId: string;
  longDescriptionId: string;
  projectPath: string;
};

const host = document.createElement("div");
host.style.cssText = "position: fixed; inset: 0; overflow: hidden";
document.body.append(host);
const root = createRoot(host);

function Fixture({
  config,
  projectPath,
}: {
  config: CaseConfig;
  projectPath: string;
}) {
  const [agentId, setAgentId] = useState(config.initialAgentId);
  // The real host passes a stable store action; a fresh callback per render would
  // re-run the picker's catalog effect on every render.
  const showToast = useCallback(
    (message: string, options?: { variant?: "info" | "error" | "success" }) => {
      toasts.push(`${options?.variant ?? "info"}:${message}`);
    },
    [],
  );
  return (
    <div
      className="composer-stack"
      style={{
        position: "absolute",
        left: config.left,
        bottom: 24,
        width: config.width,
        transition: "none",
      }}
    >
      <div className="composer-shell">
        <div className="composer-toolbar">
          <div className="composer-left">
            <button className="icon-btn icon-btn-square" aria-label="Attach" />
            <ComposerAgentPicker
              t={i18n.t}
              agentId={agentId}
              projectPath={projectPath}
              controlsBlocked={false}
              providerId="fixture-provider"
              modelId="fixture-model"
              thinkingLevel={thinkingLevel}
              configureActiveSession={async (configuration) => {
                configurations.push(configuration);
                setAgentId(configuration.agentId);
              }}
              showToast={showToast}
              onCloseOtherMenus={() => {}}
            />
            <button className="icon-btn icon-btn-square" aria-label="Permission" />
          </div>
          <div className="composer-right">
            <button className="icon-btn" aria-label="Model">
              Model
            </button>
            <button className="send-btn" aria-label="Send" />
          </div>
        </div>
      </div>
    </div>
  );
}

let mountedConfig: CaseConfig | null = null;

function renderFixture(config: CaseConfig, projectPath: string): void {
  mountedConfig = config;
  flushSync(() =>
    root.render(
      <Fixture key={config.key} config={config} projectPath={projectPath} />,
    ),
  );
}

function agent(
  scope: PrimaryAgentDefinition["scope"],
  id: string,
  name: string,
  description: string,
): PrimaryAgentDefinition {
  return { id, name, description, prompt: "fixture prompt", scope };
}

const wideAgents: PrimaryAgentDefinition[] = [
  agent("builtin", "default", "Default Agent", "General purpose assistant for everyday tasks."),
  agent(
    "global",
    "reviewer",
    "Reviewer",
    "Reviews changes for correctness, regressions, and missing tests before they land.",
  ),
  agent(
    "project",
    "docs-writer",
    "Docs Writer",
    "Turns shipped behavior into spec and changelog updates without touching product code.",
  ),
  agent(
    "global",
    "platform-nightly",
    "Platform Reliability Engineer (nightly) ✨ 👩‍💻",
    "Charts flame graphs across the fleet, triages noisy paging alerts, and writes the incident follow-up that everyone actually reads — including émojis, combining marks, and long unbroken tokens such as platform-reliability-nightly-rotation-primary.",
  ),
  ...Array.from({ length: 8 }, (_value, index) =>
    agent(
      "global",
      `helper-${index + 1}`,
      `Helper ${index + 1}`,
      `Secondary persona number ${index + 1} for background review work, with a description long enough to wrap over two lines inside the compact popup.`,
    ),
  ),
];

const chineseAgents: PrimaryAgentDefinition[] = [
  agent("builtin", "default", "默认助手", "处理日常任务的通用助手，不会改动模型、权限或工具配置。"),
  agent(
    "global",
    "code-reviewer",
    "代码审查助手（前端与后端）超长名称用于省略号测试",
    "负责审查长期未合并的分支，检查并发、取消、清理与失败重试路径，并在评审中记录可复现的步骤和风险，绝不修改无关文件；对话里还会解释为什么这样改，以及下一步需要验证什么。"
  ),
  ...Array.from({ length: 8 }, (_value, index) =>
    agent(
      "project",
      `中文助手-${index + 1}`,
      `中文助手 ${index + 1}`,
      `这是第 ${index + 1} 个用于布局回归的中文描述，说明该助手只提供提示词人格，不改变模型、权限模式、工具或子智能体配置。`,
    ),
  ),
];

const noop = () => {};

/* ---------- probe helpers ---------- */

function must<T extends Element = HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`Missing ${selector}`);
  return found;
}

const frame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

const settle = async () => {
  await frame();
  await frame();
  await Promise.all(
    document
      .getAnimations()
      .map((animation) => animation.finished.catch(() => undefined)),
  );
  await frame();
};

async function waitForMenuToSettle(menu: HTMLElement): Promise<void> {
  let previousRect: DOMRect | undefined;
  let previousTransform: string | undefined;
  let stableFrames = 0;
  for (let attempt = 0; attempt < 120; attempt++) {
    await frame();
    const rect = menu.getBoundingClientRect();
    const transform = getComputedStyle(menu).transform;
    const animating = menu
      .getAnimations()
      .some((animation) => animation.pending || animation.playState === "running");
    const layoutMatches =
      Math.abs(rect.width - menu.offsetWidth) <= 0.5 &&
      Math.abs(rect.height - menu.offsetHeight) <= 0.5;
    const stable =
      layoutMatches &&
      previousRect !== undefined &&
      Math.abs(rect.left - previousRect.left) < 0.05 &&
      Math.abs(rect.top - previousRect.top) < 0.05 &&
      Math.abs(rect.width - previousRect.width) < 0.05 &&
      Math.abs(rect.height - previousRect.height) < 0.05 &&
      transform === previousTransform;
    stableFrames =
      menu.classList.contains("is-open") && !animating && transform === "none" && stable
        ? stableFrames + 1
        : 0;
    if (stableFrames >= 2) return;
    previousRect = rect;
    previousTransform = transform;
  }
  throw new Error("Composer agent menu did not settle after opening");
}

type Measurement = Record<string, unknown>;
type LayoutResult = {
  case: string;
  failures: string[];
  checks: Record<string, boolean>;
  measurements: Measurement[];
};

const round = (value: number) => Math.round(value * 100) / 100;

function finite(value: string | undefined): number {
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Resolve a theme token to its computed color without owning a DOM node. */
function tokenColor(variable: string): string {
  const probe = document.createElement("span");
  probe.style.cssText = `position: absolute; visibility: hidden; color: var(${variable})`;
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

async function measureCase(
  config: CaseConfig,
  menu: HTMLElement,
  trigger: HTMLElement,
): Promise<LayoutResult> {
  const failures: string[] = [];
  const checks: Record<string, boolean> = {};
  const measurements: Measurement[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks[name] = ok;
    measurements.push({ check: name, ok, detail });
    if (!ok) failures.push(`${config.key}/${name}: ${detail}`);
  };

  const style = getComputedStyle(menu);
  const menuRect = menu.getBoundingClientRect();
  const triggerRect = trigger.getBoundingClientRect();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const rows = [
    ...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
  ];
  const list = menu.querySelector<HTMLElement>(".composer-agent-list");
  const footer = menu.querySelector<HTMLElement>(".composer-agent-footer");

  check(
    "surface-position-fixed",
    style.position === "fixed",
    `position=${style.position} left=${round(menuRect.left)} width=${round(menuRect.width)}`,
  );
  check(
    "surface-visible-when-open",
    menu.classList.contains("is-open") &&
      style.visibility === "visible" &&
      finite(style.opacity) >= 0.9 &&
      style.pointerEvents === "auto",
    `is-open=${menu.classList.contains("is-open")} visibility=${style.visibility} opacity=${style.opacity} pointer-events=${style.pointerEvents}`,
  );

  // The is-open gate must be the only thing revealing the surface.
  menu.classList.remove("is-open");
  const closedVisibility = getComputedStyle(menu).visibility;
  const closedOpacity = getComputedStyle(menu).opacity;
  menu.classList.add("is-open");
  check(
    "surface-hidden-before-measured",
    closedVisibility === "hidden" && Number(closedOpacity) === 0,
    `without is-open: visibility=${closedVisibility} opacity=${closedOpacity}`,
  );

  const bounded =
    menuRect.left >= 7.5 &&
    menuRect.right <= viewport.width - 7.5 &&
    menuRect.top >= 7.5 &&
    menuRect.bottom <= viewport.height - 7.5;
  check(
    "surface-viewport-bounded",
    bounded,
    `rect=${JSON.stringify({
      left: round(menuRect.left),
      top: round(menuRect.top),
      right: round(menuRect.right),
      bottom: round(menuRect.bottom),
    })} viewport=${JSON.stringify(viewport)}`,
  );

  const compact =
    menuRect.width <= 300.5 &&
    menuRect.width >= 240 &&
    menuRect.width <= viewport.width - 16;
  check(
    "surface-compact-width",
    compact,
    `width=${round(menuRect.width)} viewport=${viewport.width}`,
  );

  const gap = triggerRect.top - menuRect.bottom;
  check(
    "surface-above-trigger",
    menuRect.bottom <= triggerRect.top + 0.5 && gap >= 3 && gap <= 10,
    `menu.bottom=${round(menuRect.bottom)} trigger.top=${round(triggerRect.top)} gap=${round(gap)}`,
  );

  const zIndex = Number.parseInt(style.zIndex, 10);
  check(
    "surface-elevated",
    Number.isFinite(zIndex) && zIndex >= 40,
    `z-index=${style.zIndex}`,
  );

  check(
    "rows-match-catalog",
    rows.length === config.agents.length,
    `rows=${rows.length} agents=${config.agents.length}`,
  );

  const rowRect = (row: Element) => row.getBoundingClientRect();
  const insideMenu = rows.every((row) => {
    const rect = rowRect(row);
    return rect.left >= menuRect.left + 3 && rect.right <= menuRect.right - 3;
  });
  check(
    "row-within-surface",
    rows.length > 0 && insideMenu,
    `rows=${rows.length} first=${round(rowRect(rows[0]).width)} menu=${round(menuRect.width)}`,
  );

  const copies = rows
    .map((row) => ({
      row,
      name: row.querySelector<HTMLElement>(".composer-agent-name"),
      description: row.querySelector<HTMLElement>(".composer-agent-description"),
    }))
    .filter((entry) => entry.description);
  const stacked = copies.every((entry) => {
    const name = entry.name!.getBoundingClientRect();
    const description = entry.description!.getBoundingClientRect();
    return (
      name.height > 0 &&
      description.height > 0 &&
      name.bottom <= description.top + 0.5 &&
      description.top - name.top >= 8
    );
  });
  check(
    "row-name-description-stacked",
    copies.length > 0 && stacked,
    copies.length === 0
      ? "no rows with descriptions"
      : `name.bottom=${round(copies[0].name!.getBoundingClientRect().bottom)} description.top=${round(copies[0].description!.getBoundingClientRect().top)}`,
  );

  const longNameRow = rows.find((row) =>
    row.textContent?.includes(
      config.agents.find((item) => item.id === config.longNameId)?.name ?? "",
    ),
  );
  const longName = longNameRow?.querySelector<HTMLElement>(".composer-agent-name") ?? null;
  const longNameStyle = longName ? getComputedStyle(longName) : null;
  check(
    "long-name-ellipsized",
    Boolean(longName) &&
      longName!.scrollWidth > longName!.clientWidth + 1 &&
      longNameStyle?.textOverflow === "ellipsis" &&
      longNameStyle?.whiteSpace === "nowrap",
    longName
      ? `scroll=${longName.scrollWidth} client=${longName.clientWidth} overflow=${longNameStyle?.textOverflow} wrap=${longNameStyle?.whiteSpace}`
      : "long-name row missing",
  );

  const longDescriptionRow = config.agents.find(
    (item) => item.id === config.longDescriptionId,
  );
  const longDescription = rows
    .find((row) => row.textContent?.includes(longDescriptionRow?.name ?? ""))
    ?.querySelector<HTMLElement>(".composer-agent-description");
  const descriptionLines =
    longDescription && longDescription.parentElement
      ? getComputedStyle(longDescription)
      : null;
  check(
    "long-description-wraps",
    Boolean(longDescription) &&
      longDescription!.scrollWidth <= longDescription!.clientWidth + 1 &&
      longDescription!.getBoundingClientRect().height >
        Math.max(finite(descriptionLines?.lineHeight), 12) * 1.4,
    longDescription
      ? `height=${round(longDescription.getBoundingClientRect().height)} lineHeight=${descriptionLines?.lineHeight} scroll=${longDescription.scrollWidth} client=${longDescription.clientWidth}`
      : "long-description row missing",
  );

  const descriptionsFit = rows.every((row) => {
    const description = row.querySelector<HTMLElement>(".composer-agent-description");
    return !description || description.scrollWidth <= description.clientWidth + 1;
  });
  check(
    "descriptions-no-horizontal-overflow",
    descriptionsFit,
    `rows=${rows.length}`,
  );

  const badges = rows
    .map((row) => row.querySelector<HTMLElement>(".composer-agent-scope"))
    .filter((badge): badge is HTMLElement => Boolean(badge));
  const badgesFit = badges.length === rows.length &&
    badges.every((badge) => {
      const rect = badge.getBoundingClientRect();
      return rect.width >= 8 && rect.height >= 8 && rect.right <= menuRect.right - 3;
    });
  check(
    "scope-badges-present",
    badgesFit,
    `badges=${badges.length} rows=${rows.length} firstWidth=${round(badges[0]?.getBoundingClientRect().width ?? 0)}`,
  );

  const active = rows.find((row) => row.getAttribute("aria-checked") === "true");
  const activeSvg = active?.querySelector("svg");
  const checkSlots = rows.map((row) =>
    row.querySelector<HTMLElement>(".composer-agent-check"),
  );
  check(
    "selection-indicator",
    Boolean(active) &&
      Boolean(activeSvg) &&
      activeSvg!.getBoundingClientRect().width >= 8 &&
      checkSlots.every((slot) => Boolean(slot) && slot!.getBoundingClientRect().width >= 10),
    active
      ? `active=${active.getAttribute("aria-checked")} svg=${round(activeSvg?.getBoundingClientRect().width ?? 0)} slots=${checkSlots.filter(Boolean).length}/${rows.length}`
      : "no active row",
  );

  const accent = tokenColor("--ds-accent");
  check(
    "selection-indicator-accent",
    Boolean(activeSvg) && getComputedStyle(activeSvg!).color === accent,
    `svg=${activeSvg ? getComputedStyle(activeSvg).color : "none"} accent=${accent}`,
  );

  const footerRect = footer?.getBoundingClientRect();
  const manage = menu.querySelector<HTMLElement>(".composer-agent-manage");
  const listRect = list?.getBoundingClientRect();
  check(
    "footer-separated",
    Boolean(footer) &&
      Boolean(manage) &&
      Boolean(listRect) &&
      Boolean(footerRect) &&
      footerRect!.top >= listRect!.bottom - 0.5 &&
      footerRect!.height >= 20,
    footerRect && listRect
      ? `footer.top=${round(footerRect.top)} list.bottom=${round(listRect.bottom)} footer.height=${round(footerRect.height)}`
      : "footer or list missing",
  );

  const overflowY = list ? getComputedStyle(list).overflowY : "missing";
  check(
    "list-scroll-bounded",
    Boolean(list) &&
      overflowY === "auto" &&
      list!.clientHeight <= 280.5 &&
      list!.offsetHeight <= 280.5 &&
      list!.scrollWidth <= list!.clientWidth + 1,
    list
      ? `clientHeight=${list.clientHeight} offsetHeight=${list.offsetHeight} scrollHeight=${list.scrollHeight} overflow=${overflowY}`
      : "list missing",
  );

  let scrolled = false;
  if (list && list.scrollHeight > list.clientHeight + 1) {
    list.scrollTop = list.scrollHeight;
    await settle();
    const afterScroll = menu.getBoundingClientRect();
    const last = rows[rows.length - 1].getBoundingClientRect();
    scrolled =
      Math.abs(afterScroll.top - menuRect.top) < 0.5 &&
      Math.abs(afterScroll.left - menuRect.left) < 0.5 &&
      last.bottom <= list.getBoundingClientRect().bottom + 0.5 &&
      last.top >= list.getBoundingClientRect().top - 0.5;
    measurements.push({
      check: "list-scroll-keeps-surface",
      ok: scrolled,
      detail: `scrollTop=${list.scrollTop} scrollHeight=${list.scrollHeight} menu.top=${round(afterScroll.top)}`,
    });
    checks["list-scroll-keeps-surface"] = scrolled;
    if (!scrolled) failures.push(`${config.key}/list-scroll-keeps-surface: list scrolled the popup or clipped the last row`);
  }

  check(
    "surface-no-horizontal-overflow",
    menu.scrollWidth <= menu.clientWidth + 1,
    `scrollWidth=${menu.scrollWidth} clientWidth=${menu.clientWidth}`,
  );
  check(
    "page-no-horizontal-overflow",
    document.documentElement.scrollWidth <= viewport.width,
    `page=${document.documentElement.scrollWidth} viewport=${viewport.width}`,
  );

  return { case: config.key, failures, checks, measurements };
}

async function runCase(config: CaseConfig): Promise<LayoutResult> {
  await readyI18n();
  setAgentCatalog(config.agents);
  await i18n.changeLanguage(config.language);
  document.documentElement.lang = config.language;
  renderFixture(config, config.projectPath);
  await settle();
  const trigger = must<HTMLElement>(".composer-agent-chip");
  trigger.click();
  await settle();
  const menu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(menu);
  return measureCase(config, menu, trigger);
}

const wideCase: CaseConfig = {
  key: "wide",
  width: 900,
  left: 70,
  language: "en",
  agents: wideAgents,
  initialAgentId: "default",
  longNameId: "platform-nightly",
  longDescriptionId: "platform-nightly",
  projectPath: "/fixture/project",
};

const narrowCase: CaseConfig = {
  key: "narrow",
  width: 340,
  left: 12,
  language: "en",
  agents: wideAgents,
  initialAgentId: "default",
  longNameId: "platform-nightly",
  longDescriptionId: "platform-nightly",
  projectPath: "/fixture/project",
};

const chineseCase: CaseConfig = {
  key: "chinese",
  width: 900,
  left: 70,
  language: "zh-CN",
  agents: chineseAgents,
  initialAgentId: "default",
  longNameId: "code-reviewer",
  longDescriptionId: "code-reviewer",
  projectPath: "/fixture/project",
};

function snapshot() {
  const trigger = document.querySelector<HTMLElement>(".composer-agent-chip");
  const menu = document.querySelector<HTMLElement>(".composer-agent-menu");
  const chipLabel = document.querySelector<HTMLElement>(".composer-mode-chip-label");
  const menuRect = menu?.getBoundingClientRect();
  const triggerRect = trigger?.getBoundingClientRect();
  return {
    open: Boolean(menu),
    ariaExpanded: trigger?.getAttribute("aria-expanded") ?? null,
    chipLabel: chipLabel?.textContent ?? null,
    focusOnTrigger: document.activeElement === trigger,
    configured: configurations.map((entry) => ({ ...entry })),
    configurationsWithPermission: configurations.some(
      (entry) => "permissionMode" in entry,
    ),
    settingsTabs: settingsTabRequests(),
    toasts: [...toasts],
    menu: menuRect && menu
      ? {
          position: getComputedStyle(menu).position,
          left: menuRect.left,
          top: menuRect.top,
          width: menuRect.width,
          bottom: menuRect.bottom,
        }
      : null,
    trigger: triggerRect
      ? { left: triggerRect.left, top: triggerRect.top, width: triggerRect.width }
      : null,
    animateStack: host.querySelector(".composer-stack")?.getAttribute("style") ?? null,
  };
}

function point(selector: string, index = 0): { x: number; y: number } {
  const targets = document.querySelectorAll<HTMLElement>(selector);
  const target = targets[index];
  if (!target) throw new Error(`Missing point target ${selector}[${index}]`);
  const rect = target.getBoundingClientRect();
  return {
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + Math.min(rect.height / 2, 10)),
  };
}

function moveStack(delta: number): void {
  const stack = must<HTMLElement>(".composer-stack");
  stack.style.left = `${stack.getBoundingClientRect().left + delta}px`;
  window.dispatchEvent(new Event("resize"));
}

function recorder(key: string) {
  const failures: string[] = [];
  const checks: Record<string, boolean> = {};
  const measurements: Measurement[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks[name] = ok;
    measurements.push({ check: name, ok, detail });
    if (!ok) failures.push(`${key}/${name}: ${detail}`);
  };
  return { failures, checks, measurements, check };
}

function chipText(): string | null {
  return (
    document.querySelector<HTMLElement>(".composer-mode-chip-label")?.textContent ??
    null
  );
}

const labelAgents: PrimaryAgentDefinition[] = [
  agent(
    "global",
    "custom-zh",
    "代码审查专家",
    "自定义中文描述，说明该智能体只提供提示词人格，不改变模型、权限或工具配置。",
  ),
  agent("builtin", "default", "默认助手", "处理日常任务的通用助手。"),
];

const labelCase: CaseConfig = {
  key: "label",
  width: 900,
  left: 70,
  language: "zh-CN",
  agents: labelAgents,
  initialAgentId: "custom-zh",
  longNameId: "custom-zh",
  longDescriptionId: "custom-zh",
  projectPath: "/fixture/project",
};

/*
 * F7: the chip must paint the catalog's display name before the menu is
 * opened, keep it while the opening refresh is in flight, and still select.
 */
async function runLabelBeforeOpen(): Promise<LayoutResult> {
  await readyI18n();
  await i18n.changeLanguage("zh-CN");
  document.documentElement.lang = "zh-CN";
  reset();
  resetProjectCatalogs();
  setManualResolution(false);
  setAgentCatalog(labelAgents);
  renderFixture(labelCase, labelCase.projectPath);
  await settle();
  const { failures, checks, measurements, check } = recorder(labelCase.key);

  check(
    "label-before-open",
    chipText() === "代码审查专家",
    `label=${chipText()}`,
  );
  check(
    "no-raw-id-before-open",
    chipText() !== "custom-zh",
    `label=${chipText()}`,
  );

  // Hold the opening refresh: the resolved label must survive that window.
  setManualResolution(true);
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();
  check(
    "label-while-refreshing",
    chipText() === "代码审查专家",
    `label=${chipText()}`,
  );
  check(
    "refreshing-request-held",
    pendingCatalogRequests() === 1,
    `pending=${pendingCatalogRequests()}`,
  );

  resolveCatalogRequest(0);
  await settle();
  const menu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(menu);
  check(
    "label-while-open",
    chipText() === "代码审查专家",
    `label=${chipText()} open=${menu.classList.contains("is-open")}`,
  );
  const rows = menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
  check(
    "rows-after-refresh",
    rows.length === labelAgents.length,
    `rows=${rows.length}`,
  );
  check(
    "custom-name-row",
    rows[0]?.textContent?.includes("代码审查专家") ?? false,
    `first=${rows[0]?.textContent ?? ""}`,
  );

  rows[1]?.click();
  await settle();
  setManualResolution(false);
  const configured = configurations[configurations.length - 1];
  check(
    "selection-still-configures",
    configurations.length === 1 && configured?.agentId === "default",
    JSON.stringify(configurations),
  );
  check(
    "label-after-selection",
    chipText() === "默认",
    `label=${chipText()}`,
  );

  return { case: labelCase.key, failures, checks, measurements };
}

/** Leaves the label case mounted and closed so the runner can capture the chip. */
async function showLabelCase(): Promise<{ label: string | null; menuOpen: boolean }> {
  await readyI18n();
  await i18n.changeLanguage("zh-CN");
  document.documentElement.lang = "zh-CN";
  reset();
  resetProjectCatalogs();
  setManualResolution(false);
  setAgentCatalog(labelAgents);
  renderFixture({ ...labelCase, key: "label-capture" }, labelCase.projectPath);
  await settle();
  return {
    label: chipText(),
    menuOpen: Boolean(document.querySelector(".composer-agent-menu")),
  };
}

const projectAAgents: PrimaryAgentDefinition[] = [
  agent("global", "helper", "项目甲", "项目甲的助手描述。"),
];
const projectBAgents: PrimaryAgentDefinition[] = [
  agent("global", "helper", "项目乙", "项目乙的助手描述。"),
];
const staleCase: CaseConfig = {
  key: "stale",
  width: 900,
  left: 70,
  language: "en",
  agents: [agent("global", "helper", "Global Agent", "Global helper.")],
  initialAgentId: "helper",
  longNameId: "helper",
  longDescriptionId: "helper",
  projectPath: "/fixture/project-a",
};

/* A reply from the project the user just left must not relabel the chip. */
async function runStaleProjectRace(): Promise<LayoutResult> {
  await readyI18n();
  await i18n.changeLanguage("en");
  document.documentElement.lang = "en";
  reset();
  resetProjectCatalogs();
  setAgentCatalog(staleCase.agents);
  setProjectCatalog("/fixture/project-a", projectAAgents);
  setProjectCatalog("/fixture/project-b", projectBAgents);
  setManualResolution(true);
  renderFixture(staleCase, "/fixture/project-a");
  await settle();
  const { failures, checks, measurements, check } = recorder(staleCase.key);
  check(
    "first-project-held",
    pendingCatalogRequests() === 1,
    `pending=${pendingCatalogRequests()}`,
  );

  renderFixture(staleCase, "/fixture/project-b");
  await settle();
  check(
    "project-change-re-requests",
    pendingCatalogRequests() === 2,
    `pending=${pendingCatalogRequests()}`,
  );

  resolveCatalogRequest(1);
  await settle();
  check(
    "current-project-label",
    chipText() === "项目乙",
    `label=${chipText()}`,
  );

  resolveCatalogRequest(0);
  await settle();
  check(
    "stale-project-reply-dropped",
    chipText() === "项目乙",
    `label=${chipText()}`,
  );
  setManualResolution(false);
  check(
    "no-pending-requests",
    pendingCatalogRequests() === 0,
    `pending=${pendingCatalogRequests()}`,
  );
  return { case: staleCase.key, failures, checks, measurements };
}

/* A catalog change published by the host refreshes the chip without opening. */
async function runCatalogEventRefresh(): Promise<LayoutResult> {
  await readyI18n();
  await i18n.changeLanguage("en");
  document.documentElement.lang = "en";
  reset();
  resetProjectCatalogs();
  setManualResolution(false);
  setAgentCatalog([agent("global", "helper", "Old Name", "Old description.")]);
  const eventCase: CaseConfig = {
    ...staleCase,
    key: "event",
    projectPath: "/fixture/project",
  };
  renderFixture(eventCase, eventCase.projectPath);
  await settle();
  const { failures, checks, measurements, check } = recorder(eventCase.key);
  check("event-before-label", chipText() === "Old Name", `label=${chipText()}`);

  setAgentCatalog([agent("global", "helper", "New Name", "New description.")]);
  emitPrimaryAgentChanged();
  await settle();
  check(
    "event-refreshes-without-open",
    chipText() === "New Name" &&
      !document.querySelector(".composer-agent-menu"),
    `label=${chipText()} menu=${Boolean(document.querySelector(".composer-agent-menu"))}`,
  );
  return { case: eventCase.key, failures, checks, measurements };
}

/*
 * Explicit choices: a global Agent applies everywhere and replaces the
 * project's older pick; a project Agent is confined to its own workspace.
 */
const memoryGlobalAgents: PrimaryAgentDefinition[] = [
  agent("builtin", "default", "Agent", "Built-in general agent."),
  agent("global", "nexus", "Nexus", "Global coordinator."),
];
const memoryProjectAAgents: PrimaryAgentDefinition[] = [
  ...memoryGlobalAgents,
  agent("project", "local-a", "Local A", "Project A reviewer."),
];
const memoryProjectBAgents: PrimaryAgentDefinition[] = [
  ...memoryGlobalAgents,
  agent("project", "local-b", "Local B", "Project B reviewer."),
];
const memoryCase: CaseConfig = {
  key: "memory",
  width: 900,
  left: 70,
  language: "en",
  agents: memoryGlobalAgents,
  initialAgentId: "default",
  longNameId: "nexus",
  longDescriptionId: "nexus",
  projectPath: "/memory/project-a",
};

function prepareMemoryCatalogs(): void {
  resetAgentMemory();
  resetProjectCatalogs();
  setManualResolution(false);
  setAgentCatalog(memoryGlobalAgents);
  setProjectCatalog("/memory/project-a", memoryProjectAAgents);
  setProjectCatalog("/memory/project-b", memoryProjectBAgents);
}

async function openAndSelectAgent(label: string): Promise<void> {
  if (!document.querySelector(".composer-agent-menu")) {
    must<HTMLElement>(".composer-agent-chip").click();
    await settle();
  }
  const menu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(menu);
  const row = [...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
    (item) => item.textContent?.includes(label),
  );
  if (!row) throw new Error(`missing menu row ${label}`);
  row.click();
  await settle();
}

/** A fresh composer mount resolves exactly what the app resolves. */
async function mountMemoryCase(
  key: string,
  projectPath: string,
  agentId: string,
): Promise<void> {
  renderFixture({ ...memoryCase, key, initialAgentId: agentId }, projectPath);
  await settle();
}

/* A global pick must survive draft resets, reloads, and other projects. */
async function runGlobalChoiceMemory(): Promise<LayoutResult> {
  await readyI18n();
  await i18n.changeLanguage("en");
  document.documentElement.lang = "en";
  reset();
  prepareMemoryCatalogs();
  const { failures, checks, measurements, check } = recorder("memory-global");

  await mountMemoryCase("memory-global-a", "/memory/project-a", preferredAgentFor("/memory/project-a"));
  check("fresh-composer-starts-on-default", chipText() === "Default", `label=${chipText()}`);

  await openAndSelectAgent("Nexus");
  check("selected-global-chip", chipText() === "Nexus", `label=${chipText()}`);
  check(
    "global-choice-remembered",
    agentMemory().lastPrimaryAgentId === "nexus",
    JSON.stringify(agentMemory()),
  );
  check(
    "global-choice-clears-project-pick",
    agentMemory().projectMeta["/memory/project-a"]?.primaryAgentId === undefined,
    JSON.stringify(agentMemory().projectMeta),
  );

  const reloaded = reloadAgentMemory();
  check(
    "global-choice-survives-reload",
    reloaded.lastPrimaryAgentId === "nexus" &&
      preferredAgentFor("/memory/project-a") === "nexus" &&
      preferredAgentFor("/memory/project-b") === "nexus",
    JSON.stringify(reloaded),
  );

  await mountMemoryCase(
    "memory-global-fresh-a",
    "/memory/project-a",
    preferredAgentFor("/memory/project-a"),
  );
  check("fresh-composer-follows-global-choice", chipText() === "Nexus", `label=${chipText()}`);

  await mountMemoryCase(
    "memory-global-fresh-b",
    "/memory/project-b",
    preferredAgentFor("/memory/project-b"),
  );
  check("global-choice-applies-in-other-project", chipText() === "Nexus", `label=${chipText()}`);

  // Reopening a session keeps its stored Agent; rendering never rewrites the
  // remembered pick for future drafts.
  await mountMemoryCase("memory-global-reopen", "/memory/project-a", "default");
  check("existing-session-agent-wins", chipText() === "Default", `label=${chipText()}`);
  check(
    "rendering-does-not-rewrite-memory",
    agentMemory().lastPrimaryAgentId === "nexus",
    JSON.stringify(agentMemory()),
  );

  return { case: "memory-global", failures, checks, measurements };
}

/* A project pick stays put until a newer choice in that same project wins. */
async function runProjectChoiceMemory(): Promise<LayoutResult> {
  await readyI18n();
  await i18n.changeLanguage("en");
  document.documentElement.lang = "en";
  reset();
  prepareMemoryCatalogs();
  const { failures, checks, measurements, check } = recorder("memory-project");

  await mountMemoryCase("memory-project-a", "/memory/project-a", "default");
  await openAndSelectAgent("Nexus");
  await openAndSelectAgent("Local A");
  check("project-choice-chip", chipText() === "Local A", `label=${chipText()}`);
  check(
    "project-choice-confined-to-owning-project",
    agentMemory().projectMeta["/memory/project-a"]?.primaryAgentId === "local-a" &&
      agentMemory().projectMeta["/memory/project-b"]?.primaryAgentId === undefined,
    JSON.stringify(agentMemory().projectMeta),
  );

  await mountMemoryCase(
    "memory-project-fresh-a",
    "/memory/project-a",
    preferredAgentFor("/memory/project-a"),
  );
  check("fresh-project-composer-keeps-project-agent", chipText() === "Local A", `label=${chipText()}`);

  await mountMemoryCase(
    "memory-project-fresh-b",
    "/memory/project-b",
    preferredAgentFor("/memory/project-b"),
  );
  check("other-project-keeps-global-choice", chipText() === "Nexus", `label=${chipText()}`);

  // The latest explicit choice in the current project wins over its stale pick.
  await mountMemoryCase(
    "memory-project-latest",
    "/memory/project-a",
    preferredAgentFor("/memory/project-a"),
  );
  await openAndSelectAgent("Nexus");
  check("latest-global-choice-wins-in-project", chipText() === "Nexus", `label=${chipText()}`);
  check(
    "latest-choice-clears-stale-project-pick",
    agentMemory().projectMeta["/memory/project-a"]?.primaryAgentId === undefined,
    JSON.stringify(agentMemory().projectMeta),
  );
  reloadAgentMemory();
  check(
    "latest-choice-survives-reload",
    preferredAgentFor("/memory/project-a") === "nexus",
    JSON.stringify(agentMemory()),
  );
  await mountMemoryCase(
    "memory-project-latest-fresh",
    "/memory/project-a",
    preferredAgentFor("/memory/project-a"),
  );
  check("fresh-composer-after-latest-choice", chipText() === "Nexus", `label=${chipText()}`);

  return { case: "memory-project", failures, checks, measurements };
}
/* ---------- session hover card: one rule, one session scope ---------- */

const HOVER_PROJECT_A = "/fixture/hover-a";
const HOVER_PROJECT_B = "/fixture/hover-b";

function hoverSession(
  id: string,
  projectPath: string | undefined,
  agentId: string,
): SessionSummary {
  return {
    id,
    title: id,
    messageCount: 0,
    projectPath,
    agentId,
    mode: "agent",
    thinkingLevel,
    permissionMode: "inherit",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

/**
 * The hover card's Agent tag is the session's stored identity resolved
 * against that session's own catalog: the builtin name is localized, a user
 * definition keeps its own name, and an unanswered id stays explicit.
 */
async function runHoverIdentityCase(): Promise<LayoutResult> {
  await readyI18n();
  const failures: string[] = [];
  const checks: Record<string, boolean> = {};
  const measurements: Measurement[] = [];
  const check = (name: string, ok: boolean, detail: unknown) => {
    checks[name] = ok;
    measurements.push({ check: name, ok, detail: JSON.stringify(detail) });
    if (!ok) failures.push(`${name}: ${JSON.stringify(detail)}`);
  };

  const anchor = document.createElement("div");
  anchor.style.cssText = "position:fixed;left:240px;top:160px;width:120px;height:32px";
  document.body.append(anchor);
  const host = document.createElement("div");
  document.body.append(host);
  const hoverRoot = createRoot(host);
  const render = (session: SessionSummary) => {
    flushSync(() =>
      hoverRoot.render(
        <I18nextProvider i18n={i18n}>
          <SessionHoverCard
            card={{ session, target: anchor, temporary: false, space: "Fixture" }}
            runningSessions={{}}
            pendingPermissions={{}}
            refreshProject={async () => null}
            onOpenSession={async () => {}}
            keepVisible={noop}
            scheduleHide={noop}
            registerDismissGuard={() => noop}
          />
        </I18nextProvider>,
      ),
    );
  };
  const tag = () =>
    document.querySelector(".sidebar-session-hover-card-tag-accent")?.textContent ?? null;

  reset();
  setManualResolution(false);
  resetProjectCatalogs();
  setAgentCatalog([agent("builtin", "default", "Default", "Builtin persona")]);

  await i18n.changeLanguage("en");
  render(hoverSession("hover-builtin-en", HOVER_PROJECT_A, "default"));
  await settle();
  check("builtin-name-en", tag() === "Default", tag());

  await i18n.changeLanguage("zh-CN");
  render(hoverSession("hover-builtin-zh", HOVER_PROJECT_A, "default"));
  await settle();
  check("builtin-name-zh", tag() === "默认", tag());

  // A user file that owns the builtin id keeps the name the user gave it.
  setProjectCatalog(HOVER_PROJECT_A, [
    agent("global", "default", "Nexus", "User-owned persona"),
  ]);
  await i18n.changeLanguage("en");
  render(hoverSession("hover-user-shadow", HOVER_PROJECT_A, "default"));
  await settle();
  check("user-name-wins-over-builtin-id", tag() === "Nexus", tag());

  // The card asks for the session's project; a project-only definition
  // resolves there and never for a session in another project.
  setProjectCatalog(HOVER_PROJECT_B, [
    agent("project", "b-review", "B Reviewer", "Project persona"),
  ]);
  render(hoverSession("hover-project-b", HOVER_PROJECT_B, "b-review"));
  await settle();
  check("project-scope-resolves-own-name", tag() === "B Reviewer", tag());

  // An id answered only in another project resolves nowhere here: the session
  // runs the builtin default, so the tag names it instead of the raw id.
  render(hoverSession("hover-other-project", HOVER_PROJECT_A, "b-review"));
  await settle();
  check("other-project-falls-back-to-builtin", tag() === "Default", tag());

  // Same rule for a custom-looking but unanswered id and for a switched-off row.
  render(hoverSession("hover-missing", HOVER_PROJECT_A, "removed-agent"));
  await settle();
  check("missing-id-shows-builtin", tag() === "Default", tag());
  setProjectCatalog(HOVER_PROJECT_A, [
    agent("builtin", "default", "Default", "Builtin persona"),
    { ...agent("global", "off-duty", "Off duty", "Disabled persona"), enabled: false },
  ]);
  render(hoverSession("hover-disabled", HOVER_PROJECT_A, "off-duty"));
  await settle();
  check("disabled-id-shows-builtin", tag() === "Default", tag());
  // A user definition whose own id is `agent` keeps the name it was given.
  setProjectCatalog(HOVER_PROJECT_A, [
    agent("builtin", "default", "Default", "Builtin persona"),
    agent("global", "agent", "House Agent", "Team persona"),
  ]);
  render(hoverSession("hover-custom-agent", HOVER_PROJECT_A, "agent"));
  await settle();
  check("custom-agent-id-keeps-own-name", tag() === "House Agent", tag());
  setProjectCatalog(HOVER_PROJECT_A, [agent("builtin", "default", "Default", "Builtin persona")]);

  // A late reply for the previous card must not rename the current session.
  setManualResolution(true);
  render(hoverSession("hover-stale-a", HOVER_PROJECT_A, "default"));
  const firstHeld = pendingCatalogRequests();
  render(hoverSession("hover-stale-b", HOVER_PROJECT_B, "b-review"));
  const secondHeld = pendingCatalogRequests();
  check(
    "stale-race-held",
    firstHeld === 1 && secondHeld === 2,
    JSON.stringify({ firstHeld, secondHeld }),
  );
  resolveCatalogRequest(1);
  await settle();
  check("stale-race-current-reply", tag() === "B Reviewer", tag());
  resolveCatalogRequest(0);
  await settle();
  check("stale-race-late-reply-ignored", tag() === "B Reviewer", tag());

  setManualResolution(false);
  resetProjectCatalogs();
  setAgentCatalog([]);
  flushSync(() => hoverRoot.unmount());
  anchor.remove();
  host.remove();
  await i18n.changeLanguage("en");

  return { case: "hover-identity", failures, checks, measurements };
}

/* ---------- composer: the chip and the checked row are one identity ------- */

const identityAgents: PrimaryAgentDefinition[] = [
  agent("builtin", "default", "Default", "Builtin persona"),
  { ...agent("global", "off-duty", "Off duty", "Disabled persona"), enabled: false },
  agent("global", "agent", "House Agent", "Team persona"),
];

function menuRows(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
}

function checkedRows(menu: HTMLElement): HTMLElement[] {
  return menuRows(menu).filter((row) => row.getAttribute("aria-checked") === "true");
}

/**
 * The stored id decides what runs, and the chip and the menu's checked row both
 * name that identity: an id no definition answers shows the localized builtin
 * default, while a user definition whose own id is `agent` keeps its own name.
 */
async function runUnansweredIdentity(): Promise<LayoutResult> {
  await readyI18n();
  await i18n.changeLanguage("zh-CN");
  document.documentElement.lang = "zh-CN";
  reset();
  resetProjectCatalogs();
  setManualResolution(false);
  setAgentCatalog(identityAgents);
  const { failures, checks, measurements, check } = recorder("identity");
  const base: CaseConfig = {
    ...wideCase,
    key: "identity",
    language: "zh-CN",
    agents: identityAgents,
    initialAgentId: "removed-agent",
    longNameId: "agent",
    longDescriptionId: "agent",
    projectPath: "/fixture/identity",
  };

  // A removed definition: the session runs the builtin default and says so.
  renderFixture(base, base.projectPath);
  await settle();
  check("missing-chip-localized-default", chipText() === "默认", `label=${chipText()}`);
  check("missing-chip-no-raw-id", chipText() !== base.initialAgentId, `label=${chipText()}`);

  must<HTMLElement>(".composer-agent-chip").click();
  await settle();
  const missingMenu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(missingMenu);
  const missingChecked = checkedRows(missingMenu);
  check(
    "missing-checks-the-effective-default",
    missingChecked.length === 1 && (missingChecked[0].textContent ?? "").includes("默认"),
    `checked=${missingChecked.length} text=${missingChecked[0]?.textContent ?? ""}`,
  );
  const disabledRowShown = [
    ...missingMenu.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ].some((row) => (row.textContent ?? "").includes("Off duty"));
  check("disabled-row-not-offered", !disabledRowShown, "Off duty row present");
  missingChecked[0]?.click();
  await settle();
  const configured = configurations[configurations.length - 1] ?? {};
  check(
    "missing-selection-persists-the-default-id",
    configurations.length === 1 && configured.agentId === "default",
    JSON.stringify(configurations),
  );
  check("missing-selection-chip-stays-default", chipText() === "默认", `label=${chipText()}`);

  // A switched-off definition resolves exactly like a removed one.
  renderFixture({ ...base, key: "identity-disabled", initialAgentId: "off-duty" }, base.projectPath);
  await settle();
  check("disabled-chip-localized-default", chipText() === "默认", `label=${chipText()}`);
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();
  const disabledMenu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(disabledMenu);
  const disabledChecked = checkedRows(disabledMenu);
  check(
    "disabled-checks-the-effective-default",
    disabledChecked.length === 1 && (disabledChecked[0].textContent ?? "").includes("默认"),
    `checked=${disabledChecked.length} text=${disabledChecked[0]?.textContent ?? ""}`,
  );
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();

  // A user definition that owns the ordinary id `agent` keeps its own name.
  renderFixture({ ...base, key: "identity-custom", initialAgentId: "agent" }, base.projectPath);
  await settle();
  check("custom-agent-chip-keeps-own-name", chipText() === "House Agent", `label=${chipText()}`);
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();
  const customMenu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(customMenu);
  const customChecked = checkedRows(customMenu);
  check(
    "custom-agent-row-checked-by-own-name",
    customChecked.length === 1 && (customChecked[0].textContent ?? "").includes("House Agent"),
    `checked=${customChecked.length} text=${customChecked[0]?.textContent ?? ""}`,
  );
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();

  setAgentCatalog([]);
  await i18n.changeLanguage("en");
  return { case: "identity-composer", failures, checks, measurements };
}

/**
 * A user file that shadows the builtin id and is switched off replaces the
 * catalog's builtin row, so no available definition owns `default` even though
 * every stored id now runs the builtin persona. The chip still names that
 * identity and the menu offers exactly one selectable row for it; an enabled
 * shadow keeps its own row and its own name.
 */
async function runShadowedBuiltinIdentity(): Promise<LayoutResult> {
  await readyI18n();
  await i18n.changeLanguage("zh-CN");
  document.documentElement.lang = "zh-CN";
  reset();
  resetProjectCatalogs();
  setManualResolution(false);
  const { failures, checks, measurements, check } = recorder("identity");
  const projectPath = "/fixture/shadowed-default";

  // A switched-off shadow of `default` plus one ordinary global definition.
  const offShadow: PrimaryAgentDefinition[] = [
    { ...agent("global", "default", "Retired default", "Switched off shadow"), enabled: false },
    agent("global", "planner", "Planner", "Planning persona"),
  ];
  const base: CaseConfig = {
    ...wideCase,
    key: "identity-shadow-off",
    language: "zh-CN",
    agents: offShadow,
    initialAgentId: "default",
    longNameId: "planner",
    longDescriptionId: "planner",
    projectPath,
  };
  setAgentCatalog(offShadow);
  renderFixture(base, projectPath);
  await settle();
  check("shadow-chip-localized-default", chipText() === "默认", `label=${chipText()}`);
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();
  const shadowMenu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(shadowMenu);
  const shadowRows = menuRows(shadowMenu);
  const shadowChecked = checkedRows(shadowMenu);
  check(
    "shadow-checks-the-builtin-fallback",
    shadowChecked.length === 1 &&
      (shadowChecked[0].textContent ?? "").includes("默认") &&
      (shadowChecked[0].textContent ?? "").includes("内置"),
    `checked=${shadowChecked.length} text=${shadowChecked[0]?.textContent ?? ""}`,
  );
  check(
    "shadow-offers-the-fallback-once",
    shadowRows.filter((row) => (row.textContent ?? "").includes("默认")).length === 1,
    `rows=${shadowRows.length}`,
  );
  check(
    "shadow-does-not-offer-the-switched-off-definition",
    shadowRows.every((row) => !(row.textContent ?? "").includes("Retired default")),
    "switched-off row present",
  );
  // Selecting the row the launch already runs keeps the stored id untouched.
  const before = configurations.length;
  shadowChecked[0]?.click();
  await settle();
  check(
    "shadow-selection-keeps-the-stored-id",
    shadowChecked.length === 1 && configurations.length === before && chipText() === "默认",
    `checked=${shadowChecked.length} configured=${configurations.length - before} label=${chipText()}`,
  );

  // A stored id the catalog never had runs the same fallback, and picking that
  // row persists the identity the run resolves.
  renderFixture({ ...base, key: "identity-shadow-missing", initialAgentId: "gone" }, projectPath);
  await settle();
  check("shadow-missing-chip-localized-default", chipText() === "默认", `label=${chipText()}`);
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();
  const missingMenu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(missingMenu);
  const missingChecked = checkedRows(missingMenu);
  check(
    "shadow-missing-checks-the-builtin-fallback",
    missingChecked.length === 1 && (missingChecked[0].textContent ?? "").includes("默认"),
    `checked=${missingChecked.length} text=${missingChecked[0]?.textContent ?? ""}`,
  );
  missingChecked[0]?.click();
  await settle();
  const persisted = configurations[configurations.length - 1] ?? {};
  check(
    "shadow-missing-selection-persists-the-builtin-id",
    configurations.length === before + 1 && persisted.agentId === "default",
    JSON.stringify(configurations),
  );
  check(
    "shadow-missing-selection-chip-stays-default",
    chipText() === "默认",
    `label=${chipText()}`,
  );

  // An enabled shadow of the builtin id is an ordinary definition that owns the
  // row: its own name shows, and no builtin fallback row is added beside it.
  const onShadow: PrimaryAgentDefinition[] = [
    agent("global", "default", "Nexus", "Team default persona"),
    agent("global", "planner", "Planner", "Planning persona"),
  ];
  setAgentCatalog(onShadow);
  renderFixture(
    { ...base, key: "identity-shadow-on", agents: onShadow, initialAgentId: "default" },
    projectPath,
  );
  await settle();
  check("shadow-enabled-chip-keeps-own-name", chipText() === "Nexus", `label=${chipText()}`);
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();
  const onMenu = must<HTMLElement>(".composer-agent-menu");
  await waitForMenuToSettle(onMenu);
  const onRows = menuRows(onMenu);
  const onChecked = checkedRows(onMenu);
  check(
    "shadow-enabled-checks-its-own-row",
    onChecked.length === 1 && (onChecked[0].textContent ?? "").includes("Nexus"),
    `checked=${onChecked.length} text=${onChecked[0]?.textContent ?? ""}`,
  );
  check(
    "shadow-enabled-adds-no-builtin-row",
    onRows.every((row) => !(row.textContent ?? "").includes("默认")),
    `rows=${onRows.map((row) => row.textContent ?? "").join("|")}`,
  );
  must<HTMLElement>(".composer-agent-chip").click();
  await settle();

  setAgentCatalog([]);
  await i18n.changeLanguage("en");
  return { case: "identity-shadowed-default", failures, checks, measurements };
}

declare global {
  var composerAgentLayoutProbe: {
    runLabelBeforeOpen: () => Promise<LayoutResult>;
    runStaleProjectRace: () => Promise<LayoutResult>;
    runCatalogEventRefresh: () => Promise<LayoutResult>;
    runWide: () => Promise<LayoutResult>;
    runNarrow: () => Promise<LayoutResult>;
    runChinese: () => Promise<LayoutResult>;
    runGlobalChoiceMemory: () => Promise<LayoutResult>;
    runProjectChoiceMemory: () => Promise<LayoutResult>;
    runUnansweredIdentity: () => Promise<LayoutResult>;
    runShadowedBuiltinIdentity: () => Promise<LayoutResult>;
    runHoverIdentity: () => Promise<LayoutResult>;
    showLabelCase: () => Promise<{ label: string | null; menuOpen: boolean }>;
    reset: () => void;
    point: (selector: string, index?: number) => { x: number; y: number };
    settle: () => Promise<void>;
    snapshot: () => ReturnType<typeof snapshot>;
    moveStack: (delta: number) => void;
  };
}

globalThis.composerAgentLayoutProbe = {
  runWide: async () => {
    reset();
    return runCase(wideCase);
  },
  runNarrow: async () => {
    reset();
    return runCase(narrowCase);
  },
  runChinese: async () => {
    reset();
    return runCase(chineseCase);
  },
  runLabelBeforeOpen: () => {
    reset();
    return runLabelBeforeOpen();
  },
  runUnansweredIdentity: () => {
    reset();
    return runUnansweredIdentity();
  },
  runShadowedBuiltinIdentity: () => {
    reset();
    return runShadowedBuiltinIdentity();
  },
  runStaleProjectRace: () => {
    reset();
    return runStaleProjectRace();
  },
  runCatalogEventRefresh: () => {
    reset();
    return runCatalogEventRefresh();
  },
  runGlobalChoiceMemory: () => {
    reset();
    return runGlobalChoiceMemory();
  },
  runProjectChoiceMemory: () => {
    reset();
    return runProjectChoiceMemory();
  },
  runHoverIdentity: () => {
    reset();
    return runHoverIdentityCase();
  },
  showLabelCase: async () => {
    reset();
    return showLabelCase();
  },
  reset() {
    reset();
  },
  point,
  settle,
  snapshot,
  moveStack,
};

let ready: Promise<unknown> | null = null;

/** i18next is initialized lazily so the bundle stays an iife without top-level await. */
function readyI18n(): Promise<unknown> {
  ready ??= i18n.init({
    lng: "en",
    resources: {
      en: {
        translation: {
          common: { loading: "Loading agents…" },
          primaryAgent: {
            select: "Primary Agent",
            builtinName: "Default",
            manage: "Manage Agents",
            scopeGlobal: "Global",
            scopeProject: "Project",
            scopeBuiltin: "Builtin",
          },
        },
      },
      "zh-CN": {
        translation: {
          common: { loading: "正在加载智能体…" },
          primaryAgent: {
            select: "主智能体",
            builtinName: "默认",
            manage: "管理智能体",
            scopeGlobal: "全局",
            scopeProject: "项目",
            scopeBuiltin: "内置",
          },
        },
      },
    },
    interpolation: { escapeValue: false },
  });
  return ready;
}

function reset(): void {
  configurations.length = 0;
  toasts.length = 0;
  resetSettingsTabRequests();
}
