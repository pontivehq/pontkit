/**
 * Imports every published entry the way an app does, from the built packages
 * (`npm run build` first). scripts/check-types.mjs compiles this file three
 * times: as an ES module and as CommonJS under moduleResolution node16 and
 * nodenext, and under bundler.
 *
 * A declaration that cannot resolve inside a package does not fail a
 * consumer's build: with skipLibCheck, which most apps set, its exports just
 * turn into `any`. So each import is also asserted not to be `any`.
 *
 * The React and Vue element and prop types are core's (@pontive/pontkit-core),
 * which an app never installs: core is loaded from the CDN at runtime. They are
 * asserted to be real elements and types, `pont-*` event details included.
 */
import { createServerAuth, requestApproval, type Session } from "@pontive/server";
import { createResourceServer, permissionStatus, type Principal } from "@pontive/server/resource-server";
import { requireBearer, requirePermission } from "@pontive/server/resource-server/express";
import { getSession, pontiveRoutes, pontiveSession, requireSession } from "@pontive/server/express";
import { approvalToolError, principalOf } from "@pontive/server/resource-server/mcp";
import { ApprovalRequiredError, createAuthorizationClient } from "@pontive/server/authorization";
import { envVarsFor } from "@pontive/server/keyless";
import { AI_PRESETS, MeteredCallRefusedError, type MeteredFetch, type MeteredFetchOptions } from "@pontive/server/ai";
import { toPrisma, ResourceFilterError as PrismaFilterError, type PrismaFilter } from "@pontive/server/prisma";
import { toDrizzle, type DrizzleFilter, type ToDrizzleOptions } from "@pontive/server/drizzle";
import { toTypeOrm, type ToTypeOrmOptions, type TypeOrmFilter } from "@pontive/server/typeorm";
import {
  actorLimitReached,
  ConsumeBusyError,
  CustomerUnresolvedError,
  Pontive as RootPontive,
  type EntitlementConsumption,
} from "@pontive/server";
import {
  ActorLimitNotAllowedError,
  Pontive,
  ResourceFilter,
  ResourceFilterError,
  type ActorLimit,
  type SqlFragments,
  type User,
} from "@pontive/server/management";
import { PontiveProvider as NextProvider, ServerPropsProvider } from "@pontive/nextjs";
import { pontiveAuth, type PontiveAuth } from "@pontive/nextjs/server";
import {
  PontiveProvider,
  Signin,
  useSession,
  type AccountClient,
  type AccountMenuProps,
  type AuthState,
  type FlowWidgetProps,
  type PontEvent,
  type PontProviderElement,
  type PontSigninElement,
  type ProviderInputProps,
  type ProviderSdk,
} from "@pontive/react";
import {
  createPontive,
  isPontElement,
  PontiveProvider as VuePontiveProvider,
  requireAuth,
  Signin as VueSignin,
  useAuth,
} from "@pontive/vue";
import type { GlobalComponents } from "vue";
import { loadWebComponents } from "@pontive/pontkit-loader";
import { viteAuthProxy } from "@pontive/pontkit-loader/proxy";
import { pontive } from "@pontive/pontkit-loader/vite";

/**
 * Only `any` is assignable to a unique symbol: `any` itself, and the `any`
 * TypeScript gives an import it could not resolve. (`0 extends 1 & T` tells
 * the first apart, not the second.)
 */
declare const nothing: unique symbol;

/** `true` for a typed T; `never`, so the assignment fails, when T is `any`. */
type NotAny<T> = [T] extends [typeof nothing] ? never : true;

/**
 * `true` when T is a real custom element: not `any`, and an HTMLElement. The
 * element and prop types of @pontive/react and @pontive/vue come from
 * @pontive/pontkit-core, which an app never installs.
 */
type IsElement<T> = [T] extends [typeof nothing] ? never : T extends HTMLElement ? true : never;

/** `true` when A and B are the same type and neither is `any`. */
type Same<A, B> = [A | B] extends [typeof nothing]
  ? never
  : [A] extends [typeof nothing]
    ? never
    : [B] extends [typeof nothing]
      ? never
      : [A] extends [B]
        ? [B] extends [A]
          ? true
          : never
        : never;

/** The element a Vue template resolves a `pont-*` tag to. */
type VueElement<K extends keyof GlobalComponents> = GlobalComponents[K] extends abstract new (
  ...args: never[]
) => infer E
  ? E
  : never;

