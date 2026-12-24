import assert from "node:assert/strict";
import test from "node:test";
import {parseCodeAtlasRepositoryConfig} from "../src/core/config/codeatlas-config.js";
import {parseMappedLiteralNextConfig} from "../src/core/framework/next-application-roots.js";

const root = (path: string, packageJson = "package.json") => ({path, packageJson});
const config = (applicationRoots: unknown) => ({version: 1, framework: {next: {applicationRoots}}});
test("typed Next roots are explicit, canonical, and non-overlapping", () => {
  assert.deepEqual(parseCodeAtlasRepositoryConfig(config([root("website")])).framework?.next.applicationRoots, [root("website")]);
  assert.equal(parseCodeAtlasRepositoryConfig({version:1}).framework, undefined);
  for (const roots of [[root("../website")], [root("/website")], [root("C:/website")], [root("foo\\bar")], [root("app/site")], [root("src/app/site")], [root("foo"),root("foo/bar")], [root("Foo"),root("foo")], [root("foo","other/package.json")], [root("foo","foo/not-package.json")], [], Array.from({length:33},(_,i)=>root("root"+i)), [{...root("foo"),unknown:true}]]) {
    assert.throws(()=>parseCodeAtlasRepositoryConfig(config(roots)), undefined, JSON.stringify(roots));
  }
});
test("mapped literal Next configs never evaluate arbitrary code", () => {
  assert.deepEqual(parseMappedLiteralNextConfig("module.exports = {reactStrictMode:true,trailingSlash:true,output:'export'};","js"),{reactStrictMode:true,trailingSlash:true,output:"export"});
  assert.deepEqual(parseMappedLiteralNextConfig("export default {};","mjs"),{});
  for(const s of ["module.exports = {...settings};","module.exports = {trailingSlash:process.env.X};","module.exports = {trailingSlash:true,trailingSlash:false};","module.exports = {get output(){return 'export'}};","module.exports = {}; throw Error('must not execute');","module.exports = {rewrites(){return []}};","module.exports = {pageExtensions:['tsx',,'ts','jsx','js']};","module.exports += {};","export default {unknown:true};","export const conf={};"]) assert.equal(parseMappedLiteralNextConfig(s,"js"),undefined,s);
});
