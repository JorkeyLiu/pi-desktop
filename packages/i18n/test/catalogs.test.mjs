import assert from "node:assert/strict";
import { test } from "vitest";
import {
  catalogs,
  en,
  flattenCatalog,
  isAppLocale,
  listedLocales,
  resolveAppLanguage,
  resolveAppLanguageSetting,
  resolveLocale,
  supportedLocales,
  zhCN,
} from "../src/index.ts";

function placeholders(value) {
  return [...value.matchAll(/{{\s*([^},\s]+)[^}]*}}|{([A-Za-z_][A-Za-z0-9_]*)}/g)]
    .map((match) => match[1] ?? match[2])
    .sort();
}

const english = flattenCatalog(en);

test("offline storage maintenance has localized progress and recovery copy before renderer startup", () => {
  const fields = ["progressTitle", "progressHint", "failedTitle", "failedHint", "continueOriginal", "unavailableHint"];
  const stages = ["scanning", "copying", "verifying", "relocating", "cleaning", "complete", "failed"];
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const copy = catalog.settings.storage;
    for (const field of fields) {
      assert.equal(typeof copy[field], "string", `${locale}: ${field}`);
      assert.ok(copy[field].trim(), `${locale}: ${field} must not be blank`);
    }
    assert.deepEqual(Object.keys(copy.stages).sort(), [...stages].sort(), locale);
    for (const stage of stages) assert.ok(copy.stages[stage].trim(), `${locale}: ${stage}`);
    if (locale !== "en") {
      assert.notEqual(copy.progressTitle, en.settings.storage.progressTitle, locale);
      assert.notEqual(copy.failedHint, en.settings.storage.failedHint, locale);
      assert.notEqual(copy.unavailableHint, en.settings.storage.unavailableHint, locale);
    }
  }
});

test("every shipped catalog matches English keys and interpolation variables", () => {
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    assert.deepEqual(Object.keys(flat).sort(), Object.keys(english).sort(), id);
    for (const key of Object.keys(english)) {
      assert.deepEqual(placeholders(flat[key]), placeholders(english[key]), `${id} ${key}`);
    }
  }
});

test("tool row identity labels are present and localized in every shipped catalog", () => {
  const keys = [
    "chat.toolIdentityRead", "chat.toolIdentityList", "chat.toolIdentitySearch",
    "chat.toolIdentityWrite", "chat.toolIdentityEdit", "chat.toolIdentityRun",
    "chat.toolIdentityFetch", "chat.toolIdentityFork", "chat.toolIdentityTask",
    "chat.toolIdentityTaskWait", "chat.toolIdentityTaskList", "chat.toolIdentityTaskStop",
    "chat.toolIdentityTodo", "chat.toolIdentitySkill", "chat.toolIdentityToolSearch",
    "chat.toolIdentityMode", "chat.toolIdentityContext", "chat.toolIdentityBrowser",
    "chat.toolIdentityImage", "chat.toolIdentitySchedule",
    "chat.toolIdentitySubagentHandoff",
  ];
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of keys) {
      assert.ok(flat[key]?.trim(), `${id}: ${key}`);
      if (id !== "en") assert.notEqual(flat[key], english[key], `${id}: ${key}`);
    }
  }
});

test("Live Voice preparation and call recovery copy is localized in every shipped catalog", () => {
  const keys = [
    "prepareCall", "details", "workOptions", "allowWork", "noWorkSession",
    "playbackBlocked", "playbackFailed", "mediaReleaseUnconfirmed",
    "callActionFailed", "workNotConnected", "transcript", "transcriptEmpty",
    "userSpeaking", "assistantSpeaking", "muted", "resumePlayback",
    "selectWorkSession", "shareContext", "contextShared",
    "contextNotShared", "createWorkSession", "viewWorkSession", "enableDetail",
    "microphoneDenied", "microphoneUnavailable", "microphoneBusy",
    "phase.connecting", "phase.closing",
  ].map((key) => `liveVoice.${key}`);

  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of keys) {
      assert.equal(typeof flat[key], "string", `${id} ${key}`);
      assert.notEqual(flat[key].trim(), "", `${id} ${key}`);
      if (id !== "en") assert.notEqual(flat[key], english[key], `${id} ${key} must not fall back to English`);
    }
  }

  assert.match(english["liveVoice.enableDetail"], /current Composer session as the default work target/);
  assert.match(english["liveVoice.enableDetail"], /switch sessions by voice/);
});