export const typed: [
  NotAny<typeof createServerAuth>,
  NotAny<Session>,
  NotAny<typeof createResourceServer>,
  NotAny<Principal>,
  NotAny<typeof requireBearer>,
  NotAny<typeof principalOf>,
  NotAny<typeof createAuthorizationClient>,
  NotAny<typeof envVarsFor>,
  NotAny<typeof NextProvider>,
  NotAny<typeof pontiveAuth>,
  NotAny<PontiveAuth>,
  NotAny<typeof PontiveProvider>,
  NotAny<typeof useSession>,
  NotAny<typeof createPontive>,
  NotAny<ReturnType<typeof useAuth>["user"]>,
  NotAny<typeof requireAuth>,
  NotAny<typeof VuePontiveProvider>,
  NotAny<typeof VueSignin>,
  NotAny<typeof isPontElement>,
  NotAny<typeof loadWebComponents>,
  NotAny<typeof viteAuthProxy>,
  NotAny<typeof pontive>,
  NotAny<ReturnType<typeof pontive>>,
  NotAny<typeof pontiveRoutes>,
  NotAny<typeof pontiveSession>,
  NotAny<ReturnType<typeof getSession>>,
  NotAny<typeof requireSession>,
  NotAny<PontiveAuth["Provider"]>,
  NotAny<typeof ServerPropsProvider>,
  NotAny<typeof Pontive>,
  NotAny<typeof RootPontive>,
  NotAny<User>,
  NotAny<Awaited<ReturnType<Pontive["users"]["get"]>>>,
  NotAny<typeof requestApproval>,
  NotAny<typeof permissionStatus>,
  NotAny<typeof requirePermission>,
  NotAny<typeof approvalToolError>,
  NotAny<ApprovalRequiredError>,
  NotAny<Principal["thirdPartyClient"]>,
  NotAny<Awaited<ReturnType<ReturnType<Pontive["usage"]["fromToken"]>["track"]>>>,
  NotAny<Awaited<ReturnType<ReturnType<Pontive["entitlements"]["fromToken"]>["consume"]>>>,
  NotAny<CustomerUnresolvedError>,
  NotAny<ConsumeBusyError>,
  NotAny<ActorLimitNotAllowedError>,
  NotAny<ActorLimit>,
  NotAny<typeof actorLimitReached>,
  NotAny<EntitlementConsumption>,
  NotAny<MeteredCallRefusedError>,
  NotAny<MeteredFetchOptions>,
  NotAny<typeof AI_PRESETS>,
  Same<ReturnType<ReturnType<Pontive["ai"]["fromToken"]>["fetch"]>, MeteredFetch>,
  Same<Awaited<ReturnType<Pontive["authz"]["filter"]>>, ResourceFilter>,
  Same<ReturnType<ResourceFilter["toSql"]>, SqlFragments>,
  NotAny<ResourceFilterError>,
  NotAny<typeof toPrisma>,
  Same<PrismaFilter<"canUpdate">["flags"], (row: object) => { canUpdate: boolean }>,
  Same<PrismaFilterError, ResourceFilterError>,
  NotAny<typeof toDrizzle>,
  NotAny<DrizzleFilter["where"]>,
  NotAny<NonNullable<ToDrizzleOptions["columns"]["id"]>>,
  NotAny<typeof toTypeOrm>,
  NotAny<ToTypeOrmOptions["dataSource"]>,
  Same<TypeOrmFilter<"can_update">["select"], { can_update: string }>,
] = [
  true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true,
  true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true,
  true, true, true, true, true, true, true, true, true, true, true,
  true, true, true, true, true, true, true, true, true,
  true, true, true, true,
];

export const elements: [
  IsElement<PontProviderElement>,
  IsElement<PontSigninElement>,
  NotAny<typeof Signin>,
  NotAny<NonNullable<FlowWidgetProps["client"]>>,
  NotAny<NonNullable<FlowWidgetProps["branding"]>>,
  NotAny<NonNullable<ProviderInputProps["config"]>>,
  NotAny<AccountClient>,
  NotAny<NonNullable<AccountMenuProps["items"]>[number]>,
  NotAny<AuthState>,
  NotAny<ProviderSdk>,
  Same<PontEvent<"pont-auth-changed">["detail"], AuthState>,
  IsElement<VueElement<"pont-provider">>,
  IsElement<VueElement<"pont-signin">>,
  IsElement<VueElement<"pont-member-management">>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true];

/** A ref to a wrapper is the element, with its own properties. */
export function signinRef(element: PontSigninElement): HTMLElement {
  return element;
}

/** On `actor_limit_reached` a decision's `limit` is the actor limit that refused; otherwise the feature's. */
export function refusedBy(decision: EntitlementConsumption): string | undefined {
  return decision.reason === "actor_limit_reached" ? decision.limit.actor_limit_id : decision.limit?.meter_id;
}

/** The resource server's principal is what `fromToken` takes. */
export function usageFromToken(pontive: Pontive, principal: Principal) {
  return [pontive.usage.fromToken(principal), pontive.entitlements.fromToken(principal, { customerId: "cus_1" })];
}
