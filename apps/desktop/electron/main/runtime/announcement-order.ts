/**
 * Thin re-export: the announcement allocator's single implementation lives in
 * `@pi-desktop/shared` (`packages/shared/src/announcement-order.ts`), including
 * the single-writer invariant it is built on. Electron main keeps using the
 * one process-local `announcementAllocator` singleton from there; the headless
 * host-runtime instantiates the same implementation in its own process. This
 * module path is kept so existing Electron imports (and tests that load it
 * directly) keep resolving to that one implementation.
 */
export { createAnnouncementAllocator, announcementAllocator } from "@pi-desktop/shared";
export type { AnnouncementAllocator } from "@pi-desktop/shared";
