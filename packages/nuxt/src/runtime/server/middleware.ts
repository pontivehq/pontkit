import { createServerAuth, type ServerAuth } from "@pontive/server";
import { defineEventHandler, useRuntimeConfig } from "nuxt/server";
import { serverAuthConfig, type PontiveRuntimeConfig } from "./config";
import { handleRequest, type RequestEventLike } from "./handle";

/** One per server process: it holds the runtime config cache and the refreshes in flight. */
let auth: ServerAuth | undefined;

function serverAuth(): ServerAuth {
  auth ??= createServerAuth(serverAuthConfig((useRuntimeConfig() as { pontive?: PontiveRuntimeConfig }).pontive));
  return auth;
}

export default defineEventHandler((event) => handleRequest(serverAuth(), event as unknown as RequestEventLike));
