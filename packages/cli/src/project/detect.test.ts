import { describe, expect, it } from "vitest";
import { tempProject } from "../testing";
import { detectProject, installCommand, projectName } from "./detect";

describe("project detection", () => {
  it("detects Next.js, with its src/ layout and major version", () => {
    const dir = tempProject({
      "package.json": { name: "@acme/notes-app", dependencies: { next: "^16.0.1", react: "19" } },
      "tsconfig.json": "{}",
      "src/app/page.tsx": "",
      "pnpm-lock.yaml": "",
    });
    expect(detectProject(dir)).toMatchObject({ framework: "nextjs", packageManager: "pnpm", typescript: true, srcDir: true, nextMajor: 16 });
  });

  it("detects Vite + React, Express and plain Node", () => {
    expect(detectProject(tempProject({ "package.json": { devDependencies: { vite: "7" }, dependencies: { react: "19" } } })).framework).toBe("vite-react");
    expect(detectProject(tempProject({ "package.json": { dependencies: { express: "5" } } })).framework).toBe("express");
    expect(detectProject(tempProject({ "package.json": { dependencies: {} } })).framework).toBe("node");
    expect(detectProject(tempProject({ "package.json": { devDependencies: { vite: "7" } } })).framework).toBe("node");
  });

  it("takes the package manager from the lockfile, then packageManager, then npm", () => {
    expect(detectProject(tempProject({ "package.json": {}, "yarn.lock": "" })).packageManager).toBe("yarn");
    expect(detectProject(tempProject({ "package.json": {}, "bun.lock": "" })).packageManager).toBe("bun");
    expect(detectProject(tempProject({ "package.json": {}, "package-lock.json": "{}" })).packageManager).toBe("npm");
    expect(detectProject(tempProject({ "package.json": { packageManager: "pnpm@9.0.0" } })).packageManager).toBe("pnpm");
  });

  it("refuses a directory with no package.json, pyproject.toml, requirements.txt or go.mod", () => {
    expect(() => detectProject(tempProject())).toThrow(/No package.json/);
    expect(() => detectProject(tempProject({ "requirements.txt": "" }), "express")).toThrow(/No package.json/);
  });

  it("detects a Python project, its installer and its name", () => {
    expect(detectProject(tempProject({ "pyproject.toml": '[project]\nname = "notes-api"\n' }))).toMatchObject({
      framework: "python",
      packageManager: "pip",
      packageJson: { name: "notes-api" },
    });
    expect(detectProject(tempProject({ "pyproject.toml": "", "uv.lock": "" })).packageManager).toBe("uv");
    expect(detectProject(tempProject({ "pyproject.toml": "", "poetry.lock": "" })).packageManager).toBe("poetry");
    expect(detectProject(tempProject({ "requirements.txt": "flask\n" })).framework).toBe("python");
  });

  it("detects a Go module and names it after the module path", () => {
    const project = detectProject(tempProject({ "go.mod": "module github.com/acme/notes-api/v2\n\ngo 1.24\n" }));
    expect(project).toMatchObject({ framework: "go", packageManager: "go" });
    expect(projectName(project)).toBe("Notes Api");
  });

  it("takes --framework python or go over a package.json", () => {
    const dir = tempProject({ "package.json": { name: "tooling" }, "go.mod": "module example.com/svc\n" });
    expect(detectProject(dir).framework).toBe("node");
    expect(detectProject(dir, "go")).toMatchObject({ framework: "go", packageJson: { name: "svc" } });
  });

  it("installs with the package manager's own verb", () => {
    expect(installCommand("npm", ["a"])).toEqual(["npm", ["install", "a"]]);
    expect(installCommand("pnpm", ["a"])).toEqual(["pnpm", ["add", "a"]]);
    expect(installCommand("pip", ["a"])).toEqual(["pip", ["install", "a"]]);
    expect(installCommand("uv", ["a"])).toEqual(["uv", ["add", "a"]]);
    expect(installCommand("go", ["a"])).toEqual(["go", ["get", "a"]]);
  });

  it("names the project after the package, as a standard name", () => {
    const dir = tempProject({ "package.json": { name: "@acme/notes-app" } });
    expect(projectName(detectProject(dir))).toBe("Notes App");
    const unnamed = tempProject({ "package.json": { name: "---" } });
    expect(projectName(detectProject(unnamed))).toBe("Untitled app");
  });
});
