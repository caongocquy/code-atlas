import fs from "node:fs/promises";
import path from "node:path";
import {parseCodeAtlasRepositoryConfig} from "../config/codeatlas-config.js";
import {readRepositoryConfig} from "../../infrastructure/semantic/semantic-config.store.js";
import {resolveRepositoryExcludes} from "../repository/repository-files.js";
import type {FrameworkConfigInput} from "../framework/framework-config.js";
import {createFileHash} from "../repository/file-hash.js";
import {acquireFrameworkConfig} from "./framework-config-acquisition.js";

export const NEXT_ROOT_MAP_FILE = "codeatlas.config.json";
export async function acquireNextAppRootMap(repoPath: string, hashes: ReadonlyMap<string,string>): Promise<FrameworkConfigInput | undefined> {
  // Ordinary config retains the existing JSON.parse contract. Only opt-in
  // mapped roots require the bounded byte-proven framework acquisition.
  const requested=await readRepositoryConfig(repoPath);
  if(!requested.framework)return undefined;
  const hash=hashes.get(NEXT_ROOT_MAP_FILE);
  if(!hash)throw new Error("Unindexed Next application root mapping");
  if(!(await fs.lstat(path.join(repoPath,NEXT_ROOT_MAP_FILE))).isFile())throw new Error("Unsafe Next application root mapping");
  const input=await acquireFrameworkConfig(repoPath,NEXT_ROOT_MAP_FILE,"next-app-root-map",hash);
  if(!Object.hasOwn(input.objectiveValues,"framework"))throw new Error("Next application root mapping changed");
  const config=parseCodeAtlasRepositoryConfig(input.objectiveValues);
  const roots=config.framework?.next.applicationRoots;
  if(!roots)return undefined;
  const exclusions=await resolveRepositoryExcludes(repoPath);
  async function existsSafe(relative:string, directory:boolean):Promise<boolean>{
    let parent=repoPath;
    const segments=relative.split("/");
    for(const [i,segment] of segments.entries()){
      const entries=await fs.readdir(parent);
      const matches=entries.filter(name=>name.toLowerCase()===segment.toLowerCase());
      if(matches.length===0)return false;
      if(matches.length!==1||matches[0]!==segment)throw new Error("Ambiguous Next application path: "+relative);
      parent=path.join(parent,segment);
      const stat=await fs.lstat(parent);
      const expectDirectory=i<segments.length-1||directory;
      if(stat.isSymbolicLink()||(expectDirectory?!stat.isDirectory():!stat.isFile()))throw new Error("Unsafe Next application path: "+relative);
      if(expectDirectory && await fs.lstat(path.join(parent,".git")).then(()=>true,(error:NodeJS.ErrnoException)=>{if(error.code==="ENOENT")return false;throw error}))throw new Error("Nested git root: "+relative);
      if(exclusions.matches(segments.slice(0,i+1).join("/"),expectDirectory))throw new Error("Excluded Next application path: "+relative);
    }
    return true;
  }
  const mapped=[];
  for(const root of roots){
    if(!(await existsSafe(root.path,true))||!(await existsSafe(root.packageJson,false))||!hashes.has(root.packageJson))throw new Error("Missing Next application root or manifest: "+root.path);
    for(let directory=root.path; directory!=="."&&directory!==path.posix.dirname(root.packageJson);directory=path.posix.dirname(directory)){
      const nearer=directory+"/package.json";
      if(await existsSafe(nearer,false))throw new Error("Closer Next package manifest: "+nearer);
    }
    const app=root.path+"/app", src=root.path+"/src/app";
    const routeDirectory=await existsSafe(app,true)?app:await existsSafe(src,true)?src:null;
    const configPaths=[];
    for(const name of ["next.config.js","next.config.mjs","next.config.ts"]){
      const f=root.path+"/"+name;
      if(await existsSafe(f,false)){if(!hashes.has(f))throw new Error("Unindexed Next config: "+f);configPaths.push(f);}
    }
    if(configPaths.length>1)throw new Error("Ambiguous Next config: "+root.path);
    const manifest=await acquireFrameworkConfig(repoPath,root.packageJson,"package",hashes.get(root.packageJson)!);
    const moduleMode=manifest.objectiveValues.type==="module"?"module":"commonjs";
    if(manifest.objectiveValues.type!==undefined&&manifest.objectiveValues.type!=="commonjs"&&manifest.objectiveValues.type!=="module")throw new Error("Unknown mapped Next module mode");
    mapped.push({...root,routeDirectory,configPath:configPaths[0]??null,moduleMode});
  }
  return {...input,objectiveValues:{applicationRoots:mapped}};
}

