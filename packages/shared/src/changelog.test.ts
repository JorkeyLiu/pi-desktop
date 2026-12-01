import { describe, expect, it } from "vitest";
import {
  CHANGELOG,
  formatChangelogNotes,
  getChangelogEntry,
  normalizeChangelogVersion,
} from "./changelog.js";
import { loadChangelogCatalog } from "./changelog-loader.js";

const STABLE_FROM = "0.1.1";

describe("changelog catalog", () => {
  it("ships English and Simplified Chinese notes with aligned versions", () => {
    expect(Object.keys(CHANGELOG)).toEqual(["en", "zh-CN"]);
    const en = CHANGELOG.en;
    const zh = CHANGELOG["zh-CN"];
    expect(zh.map((e) => e.version)).toEqual(en.map((e) => e.version));
    for (let i = 0; i < en.length; i += 1) {
      expect(zh[i]?.highlights.length).toBe(en[i]?.highlights.length);
      expect(en[i]?.highlights.length).toBeGreaterThan(0);
    }
  });

  it("lists stable releases from 0.1.1 newest-first without pre-releases", () => {
    const versions = CHANGELOG.en.map((e) => e.version);
    expect(versions[0]).toBe("0.21.0");
    expect(versions.at(-1)).toBe(STABLE_FROM);
    // 0.11.1 is intentionally absent: that tag was pushed before the release
    // branch was complete, and 0.11.2 is the tag that actually ships its
    // highlights. The in-app changelog lists shipped releases, not tags.
    // 0.20.0 has a tag but no published Release; its highlights are carried by
    // 0.20.1, the first published release on the 0.20 line. 0.21.0 is the
    // in-development entry: it has no date until that release ships.
    expect(versions).toEqual([
      "0.21.0",
      "0.20.1",
      "0.19.1",
      "0.19.0",
      "0.18.0",
      "0.17.0",
      "0.16.1",
      "0.16.0",
      "0.15.10",
      "0.15.9",
      "0.15.6",
      "0.15.5",
      "0.15.2",
      "0.15.1",
      "0.15.0",
      "0.14.9",
      "0.14.8",
      "0.14.6",
      "0.14.5",
      "0.14.4",
      "0.14.3",
      "0.14.2",
      "0.14.1",
      "0.14.0",
      "0.13.11",
      "0.13.10",
      "0.13.9",
      "0.13.8",
      "0.13.7",
      "0.13.6",
      "0.13.5",
      "0.13.4",
      "0.13.3",
      "0.13.2",
      "0.13.1",
      "0.13.0",
      "0.12.4",
      "0.12.3",
      "0.12.2",
      "0.12.1",
      "0.12.0",
      "0.11.4",
      "0.11.3",
      "0.11.2",
      "0.11.0",
      "0.10.9",
      "0.10.8",
      "0.10.7",
      "0.10.6",
      "0.10.5",
      "0.10.4",
      "0.10.3",
      "0.10.2",
      "0.10.1",
      "0.10.0",
      "0.9.1",
      "0.9.0",
      "0.8.1",
      "0.8.0",
      "0.7.0",
      "0.6.0",
      "0.5.11",
      "0.5.10",
      "0.5.9",
      "0.5.8",
      "0.5.7",
      "0.5.6",
      "0.5.5",
      "0.5.4",
      "0.5.0",
      "0.4.3",
      "0.4.2",
      "0.4.1",
      "0.4.0",
      "0.3.0",
      "0.2.11",
      "0.2.10",
      "0.2.8",
      "0.2.7",
      "0.2.6",
      "0.2.5",
      "0.2.4",
      "0.2.3",
      "0.2.2",
      "0.2.1",
      "0.2.0",
      "0.1.1",
    ]);
    for (const version of versions) {
      expect(version).not.toMatch(/-/);
    }
  });

  it("normalizes versions", () => {
    expect(normalizeChangelogVersion(" v0.2.7 ")).toBe("0.2.7");
    expect(normalizeChangelogVersion("V0.2.7")).toBe("0.2.7");
    expect(normalizeChangelogVersion(null)).toBe("");
  });

  it("looks up and formats notes with English fallback", () => {
    const entry = getChangelogEntry("v0.1.1", "en");
    expect(entry?.version).toBe("0.1.1");
    const notes = formatChangelogNotes("0.2.7", "en");
    expect(notes).toMatch(/^• /);
    expect(notes?.split("\n").length).toBe(
      getChangelogEntry("0.2.7", "en")?.highlights.length,
    );
    expect(formatChangelogNotes("9.9.9", "en")).toBeUndefined();
    expect(formatChangelogNotes("0.2.0-rc.6", "en")).toBeUndefined();

    const localized = formatChangelogNotes("0.2.7", "zh-CN");
    expect(localized?.split("\n").length).toBe(
      getChangelogEntry("0.2.7", "zh-CN")?.highlights.length,
    );
    expect(localized).not.toBe(notes);
  });

  it("loads and caches the catalog for a shipped locale", async () => {
    const catalog = await loadChangelogCatalog("zh-CN");

    expect(catalog).toBe(CHANGELOG["zh-CN"]);
    expect(await loadChangelogCatalog("zh-CN")).toBe(catalog);
  });
});
