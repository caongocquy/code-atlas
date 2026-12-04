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

const singleParam = /^\[([A-Za-z][A-Za-z0-9_-]*)\]$/;
const potentialParam = /^\[([^.[\]/][^\[\]/]*)\]$/;
const potentialDynamicFilename = /^(\[[^\[\]/]+\])(?:\.[A-Za-z0-9_-]+)+$/;

function shapeInput(directories: readonly string[]): string {
  return `next-pages-shape:${directories.join("/")}`;
}

/** An App page or handler of the same terminal dynamic shape makes the Pages route unsafe to claim. */
export function nextAppPagesShapeInput(file: string): string | undefined {
  const match = matchRootAppRoute(file);
  if (match?.[2] !== "page" && match?.[2] !== "route") return undefined;
  const segments = match[1]!.split("/").filter((part) => !/^\([^)]*\)$/.test(part));
  const parameter = segments.pop();
  if (!parameter || !potentialParam.test(parameter) || segments.some((part) => !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(part))) return undefined;
  return shapeInput(["pages", ...segments]);
}

/** Stable shape keys include directory contenders even when their route is outside this slice. */
export function nextPagesShapeInputs(file: string): string[] {
  const appShape = nextAppPagesShapeInput(file);
  if (appShape) return [appShape];
  if (!isRootPagesSource(file)) return [];
  const parts = file.split("/");
  if (parts[1] === "api") return [];
  const name = parts.pop()!;
  return [...parts.flatMap((part, index) => potentialParam.test(part) ? [shapeInput(parts.slice(0, index))] : []),
    ...(potentialParam.test(potentialDynamicFilename.exec(name)?.[1] ?? "") ? [shapeInput(parts)] : [])];
}

function stemFromExtensions(file: string, extensions: readonly string[]): string | undefined {
  const matches = extensions.filter((extension) => file.endsWith(`.${extension}`));
  return matches.length === 1 ? file.slice(0, -(matches[0]!.length + 1)) : undefined;
}

export function nextPagesShapeContenders(file: string, extensions: readonly string[]) {
  if (!isRootPagesSource(file)) return [];
  const parts = file.split("/");
  if (parts[1] === "api") return [];
  const name = stemFromExtensions(parts.pop()!, extensions);
  if (name === undefined) return [];
  const routes: { key: string; param: string; terminal: boolean }[] = [];
  for (const [index, part] of parts.entries()) {
    const param = potentialParam.exec(part)?.[1];
    if (param) routes.push({key: shapeInput(parts.slice(0, index)), param, terminal: name === "index" && index === parts.length - 1});
  }
  const filenameParam = potentialParam.exec(name)?.[1];
  if (filenameParam) routes.push({key: shapeInput(parts), param: filenameParam, terminal: true});
  return routes;
}

export function nextRootConfig(config: readonly FrameworkConfigFact[]) {
  const candidates = config.filter((item) => item.kind === "next" && NEXT_CONFIG_PATHS.some((name) => name === item.relativePath));
  const present = candidates[0];
  if (candidates.length > 1 || (present && !present.complete)) return undefined;
  const extensions = present?.values.pageExtensions;
  if (extensions === undefined) return { fact: present, extensions: DEFAULT_NEXT_PAGE_EXTENSIONS };
  // Do not prove absence of route competitors when configured extensions
  // can be absent from the JS/TS fact inventory entirely (for example MDX).
  if (!Array.isArray(extensions) || !extensions.length
    || extensions.some((item) => typeof item !== "string" || !/(?:^|\.)(?:tsx?|jsx?)$/.test(item))) return undefined;
  const names = extensions as string[];
  if (names.some((name) => names.some((other) => name !== other && name.endsWith(`.${other}`)))) return undefined;
  return { fact: present, extensions: names };
}

/** Exact, single dynamic filename with literal directory segments. */
export function singleDynamicPagesPath(file: string, extensions: readonly string[]): string | undefined {
  if (!isRootPagesSource(file)) return undefined;
  const parts = file.split("/").slice(1);
  const filename = parts.pop()!;
  if (parts[0] === "api" || parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(part))) return undefined;
  const segment = stemFromExtensions(filename, extensions);
  if (!segment || !singleParam.test(segment)) return undefined;
  return `/${[...parts, segment].join("/")}`;
}