test("canonical thinking levels are not translated catalog entries", () => {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const effortKeys = [
    "chat.effortOff",
    "chat.effortMinimal",
    "chat.effortLow",
    "chat.effortMid",
    "chat.effortHigh",
    "chat.effortXhigh",
    "chat.effortMax",
  ];

  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const level of levels) {
      assert.equal(flat[`thinkingLevel.${level}`], undefined, `${id} ${level}`);
    }
    for (const key of effortKeys) {
      assert.equal(flat[key], undefined, `${id} ${key}`);
    }
  }
});

test("settings subagent empty-state copy uses a non-conflicting key", () => {
  const chinese = flattenCatalog(zhCN);

  assert.equal(english["settings.subagentsEmpty"], "No subagents of your own yet");
  assert.equal(chinese["settings.subagentsEmpty"], "还没有你自己的子智能体");
  assert.equal(typeof english["settings.subagents"], "string");
  assert.equal(typeof english["extensions.subagents.empty"], "string");
});

test("creation-phase delegation copy is catalog-backed", () => {
  assert.equal(english["chat.subagentCreating"], "Starting subagent…");
  assert.equal(
    flattenCatalog(zhCN)["chat.subagentCreating"],
    "正在创建子智能体…",
  );
  for (const [id, catalog] of Object.entries(catalogs)) {
    assert.equal(
      typeof flattenCatalog(catalog)["chat.subagentCreating"],
      "string",
      id,
    );
  }
});

test("the no-instance reason is localized in every shipped catalog", () => {
  // Every instantiated settled child continues, so the only reason a settled
  // composer stays read-only is a delegation with no backend instance (a
  // denied never-started call, or a tab whose Task chain is missing). The
  // retired stopped/aborted/no-history keys are gone from every locale by the
  // key-parity check above; this locks the replacement copy in each language.
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    assert.equal(typeof flat["panel.subagentNoInstance"], "string", id);
    assert.ok(flat["panel.subagentNoInstance"].trim(), id);
    if (id !== "en") {
      assert.notEqual(
        flat["panel.subagentNoInstance"],
        english["panel.subagentNoInstance"],
        `${id} must not fall back to English`,
      );
    }
  }
});

test("settings rail labels stay concise and parallel across locales", () => {
  const chinese = flattenCatalog(zhCN);
  const keys = [
    "general",
    "chat",
    "instructions",
    "models",
    "skills",
    "mcp",
    "subagents",
    "projects",
    "info",
  ].map((key) => `settings.nav.${key}`);

  assert.deepEqual(
    keys.map((key) => english[key]),
    [
      "General",
      "Chat",
      "Instructions",
      "Models",
      "Skills",
      "MCP",
      "Subagents",
      "Projects",
      "Info",
    ],
  );
  assert.deepEqual(
    keys.map((key) => chinese[key]),
    [
      "常规",
      "对话",
      "指令",
      "模型",
      "技能",
      "MCP",
      "子智能体",
      "项目",
      "信息",
    ],
  );
  assert.equal(english["settings.nav.import"], undefined);
  assert.equal(chinese["settings.nav.import"], undefined);
  assert.equal(english["settings.import"], undefined);
  assert.equal(chinese["settings.import"], undefined);
  // The retired "AI" rail label, its shortcuts row, and the standalone voice
  // page title are gone; voice and shortcuts now render inside General.
  for (const key of [
    "settings.nav.ai",
    "settings.nav.shortcuts",
    "settings.nav.voice",
    "settings.ai",
    "settings.shortcuts",
  ]) {
    assert.equal(english[key], undefined, key);
    assert.equal(chinese[key], undefined, key);
  }
  assert.equal(english["settings.nav.chat"], "Chat");
  assert.equal(chinese["settings.nav.chat"], "对话");
  assert.equal(english["settings.chat"], "Chat");
  assert.equal(chinese["settings.chat"], "对话");
  assert.equal(english["settings.groupPreferences"], "Preferences");
  assert.equal(chinese["settings.groupPreferences"], "偏好");
  assert.equal(english["settings.groupSystem"], "System");
  assert.equal(chinese["settings.groupSystem"], "系统");
});

