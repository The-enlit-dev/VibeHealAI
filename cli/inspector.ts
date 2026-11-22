// Project Inspector: looks at a project without running it. Reads package.json and .env.example only
// (variable NAMES, never values). Never reads .env files: it only checks that they exist.

import { parsePackageJson } from "../shared/explainer/index.js";
import type { ProjectFacts } from "../shared/explainer/index.js";
import type { ProjectGate } from "./project-gate.js";

export interface Inspection {
  root: string;
  facts: ProjectFacts;
  lockfile: string | undefined;
  nodeModulesPresent: boolean;
  nodeInstalled: string;
  /** true/false when the engines range is simple enough to check, undefined when it is not. */
  nodeSatisfiesEngines: boolean | undefined;
  expectedEnvNames: string[];
  envFilesFound: string[];
  /** Plain-English findings, most important first. */
  notes: string[];
}

const LOCKFILES = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb"];
const ENV_FILES = [".env", ".env.local", ".env.development", ".env.production"];
const ENV_TEMPLATES = [".env.example", ".env.sample", ".env.template"];

function parseVersion(text: string): [number, number, number] | undefined {
  const m = /^v?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?/.exec(text.trim());
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2] && m[2] !== "x" ? m[2] : 0), Number(m[3] && m[3] !== "x" ? m[3] : 0)];
}

/** Only handles ">=X", "^X", "~X" and "X.x". Anything else (ranges with ||, etc.) returns undefined. */
export function nodeSatisfies(installed: string, range: string): boolean | undefined {
  const have = parseVersion(installed);
  const trimmed = range.trim();
  const m = /^(>=|\^|~)?\s*(\d+(?:\.(?:\d+|x))?(?:\.(?:\d+|x))?)$/.exec(trimmed);
  if (!have || !m) return undefined;
  const need = parseVersion(m[2] ?? "");
  if (!need) return undefined;
  const cmp = (a: [number, number, number], b: [number, number, number]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const op = m[1];
  if (op === ">=") return cmp(have, need) >= 0;
  if (op === "^") return have[0] === need[0] && cmp(have, need) >= 0;
  if (op === "~") return have[0] === need[0] && have[1] === need[1] && have[2] >= need[2];
  return have[0] === need[0];
}

export function envNamesIn(text: string): string[] {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m?.[1]) names.add(m[1]);
  }
  return [...names].slice(0, 200);
}

export async function inspectProject(gate: ProjectGate, nodeVersion: string = process.version): Promise<Inspection> {
  const parsed = parsePackageJson(await gate.readText("package.json", 500_000));
  if (!parsed.ok) throw new Error(`package.json problem: ${parsed.message}`);
  const facts = parsed.facts;

  let lockfile: string | undefined;
  for (const name of LOCKFILES) if (await gate.exists(name)) { lockfile = name; break; }
  const nodeModulesPresent = await gate.exists("node_modules");

  const expected = new Set<string>();
  for (const name of ENV_TEMPLATES) {
    if (await gate.exists(name)) for (const n of envNamesIn(await gate.readText(name, 100_000))) expected.add(n);
  }
  const envFilesFound: string[] = [];
  for (const name of ENV_FILES) if (await gate.exists(name)) envFilesFound.push(name);

  const nodeSatisfiesEngines = facts.nodeEngine ? nodeSatisfies(nodeVersion, facts.nodeEngine) : undefined;

  const notes: string[] = [];
  if (!nodeModulesPresent && Object.keys(facts.dependencies).length > 0) {
    notes.push("node_modules is missing, so dependencies are not installed. Running a script will probably fail until you run npm install.");
  }
  if (!lockfile) notes.push("There is no lockfile, so installs may pull different versions on different computers.");
  if (nodeSatisfiesEngines === false) {
    notes.push(`This computer runs Node.js ${nodeVersion} but package.json asks for "${facts.nodeEngine}".`);
  }
  if (expected.size > 0 && envFilesFound.length === 0) {
    notes.push(`.env.example lists ${expected.size} setting${expected.size === 1 ? "" : "s"} but no .env file exists. Expected names: ${[...expected].slice(0, 12).join(", ")}.`);
  }
  if (facts.scriptNames.length === 0) notes.push("package.json has no scripts, so there is nothing to run and check.");

  return { root: gate.root, facts, lockfile, nodeModulesPresent, nodeInstalled: nodeVersion, nodeSatisfiesEngines, expectedEnvNames: [...expected], envFilesFound, notes };
}
