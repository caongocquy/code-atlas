const parentPath = String.raw`\/[A-Za-z0-9_-]+`;
const childPath = ":[A-Za-z][A-Za-z0-9_]*";
const literalModule = String.raw`\.\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\.[A-Za-z0-9]+)?`;
export const reactRouterParentPathPattern = new RegExp(`^${parentPath}$`);
export const reactRouterChildPathPattern = new RegExp(`^${childPath}$`);
export const reactRouterPathPattern = new RegExp(`^${parentPath}/${childPath}$`);
export const reactRouterModulePattern = new RegExp(`^${literalModule}$`);

export function isReactRouterNamedValueFactory(item: { kind?: unknown; importedName?: unknown; localName?: unknown; isTypeOnly?: unknown; moduleSpecifier?: unknown }): boolean {
  return item.kind === "named" && item.importedName === "createBrowserRouter"
    && item.localName === item.importedName && item.isTypeOnly === false
    && (item.moduleSpecifier === "react-router" || item.moduleSpecifier === "react-router-dom");
}
