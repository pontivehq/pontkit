/**
 * Imports every published entry the way an app does, from the built packages
 * (`npm run build` first). scripts/check-types.mjs compiles this file three
 * times: as an ES module and as CommonJS under moduleResolution node16 and
 * nodenext, and under bundler.
 *
 * A declaration that cannot resolve inside a package does not fail a
 * consumer's build: with skipLibCheck, which most apps set, its exports just
 * turn into `any`. So each import is also asserted not to be `any`.
 */
import { createServerAuth, type Session } from "@pontive/server";
import { createResourceServer, type Principal } from "@pontive/server/resource-server";
import { requireBearer } from "@pontive/server/resource-server/express";
import { principalOf } from "@pontive/server/resource-server/mcp";
import { createAuthorizationClient } from "@pontive/server/authorization";
import { envVarsFor } from "@pontive/server/keyless";
import { Provider as NextProvider } from "@pontive/nextjs";
import { pontiveAuth, type PontiveAuth } from "@pontive/nextjs/server";
import { Provider, useSession } from "@pontive/react";
import PontKit, { isPontElement } from "@pontive/vue";
import { loadWebComponents } from "@pontive/pontkit-loader";
import { viteAuthProxy } from "@pontive/pontkit-loader/proxy";

/** `true` for a typed T; `never`, so the assignment fails, when T is `any`. */
type NotAny<T> = 0 extends 1 & T ? never : true;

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
  NotAny<typeof Provider>,
  NotAny<typeof useSession>,
  NotAny<typeof PontKit>,
  NotAny<typeof isPontElement>,
  NotAny<typeof loadWebComponents>,
  NotAny<typeof viteAuthProxy>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true];