test("import, project, and temporary-session copy is catalog-backed", () => {
  for (const key of [
    "nav.temporarySessions",
    "nav.newTemporarySession",
    "settings.importGroupByPath",
    "settings.importNoProject",
    "settings.importSourceClaudeCode",
    "project.selectProject",
    "project.openActions",
    "project.sessions",
  ]) {
    assert.equal(typeof english[key], "string", key);
    assert.notEqual(english[key], "");
  }
});

test("locale resolution folds every tag into the shipped pair", () => {
  // Chinese in any script or region reads Simplified Chinese.
  assert.equal(resolveLocale("zh-CN"), "zh-CN");
  assert.equal(resolveLocale("zh-TW"), "zh-CN");
  assert.equal(resolveLocale("zh-Hant"), "zh-CN");
  assert.equal(resolveLocale("zh_Hant_TW"), "zh-CN");
  assert.equal(resolveLocale("zh-HK"), "zh-CN");
  assert.equal(resolveLocale("zh-MO"), "zh-CN");
  assert.equal(resolveLocale("zh"), "zh-CN");
  // Every other language reads English.
  assert.equal(resolveLocale("en"), "en");
  assert.equal(resolveLocale("en-US"), "en");
  assert.equal(resolveLocale("tr"), "en");
  assert.equal(resolveLocale("tr-TR"), "en");
  assert.equal(resolveLocale("es-MX"), "en");
  assert.equal(resolveLocale("fr-CA"), "en");
  assert.equal(resolveLocale("de-DE"), "en");
  assert.equal(resolveLocale("ko-KR"), "en");
  assert.equal(resolveLocale("pt-BR"), "en");
  assert.equal(resolveLocale("ja-JP"), "en");
  assert.equal(resolveLocale(""), "en");
  assert.equal(resolveLocale(), "en");
});

test("a stored language setting keeps its reading whatever the OS locale is", () => {
  // A shipped choice is itself.
  assert.equal(resolveAppLanguage("en", "zh-CN"), "en");
  assert.equal(resolveAppLanguage("zh-CN", "en-US"), "zh-CN");
  // Traditional Chinese reads Simplified Chinese, not the OS locale.
  assert.equal(resolveAppLanguage("zh-TW", "en-US"), "zh-CN");
  assert.equal(resolveAppLanguage("zh-Hant", "en-US"), "zh-CN");
  // A language the shell stopped shipping reads English, not the OS locale.
  assert.equal(resolveAppLanguage("tr", "zh-CN"), "en");
  assert.equal(resolveAppLanguage("de", "zh-CN"), "en");
  assert.equal(resolveAppLanguage("pt-BR", "zh-CN"), "en");
  assert.equal(resolveAppLanguage("ko-KR", "zh-CN"), "en");
  // auto, absent, and values the shell never wrote follow the OS locale.
  assert.equal(resolveAppLanguage("auto", "zh-Hant-TW"), "zh-CN");
  assert.equal(resolveAppLanguage(undefined, "de-DE"), "en");
  assert.equal(resolveAppLanguage(null, "zh-CN"), "zh-CN");
  assert.equal(resolveAppLanguage("xx-YY", "zh-CN"), "zh-CN");
});

test("the settings picker selection is always a value the registry can resolve", () => {
  assert.equal(resolveAppLanguageSetting("en"), "en");
  assert.equal(resolveAppLanguageSetting("zh-CN"), "zh-CN");
  assert.equal(resolveAppLanguageSetting("zh-TW"), "zh-CN");
  assert.equal(resolveAppLanguageSetting("zh-Hant"), "zh-CN");
  assert.equal(resolveAppLanguageSetting("tr"), "en");
  assert.equal(resolveAppLanguageSetting("auto"), "auto");
  assert.equal(resolveAppLanguageSetting(undefined), "auto");
  assert.equal(resolveAppLanguageSetting(""), "auto");
  assert.equal(resolveAppLanguageSetting("xx-YY"), "auto");
  for (const stored of ["en", "zh-CN", "zh-TW", "tr", "auto", "", "xx-YY"]) {
    const selected = resolveAppLanguageSetting(stored);
    assert.ok(selected === "auto" || isAppLocale(selected), stored);
  }
});

