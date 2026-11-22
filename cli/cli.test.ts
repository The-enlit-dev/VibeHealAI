import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "./index.js";
import { envNamesIn, inspectProject, nodeSatisfies } from "./inspector.js";
import { isSecretPath, openProject, ProjectGateError } from "./project-gate.js";
import { findNpmCli, minimalEnv, runScript } from "./script-runner.js";

let dir: string;
let outside: string;
const FAKE_SECRET = `ghp_${"Zx9Yw8Vu".repeat(5)}`;

function project(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
}
const pkg = (scripts: Record<string, string>, extra: object = {}): string => JSON.stringify({ name: "demo", scripts, ...extra });

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "vh-proj-"));
  outside = mkdtempSync(path.join(os.tmpdir(), "vh-out-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("Project Gate", () => {
  it("opens a folder with package.json and reads files inside it", async () => {
    project({ "package.json": pkg({}), "src/a.ts": "export {}" });
    const gate = await openProject(dir);
    expect(await gate.readText("src/a.ts")).toBe("export {}");
    expect(await gate.exists("src/a.ts")).toBe(true);
    expect(await gate.exists("src/missing.ts")).toBe(false);
  });

  it("refuses a missing folder, a file, and a folder without package.json", async () => {
    await expect(openProject(path.join(dir, "nope"))).rejects.toMatchObject({ code: "not-a-folder" });
    await expect(openProject(dir)).rejects.toMatchObject({ code: "no-package-json" });
  });

  it("refuses paths that escape the project: .., absolute paths, NUL and symlinks", async () => {
    project({ "package.json": pkg({}) });
    writeFileSync(path.join(outside, "secret.txt"), "outside");
    symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "link.txt"));
    symlinkSync(outside, path.join(dir, "linkdir"));
    const gate = await openProject(dir);
    await expect(gate.readText("../x")).rejects.toMatchObject({ code: "outside-project" });
    await expect(gate.readText(path.join(outside, "secret.txt"))).rejects.toMatchObject({ code: "invalid-path" });
    await expect(gate.readText("a\0b")).rejects.toMatchObject({ code: "invalid-path" });
    await expect(gate.readText("link.txt")).rejects.toMatchObject({ code: "outside-project" });
    await expect(gate.readText("linkdir/secret.txt")).rejects.toMatchObject({ code: "outside-project" });
    await expect(gate.exists("link.txt")).rejects.toBeInstanceOf(ProjectGateError);
  });

  it("never reads secret files, even through a differently named link", async () => {
    project({ "package.json": pkg({}), ".env": `TOKEN=${FAKE_SECRET}`, ".env.local": "A=1", "keys/server.pem": "x", ".env.example": "A=" });
    symlinkSync(path.join(dir, ".env"), path.join(dir, "notes.txt"));
    const gate = await openProject(dir);
    for (const name of [".env", ".env.local", "keys/server.pem", "notes.txt"]) {
      await expect(gate.readText(name), name).rejects.toMatchObject({ code: "secret-file" });
    }
    expect(await gate.readText(".env.example")).toBe("A=");
    expect(await gate.exists(".env")).toBe(true); // existence only
  });

  it("recognises secret-looking paths", () => {
    for (const p of [".env", ".env.production", "a/.env.local", ".npmrc", "id_rsa", "x.PEM", ".git/config", ".ssh/id_ed25519", ".aws/credentials"]) expect(isSecretPath(p), p).toBe(true);
    for (const p of [".env.example", ".env.sample", "src/env.ts", "package.json", "README.md"]) expect(isSecretPath(p), p).toBe(false);
  });

  it("refuses files that are too large", async () => {
    project({ "package.json": pkg({}), "big.txt": "x".repeat(2000) });
    await expect((await openProject(dir)).readText("big.txt", 1000)).rejects.toMatchObject({ code: "too-large" });
  });
});