type InventoryRoot = {path:string;routeDirectory:string|null};
function inventoryRoots(map:FrameworkConfigInput|undefined):InventoryRoot[]{
  return map ? map.objectiveValues.applicationRoots as InventoryRoot[] : [];
}
function potentialRoute(file:string,directory:string):boolean{
  if(!file.startsWith(directory+"/"))return false;
  const parts=file.slice(directory.length+1).split("/");
  return parts.slice(0,-1).every(part=>!part.startsWith("_"))&&/^(?:page|layout|route)\.(?:tsx?|jsx?)$/.test(parts.at(-1)!);
}
function sortInventory(files:Array<[string,string]>):readonly [string,string][]{
  return files.sort((a,b)=>a[0].localeCompare(b[0]));
}
export function expectedMappedNextRouteInventory(hashes:ReadonlyMap<string,string>,map:FrameworkConfigInput|undefined):readonly [string,string][]{
  if(!map)return [];
  const directories=inventoryRoots(map).flatMap(root=>[root.path+"/app",root.path+"/src/app"]);
  return sortInventory([...hashes].filter(([file])=>directories.some(directory=>potentialRoute(file,directory))));
}

/** Re-read only opted-in route trees to bind membership and bytes. Ignored
 * potential contenders in the selected tree are unverified, never read. */
export async function captureMappedNextRouteInventory(repoPath:string,map:FrameworkConfigInput|undefined):Promise<readonly [string,string][]>{
  if(!map)return [];
  const exclusions=await resolveRepositoryExcludes(repoPath);
  const files:Array<[string,string]>=[];
  let visited=0;
  async function visit(relative:string,directory:string,selected:boolean,inheritedExcluded=false):Promise<void>{
    const entries=await fs.readdir(path.join(repoPath,relative),{withFileTypes:true});
    const seen=new Set<string>();
    for(const entry of entries){
      if(++visited>20000)throw new Error("Mapped Next route inventory exceeds budget");
      const file=relative+"/"+entry.name;
      if(entry.isDirectory()&&entry.name.startsWith("_"))continue;
      const excluded=inheritedExcluded||exclusions.matches(file,entry.isDirectory());
      if(excluded&&!selected)continue;
      const folded=entry.name.toLowerCase();
      if(seen.has(folded)||entry.isSymbolicLink()||entry.name===".git")throw new Error("Ambiguous mapped Next route inventory: "+file);
      seen.add(folded);
      if(entry.isDirectory())await visit(file,directory,selected,excluded);
      else if(potentialRoute(file,directory)){
        if(excluded)throw new Error("Unindexed mapped Next route contender: "+file);
        const absolute=path.join(repoPath,file);
        const before=await fs.lstat(absolute);
        if(!before.isFile()||before.size>4*1024*1024)throw new Error("Mapped Next route source exceeds budget or is unsafe: "+file);
        const bytes=await fs.readFile(absolute,"utf8");const after=await fs.lstat(absolute);
        if(!after.isFile()||before.ino!==after.ino||before.dev!==after.dev||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)throw new Error("Mapped Next route source changed: "+file);
        files.push([file,createFileHash(bytes)]);
      }
    }
  }
  async function directoryExists(relative:string):Promise<boolean>{
    const stat=await fs.lstat(path.join(repoPath,relative)).catch((error:NodeJS.ErrnoException)=>{if(error.code==="ENOENT")return undefined;throw error});
    if(!stat)return false;
    if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error("Unsafe mapped Next route directory: "+relative);
    return true;
  }
  for(const root of inventoryRoots(map)){
    for(const directory of [root.path+"/app",root.path+"/src/app"]){
      if(directory.endsWith("/src/app")&&!(await directoryExists(root.path+"/src")))continue;
      if(await directoryExists(directory)){
        const selected=directory===root.routeDirectory;
        const excluded=exclusions.matches(directory,true);
        if(excluded&&!selected)continue;
        await visit(directory,directory,selected,excluded);
      }
    }
  }
  return sortInventory(files);
}
