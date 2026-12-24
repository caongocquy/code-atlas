import assert from "node:assert/strict";
import test from "node:test";
import {mkdir,mkdtemp,rm,writeFile,symlink} from "node:fs/promises";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {indexRepository,syncRepository,reindexRepository} from "../src/core/indexing/index-pipeline.service.js";
import {AtlasStore} from "../src/storage/atlas/atlas.store.js";
import {reactNextAdapter} from "../src/core/framework/adapters/react-next.js";
import {silentProgressRunner} from "../src/core/progress/silent-progress-runner.js";
import {getRepositoryIdentity} from "../src/core/repository/repository-identity.js";

const page="export default function Page(){return <div/>;}";
const pkg=JSON.stringify({devDependencies:{next:"^14.1.0"}});
const map=(...roots:string[])=>JSON.stringify({version:1,framework:{next:{applicationRoots:roots.map(path=>({path,packageJson:"package.json"}))}}});
async function fixture(run:(root:string)=>Promise<void>){const root=await mkdtemp(path.join(tmpdir(),"atlas-next-scope-"));try{await run(root)}finally{await rm(root,{recursive:true,force:true})}}
async function put(root:string,file:string,source:string){await mkdir(path.dirname(path.join(root,file)),{recursive:true});await writeFile(path.join(root,file),source)}
async function routes(root:string,op=indexRepository){
 const r=await op(root,{skipGit:true,includeSemantic:false});
 assert.equal(r.kind,"published",r.kind==="failed"?r.failure.message:undefined);
 const store=new AtlasStore(path.join(root,".codeatlas","atlas.db"));
 try{return store.loadFramework(getRepositoryIdentity(root).id)?.entities.filter(e=>e.ref.framework==="next").map(e=>({key:JSON.parse(e.ref.logicalKey),refs:e.provenance.refs.map(ref=>ref.relativePath).sort()}))??[]}
 finally{store.close()}
}
test("explicit nested application maps ancestor dependency and static CJS src/app",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/next.config.js","module.exports = {reactStrictMode:true,trailingSlash:true,output:'export'};");
 await put(root,"website/src/app/account/page.tsx",page);
 assert.deepEqual(await routes(root),[{key:["app-root:website","app","/account",null,[],null],refs:["codeatlas.config.json","package.json","website/next.config.js","website/src/app/account/page.tsx"]}]);
}));
test("same URL in two nested scopes and legacy root remains distinct",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("apps/a","apps/b"));
 for(const dir of ["app","apps/a/app","apps/b/app"])await put(root,dir+"/account/page.tsx",page);
 const result=await routes(root);
 assert.deepEqual(result.map(e=>e.key[0]).sort(),["app-root:apps/a","app-root:apps/b","root"]);
 assert.ok(result.every(e=>e.key[2]==="/account"));
}));
test("mapped app directory precedes src/app even without route and map changes sync",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/src/app/account/page.tsx",page);
 assert.equal((await routes(root)).length,1);
 await put(root,"website/app/help.ts","export const help = 1;");
 assert.deepEqual(await routes(root,syncRepository),[]);
 await rm(path.join(root,"website/app"),{recursive:true});
 assert.equal((await routes(root,syncRepository)).length,1);
 await rm(path.join(root,"codeatlas.config.json"));
 assert.deepEqual(await routes(root,syncRepository),[]);
}));