describe("Inspector", () => {
  it("reports setup problems in plain terms, using names only from .env.example", async () => {
    project({ "package.json": pkg({ build: "x" }, { dependencies: { react: "^18" }, engines: { node: ">=99" } }), ".env.example": "API_URL=\nSTRIPE_SECRET_KEY=sk_live_abc\n# C=1" });
    const info = await inspectProject(await openProject(dir), "v22.1.0");
    expect(info.nodeModulesPresent).toBe(false);
    expect(info.lockfile).toBeUndefined();
    expect(info.nodeSatisfiesEngines).toBe(false);
    expect(info.expectedEnvNames).toEqual(["API_URL", "STRIPE_SECRET_KEY"]);
    const text = info.notes.join(" ");
    expect(text).toContain("node_modules is missing");
    expect(text).toContain('asks for ">=99"');
    expect(text).toContain("no .env file exists");
    expect(JSON.stringify(info)).not.toContain("sk_live_abc");
  });

  it("never reads .env contents but notes that it exists", async () => {
    project({ "package.json": pkg({ build: "x" }), ".env": `TOKEN=${FAKE_SECRET}`, "package-lock.json": "{}" });
    const info = await inspectProject(await openProject(dir));
    expect(info.envFilesFound).toEqual([".env"]);
    expect(info.lockfile).toBe("package-lock.json");
    expect(JSON.stringify(info)).not.toContain(FAKE_SECRET);
  });

  it("checks simple Node ranges and gives up honestly on complex ones", () => {
    expect(nodeSatisfies("v22.1.0", ">=18")).toBe(true);
    expect(nodeSatisfies("v16.0.0", ">=18.17")).toBe(false);
    expect(nodeSatisfies("v20.5.0", "^20.1.0")).toBe(true);
    expect(nodeSatisfies("v22.0.0", "^20")).toBe(false);
    expect(nodeSatisfies("v20.5.1", "~20.5.0")).toBe(true);
    expect(nodeSatisfies("v22.0.0", ">=18 <23 || ^24")).toBeUndefined();
    expect(envNamesIn("export A=1\n B = 2\nnot a line\n#C=3")).toEqual(["A", "B"]);
  });
});

describe("Script Runner", () => {
  it("finds npm", () => expect(findNpmCli()).toBeTypeOf("string"));

  it("passes a script that succeeds", async () => {
    project({ "package.json": pkg({ ok: "node -e \"console.log('built fine')\"" }) });
    const result = await runScript(await openProject(dir), "ok");
    expect(result).toMatchObject({ exitCode: 0, timedOut: false });
    expect(result.output).toContain("built fine");
  });

  it("captures a failing script's output so it can be explained", async () => {
    project({ "package.json": pkg({ build: "node -e \"console.error(\\\"Error: Cannot find module 'express'\\\");process.exit(1)\"" }) });
    const result = await runScript(await openProject(dir), "build");
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Cannot find module 'express'");
  });

  it("only runs scripts listed in package.json, with a valid name", async () => {
    project({ "package.json": pkg({ ok: "node -e 1" }) });
    const gate = await openProject(dir);
    await expect(runScript(gate, "missing")).rejects.toThrow(/no script called "missing"/);
    for (const bad of ["--help", "ok; rm -rf /", "a b", "", "../x"]) await expect(runScript(gate, bad), bad).rejects.toThrow(/valid script name/);
  });

  it("does not pass this process's secrets to the script", async () => {
    process.env["VIBEHEAL_TEST_SECRET"] = FAKE_SECRET;
    try {
      project({ "package.json": pkg({ env: "node -e \"console.log('SEEN=' + (process.env.VIBEHEAL_TEST_SECRET || 'none'))\"" }) });
      const result = await runScript(await openProject(dir), "env");
      expect(result.output).toContain("SEEN=none");
      expect(minimalEnv({ PATH: "/bin", GITHUB_TOKEN: "x" })).not.toHaveProperty("GITHUB_TOKEN");
    } finally {
      delete process.env["VIBEHEAL_TEST_SECRET"];
    }
  });

  it("redacts secrets that the script prints", async () => {
    project({ "package.json": pkg({ leak: `node -e "console.log('GITHUB_TOKEN=${FAKE_SECRET}')"` }) });
    const result = await runScript(await openProject(dir), "leak");
    expect(result.output).not.toContain(FAKE_SECRET);
    expect(result.output).toContain("[REDACTED]");
  });

  it("stops a script that runs too long, including its child processes", async () => {
    project({ "package.json": pkg({ hang: "node -e \"setInterval(()=>{},1000)\"" }) });
    const started = Date.now();
    const result = await runScript(await openProject(dir), "hang", { timeoutMs: 1500 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8000);
  }, 15000);

  it("can be cancelled", async () => {
    project({ "package.json": pkg({ hang: "node -e \"setInterval(()=>{},1000)\"" }) });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 800);
    const result = await runScript(await openProject(dir), "hang", { signal: controller.signal, timeoutMs: 60_000 });
    expect(result.exitCode).not.toBe(0);
  }, 15000);

  it("caps very large output", async () => {
    project({ "package.json": pkg({ loud: "node -e \"console.log('x'.repeat(50000))\"" }) });
    const result = await runScript(await openProject(dir), "loud", { maxOutputBytes: 1000 });
    expect(result.outputTruncated).toBe(true);
    expect(result.output.length).toBeLessThanOrEqual(1000);
  });
});

