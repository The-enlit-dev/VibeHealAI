// Project Gate (PB-1, PB-2, SE-1): the single choke point for reading files in the chosen project folder.
// Everything is resolved against the folder's real path, so "..", absolute paths and symlinks that point
// outside it are refused, and files that commonly hold secrets can never be read.

import { promises as fs } from "node:fs";
import path from "node:path";

export class ProjectGateError extends Error {
  constructor(
    readonly code: "not-a-folder" | "no-package-json" | "outside-project" | "secret-file" | "not-found" | "too-large" | "invalid-path",
    message: string,
  ) {
    super(message);
    this.name = "ProjectGateError";
  }
}

const SAFE_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);
const SECRET_SEGMENTS = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube"]);
const SECRET_NAMES = new Set([".npmrc", ".netrc", ".git-credentials", ".pgpass", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "credentials", "secrets.json"]);
const SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"]);

export function isSecretPath(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => SECRET_SEGMENTS.has(segment.toLowerCase()))) return true;
  const name = (segments.at(-1) ?? "").toLowerCase();
  if (SAFE_ENV_TEMPLATES.has(name)) return false;
  if (name === ".env" || name.startsWith(".env.")) return true;
  if (SECRET_NAMES.has(name)) return true;
  return SECRET_EXTENSIONS.has(path.extname(name));
}

export interface ProjectGate {
  /** Real (symlink-resolved) path of the project folder. */
  readonly root: string;
  /** Reads a text file inside the project. Refuses secret files, escapes and large files. */
  readText(relativePath: string, maxBytes?: number): Promise<string>;
  /** True if something exists at that path. Looks only at existence, never at contents, so it works for .env too. */
  exists(relativePath: string): Promise<boolean>;
}

const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

export async function openProject(folder: string): Promise<ProjectGate> {
  let root: string;
  try {
    root = await fs.realpath(path.resolve(folder));
    if (!(await fs.stat(root)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new ProjectGateError("not-a-folder", "That folder doesn't exist or isn't a folder.");
  }
  try {
    if (!(await fs.stat(path.join(root, "package.json"))).isFile()) throw new Error();
  } catch {
    throw new ProjectGateError("no-package-json", "No package.json here. VibeHeal V1 works on JavaScript/TypeScript projects: open the folder that contains package.json.");
  }

  /** Lexical check, then (if the path exists) a real-path check that catches symlinks. */
  async function locate(relativePath: string): Promise<{ full: string; real: string | undefined }> {
    if (typeof relativePath !== "string" || relativePath.includes("\0") || relativePath === "" || path.isAbsolute(relativePath)) {
      throw new ProjectGateError("invalid-path", "Only paths inside the project folder are allowed.");
    }
    const full = path.resolve(root, relativePath);
    if (!isInside(root, full)) throw new ProjectGateError("outside-project", "That path is outside the project folder.");
    try {
      const real = await fs.realpath(full);
      if (!isInside(root, real)) throw new ProjectGateError("outside-project", "That path leads outside the project folder.");
      return { full, real };
    } catch (error) {
      if (error instanceof ProjectGateError) throw error;
      return { full, real: undefined };
    }
  }

  return {
    root,
    async exists(relativePath) {
      const { real } = await locate(relativePath);
      return real !== undefined;
    },
    async readText(relativePath, maxBytes = 1_000_000) {
      const { full, real } = await locate(relativePath);
      // Check both the name given and the name it really points to (a link called notes.txt -> .env).
      if (isSecretPath(path.relative(root, full)) || (real !== undefined && isSecretPath(path.relative(root, real)))) {
        throw new ProjectGateError("secret-file", "VibeHeal never reads files that can hold secrets (.env, keys, tokens).");
      }
      if (real === undefined) throw new ProjectGateError("not-found", "That file doesn't exist.");
      const stat = await fs.stat(real);
      if (!stat.isFile()) throw new ProjectGateError("invalid-path", "That is not a file.");
      if (stat.size > maxBytes) throw new ProjectGateError("too-large", "That file is too large to read.");
      return fs.readFile(real, "utf8");
    },
  };
}
