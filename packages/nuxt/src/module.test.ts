import * as vue from "@pontive/vue";
import { describe, expect, it } from "vitest";
import { COMPONENTS, COMPOSABLES } from "./module";
import { serverAuthConfig } from "./runtime/server/config";

describe("the module", () => {
  it("registers only what @pontive/vue exports", () => {
    for (const name of [...COMPONENTS, ...COMPOSABLES]) expect(vue, name).toHaveProperty(name);
  });

  it("registers every widget @pontive/vue wraps", () => {
    const widgets = vue.PONT_ELEMENTS.filter((tag) => !["pont-provider", "pont-signed-in", "pont-signed-out"].includes(tag)).map((tag) =>
      tag
        .slice("pont-".length)
        .split("-")
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join(""),
    );
    expect(COMPONENTS).toEqual(expect.arrayContaining(widgets));
  });
});

describe("serverAuthConfig", () => {
  it("leaves what is empty to the PONTIVE_* variables", () => {
    expect(serverAuthConfig({ issuer: "", clientId: " ", basePath: "/api/auth", api: { resource: "", scopes: [] } }, {})).toEqual({
      basePath: "/api/auth",
    });
  });

  it("signs in for PONTIVE_API_IDENTIFIER's API when the config names none", () => {
    expect(serverAuthConfig({ api: { resource: "", scopes: ["read"] } }, { PONTIVE_API_IDENTIFIER: "api://acme" }).api).toEqual({
      resource: "api://acme",
      scopes: ["read"],
    });
    expect(serverAuthConfig({ api: { resource: "api://own", scopes: [] } }, { PONTIVE_API_IDENTIFIER: "api://acme" }).api?.resource).toBe("api://own");
  });

  it("passes on what is set, the API with its scopes", () => {
    expect(
      serverAuthConfig({ issuer: "https://acme.auth.us.pontive.com", signInPath: "/login", api: { resource: "api://acme", scopes: ["read"] } }),
    ).toMatchObject({ issuer: "https://acme.auth.us.pontive.com", signInPath: "/login", api: { resource: "api://acme", scopes: ["read"] } });
  });
});
