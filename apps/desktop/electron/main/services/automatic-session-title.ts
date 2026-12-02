import type { AppSettings } from "@pi-desktop/shared";
import type { Logger } from "../logger";
import type { OneShotCompletionInput } from "./one-shot-completion-service";

export const MAX_TITLE_PROMPT_CHARS = 4_000;
export const MAX_GENERATED_TITLE_CHARS = 72;
const TITLE_TIMEOUT_MS = 12_000;

const TITLE_SYSTEM_PROMPT = [
  "Create a recognizable sidebar topic label for the user's first request.",
  "Write it in the same language as the user: typically 6–14 Chinese characters, 3–6 English words, or comparable brevity in other languages.",
  "Preserve the core subject, intent, and distinctive technical names without deleting essential specificity.",
  "Remove polite preambles, background, repeated information, and procedural detail.",
  "Return only a short title and nothing else: no explanations, quotation marks, or prefixes.",
  "",
  "Examples:",
  "User: 请优化自动话题命名的提示词，现在太宽泛，还重复背景信息",
  "Title: 自动话题命名优化",
  "User: 登录失败，帮我看看原因",
  "Title: 修复登录失败",
  "User: The automatic title prompt is too broad and repeats background",
  "Title: Optimize auto topic naming",
  "User: Fix the login failure I keep seeing",
  "Title: Fix login failure",
].join("\n");

export function cleanGeneratedSessionTitle(value: string): string | null {
  const cleaned = value.replace(/^\s*```[^\n]*\n?/u, "").replace(/\n?```\s*$/u, "")
    .replace(/^\s*(?:title|session title)\s*:\s*/iu, "").replace(/[\r\n]+/gu, " ")
    .replace(/\s+/gu, " ").replace(/^["'“”‘’`]+|["'“”‘’`]+$/gu, "").trim();
  const title = [...cleaned].slice(0, MAX_GENERATED_TITLE_CHARS).join("").trim();
  return title || null;
}

export function createAutomaticSessionTitleService(dependencies: {
  getSettings: () => Promise<AppSettings | null>;
  complete: (input: OneShotCompletionInput) => Promise<{ text: string }>;
  logger: Pick<Logger, "app">;
  setAutomaticTitle: (input: { id: string; expectedTitle: string; title: string }) => Promise<{ updated: boolean }>;
}) {
  const active = new Set<string>();
  return async function generate(input: { sessionId: string; prompt: string; expectedTitle: string; source?: string }): Promise<void> {
    if (!input.sessionId || input.source === "remote" || input.source === "pi-native" || active.has(input.sessionId)) return;
    const prompt = input.prompt.slice(0, MAX_TITLE_PROMPT_CHARS).trim();
    if (!prompt) return;
    const settings = await dependencies.getSettings();
    const providerId = settings?.fastModelProviderId ?? undefined;
    const modelId = settings?.fastModelId ?? undefined;
    if (!providerId || !modelId || active.has(input.sessionId)) return;
    active.add(input.sessionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
    try {
      const result = await dependencies.complete({
        sessionId: `title:${input.sessionId}`, providerId, modelId,
        context: {
          systemPrompt: TITLE_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        },
        thinkingLevel: "off", signal: controller.signal,
      });
      const title = cleanGeneratedSessionTitle(result.text);
      if (!title || controller.signal.aborted) return;
      await dependencies.setAutomaticTitle({ id: input.sessionId, expectedTitle: input.expectedTitle, title });
    } catch (error) {
      dependencies.logger.app("session", "warn", "automatic session title generation failed", {
        sessionId: input.sessionId,
        code: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240),
      });
    } finally {
      clearTimeout(timer);
      active.delete(input.sessionId);
    }
  };
}