test("mapped route edit does not reanalyze siblings through shared config provenance",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("apps/a","apps/b"));
 for(const dir of ["apps/a/app","apps/b/app"])await put(root,dir+"/account/page.tsx",page);
 await routes(root);
 await put(root,"apps/a/app/account/page.tsx","export default function Page(){return <span/>;}");
 const original=reactNextAdapter.analyze;
 let analyzed: string[]=[];
 reactNextAdapter.analyze=ctx=>{analyzed=ctx.facts.map(item=>item.relativePath);return original(ctx)};
 try{
   const updated=await syncRepository(root,{skipGit:true,includeSemantic:false});
   assert.equal(updated.kind,"published");
   assert.deepEqual(updated.kind==="published"?updated.incrementalPlan.framework.dirtyPaths:[],["apps/a/app/account/page.tsx"]);
   assert.deepEqual(analyzed,["apps/a/app/account/page.tsx"]);
 }finally{reactNextAdapter.analyze=original}
}));
test("invalid or changed mapped scope retains last-good generation",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"website/src/app/account/page.tsx",page);
 await put(root,"codeatlas.config.json",map("website"));await put(root,"website/next.config.js","module.exports={};");
 await routes(root);
 const old=new AtlasStore(path.join(root,".codeatlas","atlas.db"),{readOnly:true});
 const id=getRepositoryIdentity(root).id, generation=old.getActiveGenerationId(id);old.close();
 await put(root,"website/src/app/account/page.tsx","export default function Page(){return <span/>;}");
 let changed=false;
 const result=await syncRepository(root,{skipGit:true,includeSemantic:false,progress:{...silentProgressRunner,update:(message:string)=>{
    if(message==="Writing index results"&&!changed){changed=true;writeFileSync(path.join(root,"website/next.config.js"),"module.exports = process.env.UNSAFE;");}
 }}});
 assert.equal(changed,true,result.kind==="failed"?result.failure.message:undefined);
 assert.equal(result.kind,"failed");
 const store=new AtlasStore(path.join(root,".codeatlas","atlas.db"),{readOnly:true});
 try{assert.equal(store.getActiveGenerationId(id),generation)}finally{store.close()}
}));
test("mapped symlink, intervening package and duplicate configs fail closed",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"website/app/page.tsx",page);
 await symlink("website",path.join(root,"alias"));
 await put(root,"codeatlas.config.json",map("alias"));
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
 await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/package.json","{}");
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
 await rm(path.join(root,"website/package.json"));
 await put(root,"website/next.config.js","module.exports={};");
 await put(root,"website/next.config.mjs","export default {};");
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
}));

test("scoped own manifest ESM dynamic route, topology edits equal cold rebuild",()=>fixture(async root=>{
 const own=JSON.stringify({version:1,framework:{next:{applicationRoots:[{path:"website",packageJson:"website/package.json"}]}}});
 await put(root,"codeatlas.config.json",own);
 await put(root,"website/package.json",pkg);await put(root,"website/next.config.mjs","export default {};");
 await put(root,"website/app/blog/[slug]/page.tsx",page);
 const first=await routes(root);
 assert.equal(first[0]?.key[2],"/blog/[slug]");
 const noOp=await syncRepository(root,{skipGit:true,includeSemantic:false});
 assert.equal(noOp.kind,"published");assert.equal(noOp.kind==="published"&&noOp.generationReused,true);
 await put(root,"website/app/shop/[id]/page.tsx",page);await rm(path.join(root,"website/app/blog"),{recursive:true});
 const changed=await routes(root,syncRepository);assert.equal(changed[0]?.key[2],"/shop/[id]");
 assert.deepEqual(changed,await routes(root,reindexRepository));
}));
test("unmapped literal nested config still unsupported and missing Next proof rejects mapping",()=>fixture(async root=>{
 await put(root,"website/app/page.tsx",page);await put(root,"website/next.config.mjs","export default {};");
 await put(root,"package.json",pkg);
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
 await put(root,"codeatlas.config.json",map("website"));await put(root,"package.json","{}");
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("Website"));
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
}));

test("corrupt persisted scoped root marker is not a valid framework snapshot",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));await put(root,"website/app/page.tsx",page);
 await routes(root);
 const file=path.join(root,".codeatlas","atlas.db"), id=getRepositoryIdentity(root).id;
 const db=new DatabaseSync(file);
 try{
   const row=db.prepare("SELECT config_json FROM generation_framework_state WHERE repository_id=?").get(id) as {config_json:string};
   const config=JSON.parse(row.config_json);const marker=config.find((c:{kind:string})=>c.kind==="next-app-root-map");
   marker.values.applicationRoots[0].routeDirectory="../escape";
   db.prepare("UPDATE generation_framework_state SET config_json=? WHERE repository_id=?").run(JSON.stringify(config),id);
 }finally{db.close()}
 const s=new AtlasStore(file,{readOnly:true});try{assert.equal(s.loadFramework(id),undefined)}finally{s.close()}
}));

test("cold malformed scoped TypeScript route fails closed",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/app/account/route.ts","export function GET( {");
 await put(root,"website/app/good/page.tsx",page);
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
}));
test("same scoped URL through route groups or page and handler never merges exact evidence",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/app/(a)/account/page.tsx",page);await routes(root);
 await put(root,"website/app/(b)/account/page.tsx",page);
 assert.equal((await syncRepository(root,{skipGit:true})).kind,"failed");
 await rm(path.join(root,"website/app/(b)"),{recursive:true});
 assert.equal((await routes(root,syncRepository)).length,1);
 await put(root,"website/app/(a)/account/route.ts","export function GET(){return 1;}");
 assert.equal((await syncRepository(root,{skipGit:true})).kind,"failed");
}));
test("same scoped dynamic shape rejects conflicting parameter names",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/app/blog/[slug]/page.tsx",page);await put(root,"website/app/blog/[id]/page.tsx",page);
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
}));
test("ignored or symlinked opt-in mapping cannot be silently omitted",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"website/app/page.tsx",page);
 await put(root,"codeatlas.config.json",map("website"));await put(root,".gitignore","codeatlas.config.json\n");
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
 await rm(path.join(root,".gitignore"));await rm(path.join(root,"codeatlas.config.json"));
 await put(root,"mapping.json",map("website"));await symlink("mapping.json",path.join(root,"codeatlas.config.json"));
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
}));
test("ordinary no-map config retains legacy JSON.parse behavior",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"app/page.tsx",page);
 await put(root,"codeatlas.config.json",'{"version":1,"version":1,"architecture":{"metadata":"'+ "x".repeat(270000)+'"}}');
 assert.equal((await routes(root)).length,1);
}));