test("the locale registry ships English and Simplified Chinese only", () => {
  assert.deepEqual(
    supportedLocales.map((locale) => locale.id),
    ["en", "zh-CN"],
  );
  assert.deepEqual(
    listedLocales().map((locale) => locale.id),
    ["en", "zh-CN"],
  );
  assert.deepEqual(Object.keys(catalogs).sort(), ["en", "zh-CN"]);
  assert.equal(localeInfoNative("en"), "English");
  assert.equal(localeInfoNative("zh-CN"), "简体中文");
  const chinese = flattenCatalog(zhCN);
  assert.equal(chinese["settings.language"], "语言");
  assert.equal(chinese["settings.languageAuto"], "跟随系统");
  assert.equal(chinese["nav.projects"], "项目");
  assert.equal(chinese["nav.temporarySessions"], "临时对话");
  assert.notEqual(chinese["app.tagline"], english["app.tagline"]);
});

function localeInfoNative(id) {
  return supportedLocales.find((locale) => locale.id === id)?.nativeName;
}

test("inline review cards expose localized accessible labels", () => {
  const chinese = flattenCatalog(zhCN);

  assert.equal(
    english["chat.reviewChangeShow"],
    "Show {{status}} changes for {{path}} ({{additions}} additions, {{deletions}} deletions)",
  );
  assert.equal(
    english["chat.reviewChangeHide"],
    "Hide {{status}} changes for {{path}} ({{additions}} additions, {{deletions}} deletions)",
  );
  assert.equal(
    chinese["chat.reviewChangeShow"],
    "显示 {{path}} 的{{status}}改动（新增 {{additions}} 行，删除 {{deletions}} 行）",
  );
  assert.equal(
    chinese["chat.reviewChangeHide"],
    "隐藏 {{path}} 的{{status}}改动（新增 {{additions}} 行，删除 {{deletions}} 行）",
  );
  assert.equal(
    english["chat.reviewChangeCounts"],
    "{{additions}} additions, {{deletions}} deletions",
  );
  assert.equal(
    chinese["chat.reviewChangeCounts"],
    "新增 {{additions}} 行，删除 {{deletions}} 行",
  );
  assert.equal(english["panel.review.filesChanged_one"], "1 file changed");
  assert.equal(
    english["panel.review.filesChanged_other"],
    "{{count}} files changed",
  );
  assert.equal(english["panel.review.changes_one"], "1 recorded change");
  assert.equal(
    chinese["panel.review.rollbackConflict"],
    "该文件在此消息之后又发生了变化，已跳过回退。",
  );
});

test("primary Agent definition notices describe adopted files instead of skipped ones", () => {
  const keys = ["primaryAgent.diagnosticsNote", "primaryAgent.diagnosticsNote_other"];
  for (const [id, catalog] of Object.entries(catalogs)) {
    const flat = flattenCatalog(catalog);
    for (const key of keys) {
      assert.equal(typeof flat[key], "string", `${id}: ${key}`);
      assert.ok(flat[key].includes("{{count}}"), `${id}: ${key} must interpolate the count`);
      assert.doesNotMatch(flat[key], /skip/i, `${id}: ${key} must not claim files were skipped`);
    }
  }

  assert.equal(english["primaryAgent.diagnosticsNote"], "{{count}} agent definition notice");
  assert.equal(
    english["primaryAgent.diagnosticsNote_other"],
    "{{count}} agent definition notices; review the listed files",
  );

  const chinese = flattenCatalog(zhCN);
  assert.equal(chinese["primaryAgent.diagnosticsNote"], "{{count}} 条智能体定义提示");
  assert.equal(
    chinese["primaryAgent.diagnosticsNote_other"],
    "{{count}} 条智能体定义提示，请查看列出的文件",
  );
  for (const key of keys) {
    assert.match(chinese[key], /提示/);
    assert.doesNotMatch(chinese[key], /跳过/);
  }
});
