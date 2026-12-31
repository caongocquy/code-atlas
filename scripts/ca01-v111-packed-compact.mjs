import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const [consumer,output] = process.argv.slice(2);
if(!consumer||!output)throw new Error('Usage: ca01-v111-packed-compact.mjs <consumer> <output.json>');
const packagePath=path.resolve(consumer,'node_modules/@showdar2112/code-atlas/package.json');
const require=createRequire(packagePath), cli=path.join(path.dirname(packagePath),'dist','cli.js');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const fixture=await mkdtemp(path.join(os.tmpdir(),'ca01-v111-compact-'));
const client=new Client({name:'ca01-v111-compact',version:'1'});
delete process.env.CODE_ATLAS_MCP_MODE;
const transport=new StdioClientTransport({command:process.execPath,args:[cli,'mcp'],cwd:fixture,env:{},stderr:'pipe'});
const evidence={node:process.version,platform:process.platform,arch:process.arch,version:require(packagePath).version};
try {
  await writeFile(path.join(fixture,'source.ts'),'export function checkedCompactSymbol() { return 42; }\n');
  execFileSync(process.execPath,[cli,'index','--skip-git','--json'],{cwd:fixture,encoding:'utf8',timeout:60000});
  await client.connect(transport);
  const tools=(await client.listTools()).tools.map(tool=>tool.name).sort();
  assert.deepEqual(tools,['repository_status','search_code','get_symbol','compile_task_context','impact','inspect_change'].sort());
  const status=await client.callTool({name:'repository_status',arguments:{repoPath:fixture}});
  assert.notEqual(status.isError,true,JSON.stringify(status));
  const search=await client.callTool({name:'search_code',arguments:{repoPath:fixture,query:'checkedCompactSymbol',mode:'lexical'}});
  assert.notEqual(search.isError,true,JSON.stringify(search));
  assert.match(JSON.stringify(search.structuredContent),/checkedCompactSymbol/);
  const hidden=await client.callTool({name:'index_repository',arguments:{repoPath:fixture,skipGit:true}});
  assert.equal(hidden.isError,true);
  await writeFile(output,JSON.stringify({...evidence,status:'PASS',tools,hiddenToolRejected:true},null,2)+'\n');
}catch(error){await writeFile(output,JSON.stringify({...evidence,status:'FAIL',error:String(error)},null,2)+'\n');throw error;}
finally{await client.close();await transport.close();await rm(fixture,{recursive:true,force:true});}
