/**
 * The Pontive platform API client: `new PontivePlatform({ workspaceKey })`
 * (pontive-spec 48). Exported from `@pontive/server`. Server-side only.
 */
export { PLATFORM_URL, PontivePlatform, type PontivePlatformOptions } from "./client";
/** The refusals of a project's upgrade to b2b, `platform.projects.upgrade`. */
export { OrganizationLimitExceededError, PreviewStaleError, TenancyModeB2BError } from "../management/errors";
export type * as PlatformTypes from "./generated/types";
