import { describe, expect, it } from "vitest";
import { tempProject } from "../testing";
import { API_FRAMEWORKS, FRAMEWORKS, detectProject, djangoPackageOf, envFileIn, envFileOf, installCommand, isScaffolded, projectName } from "./detect";

describe("project detection", () => {
  it("knows every guide of @pontive/quickstarts, sign-in and API", () => {
    expect(FRAMEWORKS).toEqual(["nextjs", "react", "vue", "nuxt", "tanstack-start", "react-router", "express", "fastapi", "flask", "django", "go"]);
    expect(API_FRAMEWORKS).toEqual(["express", "fastapi", "flask", "django", "go"]);
  });

  it("sets up projects only in the languages it knows: an iOS guide is done in Xcode", () => {
    for (const language of ["typescript", "javascript", "python", "go"]) expect(isScaffolded({ language })).toBe(true);
    expect(isScaffolded({ language: "swift" })).toBe(false);
  });

  it("detects Next.js, with its src/ layout and major version", () => {
    const dir = tempProject({
      "package.json": { name: "@acme/notes-app", dependencies: { next: "^16.0.1", react: "19" } },
      "tsconfig.json": "{}",
      "src/app/page.tsx": "",
      "pnpm-lock.yaml": "",
    });
    expect(detectProject(dir)).toMatchObject({ language: "javascript", framework: "nextjs", packageManager: "pnpm", srcDir: true, nextMajor: 16 });
  });

  it("detects React and Vue on Vite, and Express; a package.json with no dependencies is the Express guide's start", () => {
    expect(detectProject(tempProject({ "package.json": { devDependencies: { vite: "7" }, dependencies: { react: "19" } } })).framework).toBe("react");
    expect(detectProject(tempProject({ "package.json": { devDependencies: { vite: "8" }, dependencies: { vue: "3", "vue-router": "5" } } })).framework).toBe("vue");
    expect(detectProject(tempProject({ "package.json": { dependencies: { express: "5" } } })).framework).toBe("express");
    expect(detectProject(tempProject({ "package.json": { name: "x" } })).framework).toBe("express");
    expect(detectProject(tempProject({ "package.json": { dependencies: { hono: "4" } } })).framework).toBeUndefined();
  });

  it("detects Nuxt before Vue, and TanStack Start and React Router's framework mode before React on Vite", () => {
    expect(detectProject(tempProject({ "package.json": { dependencies: { nuxt: "^4.4.2", vue: "^3.5.30", "vue-router": "^5.0.4" } } })).framework).toBe("nuxt");
    const start = { dependencies: { "@tanstack/react-start": "latest", "@tanstack/react-router": "latest", react: "^19.2.0" }, devDependencies: { vite: "^8.0.0" } };
    expect(detectProject(tempProject({ "package.json": start })).framework).toBe("tanstack-start");
    const framework = { dependencies: { "@react-router/node": "^8.5.5", "react-router": "^8.5.5", react: "^19.3.1" }, devDependencies: { "@react-router/dev": "^8.5.5", vite: "^8.0.3" } };
    expect(detectProject(tempProject({ "package.json": framework })).framework).toBe("react-router");
    // React Router as an SPA's router is the React guide's.
    const spa = { dependencies: { "react-router": "^8.5.5", react: "^19.3.1" }, devDependencies: { vite: "^8.0.3" } };
    expect(detectProject(tempProject({ "package.json": spa })).framework).toBe("react");
  });

  it("puts the keys in the env file the guide names: .env for Nuxt and React Router, else .env.local", () => {
    expect(envFileOf("nuxt")).toBe(".env");
    expect(envFileOf("react-router")).toBe(".env");
    expect(envFileOf("vue")).toBe(".env.local");
    expect(envFileOf("django")).toBe(".env.local");
    expect(envFileOf(undefined)).toBe(".env.local");
    expect(envFileIn(tempProject({ "package.json": { dependencies: { nuxt: "4" } } }))).toBe(".env");
    expect(envFileIn(tempProject({ "package.json": { dependencies: { express: "5" } } }))).toBe(".env.local");
    expect(envFileIn(tempProject())).toBe(".env.local");
  });

  it("takes the package manager from the lockfile, then packageManager, then npm", () => {
    expect(detectProject(tempProject({ "package.json": {}, "yarn.lock": "" })).packageManager).toBe("yarn");
    expect(detectProject(tempProject({ "package.json": {}, "bun.lock": "" })).packageManager).toBe("bun");
    expect(detectProject(tempProject({ "package.json": {}, "package-lock.json": "{}" })).packageManager).toBe("npm");
    expect(detectProject(tempProject({ "package.json": { packageManager: "pnpm@9.0.0" } })).packageManager).toBe("pnpm");
  });

  it("refuses a directory that is no project, and a framework whose project file is missing", () => {
    expect(() => detectProject(tempProject())).toThrow(/No package.json, go.mod or Python project/);
    expect(() => detectProject(tempProject({ "requirements.txt": "" }), "express")).toThrow(/No package.json/);
    expect(() => detectProject(tempProject({ "package.json": {} }), "go")).toThrow(/No go.mod/);
  });

  it("detects Django, FastAPI and Flask from manage.py, the dependency files or the virtual environment", () => {
    expect(detectProject(tempProject({ "manage.py": "" })).framework).toBe("django");
    expect(detectProject(tempProject({ "requirements.txt": "fastapi[standard]\npontive\n" })).framework).toBe("fastapi");
    expect(detectProject(tempProject({ "pyproject.toml": '[project]\nname = "notes"\ndependencies = ["Flask>=3"]\n' })).framework).toBe("flask");
    expect(detectProject(tempProject({ ".venv/lib/python3.13/site-packages/flask/__init__.py": "" })).framework).toBe("flask");
    // The guides' own start: a bare virtual environment says no framework.
    const bare = detectProject(tempProject({ ".venv/pyvenv.cfg": "" }));
    expect(bare.language).toBe("python");
    expect(bare.framework).toBeUndefined();
    // Another package whose name holds the framework's is not the framework.
    expect(detectProject(tempProject({ "requirements.txt": "flask-cors\n" })).framework).toBeUndefined();
    expect(detectProject(tempProject({ "requirements.txt": "notflask\n" })).framework).toBeUndefined();
  });

  it("reads the package a Django project's settings are in from manage.py", () => {
    const manage = (module: string) => `os.environ.setdefault('DJANGO_SETTINGS_MODULE', '${module}')\n`;
    expect(detectProject(tempProject({ "manage.py": manage("config.settings") })).djangoPackage).toBe("config");
    expect(djangoPackageOf(manage("mysite.settings"))).toBe("mysite");
    expect(djangoPackageOf(manage("config.settings.dev"))).toBe("config");
    expect(djangoPackageOf(manage("src.notes.settings"))).toBe("src.notes");
    expect(djangoPackageOf('os.environ.setdefault("DJANGO_SETTINGS_MODULE", "notes.settings")')).toBe("notes");
    expect(djangoPackageOf("")).toBeUndefined();
    expect(detectProject(tempProject({ "manage.py": "" })).djangoPackage).toBeUndefined();
  });

  it("finds a Python project's installer, name and virtual environment", () => {
    const project = detectProject(tempProject({ "pyproject.toml": '[project]\nname = "notes-api"\n', ".venv/bin/python": "" }), "fastapi");
    expect(project).toMatchObject({ framework: "fastapi", packageManager: "pip", name: "notes-api", python: expect.stringMatching(/\.venv\/bin\/python$/) });
    expect(detectProject(tempProject({ "pyproject.toml": "", "uv.lock": "" })).packageManager).toBe("uv");
    expect(detectProject(tempProject({ "pyproject.toml": "", "poetry.lock": "" })).packageManager).toBe("poetry");
    expect(detectProject(tempProject({ "requirements.txt": "" }), undefined, { VIRTUAL_ENV: "/nowhere" }).python).toBeUndefined();
  });

  it("detects a Go module and names it after the module path", () => {
    const project = detectProject(tempProject({ "go.mod": "module github.com/acme/notes-api/v2\n\ngo 1.24\n" }));
    expect(project).toMatchObject({ language: "go", framework: "go", packageManager: "go" });
    expect(projectName(project)).toBe("Notes Api");
  });

  it("takes --framework over the files", () => {
    const dir = tempProject({ "package.json": { name: "tooling" }, "go.mod": "module example.com/svc\n" });
    expect(detectProject(dir).framework).toBe("express");
    expect(detectProject(dir, "go")).toMatchObject({ framework: "go", name: "svc" });
  });

  it("installs with the project's own installer, and pip only into a virtual environment", () => {
    expect(installCommand({ packageManager: "npm" }, ["a"])).toEqual(["npm", ["install", "a"]]);
    expect(installCommand({ packageManager: "pnpm" }, ["a"])).toEqual(["pnpm", ["add", "a"]]);
    expect(installCommand({ packageManager: "uv" }, ["a"])).toEqual(["uv", ["add", "a"]]);
    expect(installCommand({ packageManager: "poetry" }, ["a"])).toEqual(["poetry", ["add", "a"]]);
    expect(installCommand({ packageManager: "go" }, ["a"])).toEqual(["go", ["get", "a"]]);
    expect(installCommand({ packageManager: "pip", python: "/p/.venv/bin/python" }, ["a"])).toEqual(["/p/.venv/bin/python", ["-m", "pip", "install", "a"]]);
    expect(installCommand({ packageManager: "pip" }, ["a"])).toBeUndefined();
  });

  it("names the project after the package, as a standard name", () => {
    const dir = tempProject({ "package.json": { name: "@acme/notes-app" } });
    expect(projectName(detectProject(dir))).toBe("Notes App");
    const unnamed = tempProject({ "package.json": { name: "---" } });
    expect(projectName(detectProject(unnamed))).toBe("Untitled app");
  });
});
