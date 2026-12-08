import fs from "node:fs/promises";
import path from "node:path";

import { reactRouterModulePattern } from "../facts/react-router-declaration-fact.js";

const maxDirectoryEntriesPerCapture = 4096;
const localExtensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs", ".json"];

type OccupancyState = "missing" | "file" | "directory" | "other" | "symlink" | "nested_repository"
  | "case_ambiguous" | "blocked_ancestor" | "unavailable";

export type ReactRouterOccupancy = Readonly<{
  relativePath: string;
  state: OccupancyState;
  observedPath?: string;
  identity?: string;
}>;

function moduleCandidates(base: string): string[] {
  const extension = path.posix.extname(base);
  if (extension === ".js") {
    const stem = base.slice(0, -extension.length);
    return [base, ...[".ts", ".tsx", ".jsx"].map(ext => stem + ext)].sort();
  }
  if (extension) return [base];
  return [base, ...localExtensions.flatMap(ext => [base + ext, path.posix.join(base, "index" + ext)]),
    path.posix.join(base, "package.json")].sort();
}

function relativeFile(file: string): boolean {
  return file !== "" && file !== "." && file !== ".." && !file.startsWith("../") && !file.startsWith("/")
    && !/[\\:\0]/.test(file) && file === path.posix.normalize(file);
}

async function observePath(
  repoPath: string,
  relativePath: string,
  list: (directory: string) => Promise<string[]>,
): Promise<ReactRouterOccupancy> {
  const components = relativePath.split("/");
  let physical = repoPath;
  const observed: string[] = [];
  let caseDifference = false;
  try {
    for (const [offset, wanted] of components.entries()) {
      const entries = await list(physical);
      if (offset > 0 && entries.some(name => name.toLowerCase() === ".git")) {
        return { relativePath, state: "nested_repository", observedPath: observed.join("/") };
      }
      const matches = entries.filter(name => name.toLowerCase() === wanted.toLowerCase()).sort();
      if (matches.length === 0) return { relativePath, state: "missing" };
      if (matches.length > 1) return { relativePath, state: "case_ambiguous", observedPath: observed.join("/"), identity: JSON.stringify(matches) };
      const match = matches[0]!;
      if (match !== wanted) caseDifference = true;
      observed.push(match);
      physical = path.join(physical, match);
      const metadata = await fs.lstat(physical, { bigint: true });
      const observedPath = observed.join("/");
      if (metadata.isSymbolicLink()) return { relativePath, observedPath, state: "symlink" };
      if (offset < components.length - 1) {
        if (!metadata.isDirectory()) return { relativePath, observedPath, state: "blocked_ancestor" };
        continue;
      }
      const state = caseDifference ? "case_ambiguous" : metadata.isFile() ? "file" : metadata.isDirectory() ? "directory" : "other";
      const identity = metadata.isDirectory() ? undefined
        : [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs].join(":");
      return { relativePath, observedPath, state, ...(identity === undefined ? {} : { identity }) };
    }
  } catch {
    // Failure to inspect (including a disappearance between directory read and
    // lstat) does not establish absence or a usable target.
  }
  return { relativePath, state: "unavailable" };
}

/**
 * Staging-only observation. Does not read candidate contents, follow links
 * intentionally, interpret config, or resolve a Component. The caller holds
 * the index writer lock, not a transaction on the user's filesystem.
 */
export async function captureReactRouterOccupancy(
  repoPath: string,
  ownerPath: string,
  specifier: string,
): Promise<readonly ReactRouterOccupancy[]> {
  if (!relativeFile(ownerPath) || specifier.trim() !== specifier || !reactRouterModulePattern.test(specifier)) return [];
  const base = path.posix.join(path.posix.dirname(ownerPath), specifier);
  const candidates = moduleCandidates(base);
  const listings = new Map<string, Promise<string[]>>();
  let remainingEntries = maxDirectoryEntriesPerCapture;
  const readBoundedListing = async (directory: string): Promise<string[]> => {
    const entries: string[] = [];
    for await (const entry of await fs.opendir(directory)) {
      // A partial list cannot establish absence or rule out case conflicts.
      if (remainingEntries === 0) throw new Error("React Router occupancy scan limit exceeded");
      remainingEntries--;
      entries.push(entry.name);
    }
    return entries;
  };
  const list = (directory: string) => {
    const previous = listings.get(directory);
    if (previous) return previous;
    const pending = readBoundedListing(directory);
    listings.set(directory, pending);
    return pending;
  };
  const snapshot: ReactRouterOccupancy[] = [];
  for (const relativePath of candidates) snapshot.push(await observePath(repoPath, relativePath, list));
  return snapshot;
}