describe("command line, end to end", () => {
  async function capture(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const o = process.stdout.write.bind(process.stdout);
    const e = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => ((out += String(chunk)), true)) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => ((err += String(chunk)), true)) as typeof process.stderr.write;
    try {
      return { code: await main(argv), out, err };
    } finally {
      process.stdout.write = o;
      process.stderr.write = e;
    }
  }

  it("run: a failing build is explained and a secret-free brief is saved", async () => {
    project({ "package.json": pkg({ build: `node -e "console.error(\\"Error: Cannot find module 'zod'\\");console.error(\\"TOKEN=${FAKE_SECRET}\\");process.exit(1)"` }, { dependencies: { zod: "^3.0.0" } }) });
    const brief = path.join(outside, "brief.txt");
    const result = await capture(["run", "build", dir, "--yes", "--brief", brief]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("Failed:");
    expect(result.out).toContain('The package "zod" can\'t be found');
    expect(result.out).toContain("declared but missing from node_modules");
    expect(result.out).not.toContain(FAKE_SECRET);
    const text = (await import("node:fs")).readFileSync(brief, "utf8");
    expect(text).toContain("Cannot find module 'zod'");
    expect(text).not.toContain(FAKE_SECRET);
    // A second run must not overwrite the file.
    const again = await capture(["run", "build", dir, "--yes", "--brief", brief]);
    expect(again.err).toContain("already exists");
  }, 30000);

  it("run: refuses without approval when there is no terminal", async () => {
    project({ "package.json": pkg({ ok: "node -e 1" }) });
    const result = await capture(["run", "ok", dir]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("--yes");
  });

  it("run: reports success honestly", async () => {
    project({ "package.json": pkg({ ok: "node -e 1" }) });
    const result = await capture(["run", "ok", dir, "--yes"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("only means this one check passed");
  }, 30000);

  it("inspect prints findings, and shows an error for a bad folder", async () => {
    project({ "package.json": pkg({ build: "x" }, { dependencies: { a: "1" } }) });
    const ok = await capture(["inspect", dir]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("node_modules is missing");
    const bad = await capture(["inspect", path.join(dir, "nope")]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("doesn't exist");
  });

  it("explain reads a file", async () => {
    const file = path.join(outside, "err.txt");
    writeFileSync(file, "Error: listen EADDRINUSE: address already in use :::5173");
    const result = await capture(["explain", "--file", file]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("port 5173");
  });

  it("unknown command and help", async () => {
    expect((await capture(["nope"])).code).toBe(1);
    expect((await capture(["help"])).out).toContain("Usage:");
  });
});
