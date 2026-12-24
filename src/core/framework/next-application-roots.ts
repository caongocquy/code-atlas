import {parseSource} from "../graph/parsers/code-parser.js";
import type {FrameworkConfigValue} from "./framework.types.js";

export function parseMappedLiteralNextConfig(source: string, extension: "js" | "mjs", moduleMode?: "commonjs" | "module"): Readonly<Record<string, FrameworkConfigValue>> | undefined {
  if (Buffer.byteLength(source) > 8192) return undefined;
  const root = parseSource(source, "config.js")?.tree.rootNode;
  if (!root || root.hasError) return undefined;
  const statements = root.namedChildren.filter(node => node.type !== "comment");
  if (statements.length !== 1) return undefined;
  const statement = statements[0]!;
  let literal;
  if ((extension==="mjs"||moduleMode!=="commonjs") && statement.type === "export_statement" && statement.children.some(node => node.type === "default")) {
    literal=statement.childForFieldName("value");
  } else if (extension === "js" && moduleMode!=="module" && statement.type === "expression_statement" && statement.namedChildren.length === 1) {
    const assignment=statement.namedChildren[0]!;
    if (assignment.type !== "assignment_expression" || assignment.childForFieldName("left")?.text !== "module.exports"
      || !assignment.children.some(node => node.type === "=")) return undefined;
    literal=assignment.childForFieldName("right");
  }
  if (literal?.type !== "object") return undefined;
  const result: Record<string, FrameworkConfigValue> = Object.create(null);
  const stringValue = (text: string) => /^(['"])([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\1$/.exec(text)?.[2];
  for(const field of literal.namedChildren.filter(node=>node.type!=="comment")) {
    if(field.type!=="pair") return undefined;
    const keyNode=field.childForFieldName("key"), value=field.childForFieldName("value");
    const key=keyNode?.type==="property_identifier"?keyNode.text:undefined;
    if(!key||!value||Object.hasOwn(result,key)) return undefined;
    if (key==="reactStrictMode"||key==="trailingSlash") {
      if(value.type!=="true"&&value.type!=="false") return undefined;
      result[key]=value.type==="true";
    } else if(key==="output") {
      const output=stringValue(value.text);
      if(output!=="export"&&output!=="standalone")return undefined;
      result[key]=output;
    } else if(key==="pageExtensions") {
      if(value.type!=="array")return undefined;
      const syntax = value.children.filter(node=>node.type!=="comment").slice(1,-1);
      if(syntax.some((node,index)=>index%2===0?node.type!=="string":node.type!==","))return undefined;
      const items=value.namedChildren.filter(node=>node.type!=="comment").map(node=>node.type==="string"?stringValue(node.text):undefined);
      if(!items.length||items.length>32||items.some(item=>!item||item.length>64)||new Set(items).size!==items.length) return undefined;
      result[key]=items as string[];
    } else return undefined;
  }
  return {...result};
}

import type {FrameworkConfigFact} from "./framework.types.js";
import {DEFAULT_NEXT_PAGE_EXTENSIONS, matchRootAppRoute} from "./next-pages-convention.js";

export interface MappedNextScope {
  path:string;
  scope:string;
  routeDirectory:string|null;
  map:FrameworkConfigFact;
  manifest:FrameworkConfigFact;
  config?:FrameworkConfigFact;
  moduleMode:"commonjs"|"module";
}

export function mappedNextScopes(config:readonly FrameworkConfigFact[]):MappedNextScope[]{
  const map=config.find(item=>item.kind==="next-app-root-map");
  if(!map)return [];
  if(!map.complete||!Array.isArray(map.values.applicationRoots))throw new Error("Invalid Next root map");
  return map.values.applicationRoots.map(raw=>{
    const entry=raw as Record<string,FrameworkConfigValue>;
    const path=entry.path, manifestPath=entry.packageJson, directory=entry.routeDirectory, configPath=entry.configPath, moduleMode=entry.moduleMode;
    if((moduleMode!=="commonjs"&&moduleMode!=="module")||typeof path!=="string"||typeof manifestPath!=="string"||(directory!==null&&typeof directory!=="string")||(configPath!==null&&typeof configPath!=="string"))throw new Error("Invalid Next root map");
    const manifest=config.find(item=>item.kind==="package"&&item.relativePath===manifestPath&&item.complete);
    const hasNext=["dependencies","devDependencies"].some(field=>{
      const value=manifest?.values[field];
      const version=value&&typeof value==="object"&&!Array.isArray(value)?(value as Record<string,FrameworkConfigValue>).next:undefined;
      return typeof version==="string"&&version.trim().length>0&&!version.trim().startsWith("npm:");
    });
    if(!manifest||!hasNext)throw new Error("Missing Next dependency evidence: "+manifestPath);
    const literal=configPath===null?undefined:config.find(item=>item.kind==="next"&&item.relativePath===configPath&&item.complete);
    if(configPath!==null&&!literal)throw new Error("framework_config_incomplete: "+configPath);
    const extensions=literal?.values.pageExtensions;
    if(extensions!==undefined&&(!Array.isArray(extensions)||extensions.length!==DEFAULT_NEXT_PAGE_EXTENSIONS.length||!DEFAULT_NEXT_PAGE_EXTENSIONS.every(e=>extensions.includes(e))))throw new Error("Unsupported mapped Next pageExtensions");
    return {path,scope:"app-root:"+path,routeDirectory:directory,map,manifest,config:literal,moduleMode};
  });
}

export function mappedNextRoute(roots:readonly MappedNextScope[], file:string) {
  const root=roots.find(entry=>entry.routeDirectory&&file.startsWith(entry.routeDirectory+"/"));
  if(!root)return undefined;
  const match=matchRootAppRoute("app/"+file.slice(root.routeDirectory!.length+1));
  if(!match)return undefined;
  const kindName=match[2]??match[1]!;
  const parts=(match[2]?match[1]!: "").split("/").filter(Boolean);
  if(parts.some(part=>part.startsWith("_")))return undefined;
  if(parts.some(part=>!(/^[A-Za-z0-9_-]+$|^\[[A-Za-z][A-Za-z0-9_-]*\]$|^\([A-Za-z0-9_-]+\)$/.test(part)))) throw new Error("Unsupported mapped Next route: "+file);
  const routeParts=parts.filter(part=>!part.startsWith("("));
  const normalized=routeParts.map(part=>part.startsWith("[")?"[]":part);
  const terminalKey="next-scoped-shape:"+root.scope+":"+normalized.join("/");
  const parameters=routeParts.flatMap((part,index)=>part.startsWith("[")?[{key:"next-scoped-parameter:"+root.scope+":"+normalized.slice(0,index+1).join("/"),name:part}]:[]);
  return {root,kindName,routePath:"/"+routeParts.join("/"),terminalKey,parameters,inputKeys:[terminalKey,...parameters.map(item=>item.key)]};
}

export function validateMappedNextContenders(roots:readonly MappedNextScope[], files:readonly string[]):void {
  const terminals=new Set<string>(), parameters=new Map<string,string>();
  for(const file of files){
    const route=mappedNextRoute(roots,file);
    if(!route)continue;
    if(route.kindName!=="layout"){
      if(terminals.has(route.terminalKey))throw new Error("Ambiguous scoped Next route: "+route.routePath);
      terminals.add(route.terminalKey);
    }
    for(const parameter of route.parameters){
      const existing=parameters.get(parameter.key);
      if(existing&&existing!==parameter.name)throw new Error("Ambiguous scoped Next parameter: "+route.routePath);
      parameters.set(parameter.key,parameter.name);
    }
  }
}
