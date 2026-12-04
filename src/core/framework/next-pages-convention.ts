import type { FrameworkConfigFact } from "./framework.types.js";

export const NEXT_CONFIG_PATHS = ["next.config.js", "next.config.mjs", "next.config.ts"] as const;
export const NEXT_PAGES_CONVENTION_INPUT = "next-pages:single-dynamic-v1";
export const DEFAULT_NEXT_PAGE_EXTENSIONS = ["tsx", "ts", "jsx", "js"] as const;

export function matchRootAppRoute(file: string): RegExpExecArray | null {
  return /^app\/(.*)\/(page|layout|route)\.(?:tsx?|jsx?)$/.exec(file)
    ?? /^app\/(page|layout|route)\.(?:tsx?|jsx?)$/.exec(file);
}

export function isRootPagesSource(file: string): boolean {
  return /^pages\/.+\.(?:tsx?|jsx?)$/.test(file);
}

/** All supported single-segment dynamic alternatives in one directory share a routing shape. */
export function nextPagesShapeInput(file: string): string | undefined {
  if (!isRootPagesSource(file) || !/\/\[[A-Za-z][A-Za-z0-9_-]*\](?:\.[A-Za-z0-9_-]+)+$/.test(file)) return undefined;
  return `next-pages-shape:${file.slice(0, file.lastIndexOf("/"))}`;
}

export function nextRootConfig(config: readonly FrameworkConfigFact[]) {
  const candidates = config.filter((item) => item.kind === "next" && NEXT_CONFIG_PATHS.some((name) => name === item.relativePath));
  const present = candidates[0];
  if (candidates.length > 1 || (present && !present.complete)) return undefined;
  const extensions = present?.values.pageExtensions;
  if (extensions === undefined) return { fact: present, extensions: DEFAULT_NEXT_PAGE_EXTENSIONS };
  if (!Array.isArray(extensions) || !extensions.length || extensions.some((item) => typeof item !== "string")) return undefined;
  return { fact: present, extensions: extensions as string[] };
}

/** Exact, single dynamic filename with literal directory segments. */
export function singleDynamicPagesPath(file: string, extensions: readonly string[]): string | undefined {
  if (!isRootPagesSource(file)) return undefined;
  const parts = file.split("/").slice(1);
  const filename = parts.pop()!;
  if (parts[0] === "api" || parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(part))) return undefined;
  const matching = extensions.filter((extension) => filename.endsWith(`.${extension}`));
  if (matching.length !== 1) return undefined;
  const segment = filename.slice(0, -(matching[0]!.length + 1));
  if (!/^\[[A-Za-z][A-Za-z0-9_-]*\]$/.test(segment)) return undefined;
  return `/${[...parts, segment].join("/")}`;
}