test("late opt-in config cannot publish an unmapped generation",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"website/app/account/page.tsx",page);
 let changed=false;
 const result=await indexRepository(root,{skipGit:true,includeSemantic:false,progress:{...silentProgressRunner,update:message=>{
   if(message==="Writing index results"&&!changed){changed=true;writeFileSync(path.join(root,"codeatlas.config.json"),map("website"));}
 }}});
 assert.equal(changed,true);assert.equal(result.kind,"failed");
}));
test("late new scoped contender or changed route bytes rejects candidate and preserves last good",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/app/(a)/account/page.tsx",page);await put(root,"website/app/(b)/account/other.ts","export const other=1;");
 await routes(root);
 let changed=false;await put(root,"website/app/(a)/account/page.tsx","export default function Page(){return <span/>;}");
 const late=await syncRepository(root,{skipGit:true,includeSemantic:false,progress:{...silentProgressRunner,update:message=>{
    if(message==="Writing index results"&&!changed){changed=true;writeFileSync(path.join(root,"website/app/(b)/account/page.tsx"),page);}
 }}});
 assert.equal(changed,true);assert.equal(late.kind,"failed");
 await rm(path.join(root,"website/app/(b)/account/page.tsx"));changed=false;
 const edited=await syncRepository(root,{skipGit:true,includeSemantic:false,progress:{...silentProgressRunner,update:message=>{
    if(message==="Writing index results"&&!changed){changed=true;writeFileSync(path.join(root,"website/app/(a)/account/page.tsx"),"export default function broken( {");}
 }}});
 assert.equal(changed,true);assert.equal(edited.kind,"failed");
}));
test("mapped JS config respects manifest module mode",()=>fixture(async root=>{
 await put(root,"package.json",JSON.stringify({type:"module",devDependencies:{next:"14.1.0"}}));await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/app/page.tsx",page);await put(root,"website/next.config.js","module.exports={};");
 assert.equal((await indexRepository(root,{skipGit:true})).kind,"failed");
 await put(root,"website/next.config.js","export default {};");
 assert.equal((await routes(root)).length,1);
}));

test("route removed after scan cannot reuse stale mapped generation",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/app/page.tsx",page);await put(root,"website/src/app/page.tsx",page);
 const scip={discover:async()=>({status:"unavailable" as const}),index:async()=>[]};
 const first=await indexRepository(root,{skipGit:true,includeSemantic:false,scipIndexer:scip});
 assert.equal(first.kind,"published");
 let removed=false;
 const second=await syncRepository(root,{skipGit:true,includeSemantic:false,scipIndexer:{...scip,discover:async()=>{
   await rm(path.join(root,"website/app/page.tsx"));removed=true;return {status:"unavailable" as const};
 }}});
 assert.equal(removed,true);assert.equal(second.kind,"failed");
 const store=new AtlasStore(path.join(root,".codeatlas","atlas.db"),{readOnly:true});
 try{assert.equal(store.getActiveGenerationId(getRepositoryIdentity(root).id),first.kind==="published"?first.generationId:undefined)}finally{store.close()}
}));

test("ignored potential scoped route fails closed while private folders are nonroutes",()=>fixture(async root=>{
 await put(root,"package.json",pkg);await put(root,"codeatlas.config.json",map("website"));
 await put(root,"website/app/(a)/account/page.tsx",page);
 await put(root,"website/app/_private/page.tsx",page);
 const routesNow=await routes(root);assert.equal(routesNow.length,1);
 await put(root,"website/app/(b)/account/page.tsx",page);await put(root,".gitignore","website/app/(b)/account/page.tsx\n");
 const failed=await syncRepository(root,{skipGit:true});
 assert.equal(failed.kind,"failed");
 if(failed.kind==="failed")assert.match(failed.failure.message,/Unindexed mapped Next route contender/);
}));
