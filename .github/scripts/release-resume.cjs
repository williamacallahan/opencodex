#!/usr/bin/env node
'use strict';

// The operator attests that this version was published from this source.
// Registry metadata and GitHub state are consistency checks, not provenance.
// Call from trusted workflow code with the release lock held; repeat immediately
// before release creation and asset attachment. This helper never publishes npm.
// Asset receipts must come from the trusted verify-release job in this workflow;
// this helper does not authenticate an arbitrary receipt file.
const { lstatSync, readFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { compareVersions } = require('./release-history.cjs');
const { repositoryIdentity } = require('./release-evidence.cjs');
const PACKAGE = '@bitkyc08/opencodex';
const REGISTRY = 'https://registry.npmjs.org/%40bitkyc08%2Fopencodex';
const SHA = /^[a-f0-9]{40}$/, DIGEST = /^[a-f0-9]{64}$/;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-preview\.\d{8}\.\d+)?$/;
function must(condition, message) { if (!condition) throw new Error(message); }
function timestamp(value) {
  const time = Date.parse(value);
  must(typeof value === 'string' && Number.isFinite(time) && new Date(time).toISOString() === value, 'invalid npm publication time');
  return time;
}
const MAX_ETAG_CACHE_ENTRIES = 200;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_DELAY_MS = 15_000;
const SAFE_ETAG = /^(?:W\/)?"[^"\r\n]{1,512}"$/;
const defaultSleep = ms => new Promise(resolveTimer => setTimeout(resolveTimer, ms));

function isRateLimitedResponse(status, headers) {
  if (status === 429) return true;
  if (status !== 403) return false;
  return headers?.get?.('x-ratelimit-remaining') === '0' || Boolean(headers?.get?.('retry-after'));
}

function rateLimitDelayMs(headers, attempt, nowMs = Date.now()) {
  const retryAfter = headers?.get?.('retry-after');
  let rawMs;
  if (retryAfter !== null && retryAfter !== undefined) {
    const sec = Number(retryAfter);
    if (Number.isFinite(sec) && sec >= 0) rawMs = sec * 1000;
    else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed)) rawMs = Math.max(0, parsed - nowMs);
    }
  }
  if (rawMs === undefined && headers?.get?.('x-ratelimit-remaining') === '0') {
    const resetSec = Number(headers?.get?.('x-ratelimit-reset'));
    if (Number.isFinite(resetSec)) rawMs = Math.max(0, resetSec * 1000 - nowMs + 1000);
  }
  if (rawMs === undefined) rawMs = 1000 * Math.pow(2, attempt);
  return Math.max(250, Math.min(MAX_RATE_LIMIT_DELAY_MS, rawMs));
}

function setBoundedCacheEntry(cache, key, value) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_ETAG_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

async function requestJson(fetchImpl,url,token,api,allow404 = false,clientOpts = {}) {
  const github = url === api || url.startsWith(api + '/');
  must(github || url === REGISTRY, 'unexpected evidence endpoint');
  const etagCache = clientOpts.etagCache instanceof Map ? clientOpts.etagCache : null;
  const sleep = typeof clientOpts.sleep === 'function' ? clientOpts.sleep : defaultSleep;
  const maxRetries = Number.isInteger(clientOpts.maxRetries) && clientOpts.maxRetries >= 0 ? clientOpts.maxRetries : MAX_RATE_LIMIT_RETRIES;

  for (let attempt = 0; ; attempt++) {
    const headers = github ? {Authorization:`Bearer ${token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'} : {Accept:'application/json'};
    const cached = etagCache?.get(url);
    if (cached) headers['If-None-Match'] = cached.etag;
    let response;
    try {
      response = await fetchImpl(url,{headers,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000)});
    } catch { throw new Error('evidence request failed'); }
    if (response.status === 304 && cached) {
      const refreshed = response.headers?.get?.('etag');
      if (refreshed && SAFE_ETAG.test(refreshed)) cached.etag = refreshed;
      return cached.data;
    }
    if (allow404 && response.status === 404) return null;
    if (!response.ok && attempt < maxRetries && isRateLimitedResponse(response.status, response.headers)) {
      await sleep(rateLimitDelayMs(response.headers, attempt));
      continue;
    }
    must(response.ok, `evidence request failed (${response.status})`);
    const length = response.headers.get('content-length');
    must(!length || (/^\d+$/.test(length) && Number(length) <= 20*1024*1024), 'evidence too large');
    let size = 0; const chunks = [];
    must(response.body, 'empty evidence response');
    for await (const chunk of response.body) { size += chunk.length; must(size <= 20*1024*1024, 'evidence too large'); chunks.push(chunk); }
    let parsed;
    try { parsed = JSON.parse(Buffer.concat(chunks,size).toString('utf8')); }
    catch { throw new Error('invalid JSON evidence'); }
    const etag = response.headers?.get?.('etag');
    if (etagCache && etag && SAFE_ETAG.test(etag)) {
      setBoundedCacheEntry(etagCache, url, { etag, data: parsed });
    }
    return parsed;
  }
}
async function pages(fetchImpl,token,api,path,clientOpts = {}) {
  const result=[];
  for (let page=1;page<=100;page++) {
    const list=await requestJson(fetchImpl,`${api}/${path}?per_page=100&page=${page}`,token,api,false,clientOpts);
    must(Array.isArray(list) && list.length<=100, 'invalid GitHub pagination');
    result.push(...list);
    if (list.length<100) return result;
  }
  throw new Error('GitHub pagination limit exceeded');
}
function registryCheck(data,version,sourceSha,now) {
  must(data?.name===PACKAGE && data.versions && typeof data.versions==='object' && !Array.isArray(data.versions) && data.time && typeof data.time==='object' && data['dist-tags'] && typeof data['dist-tags']==='object' && !Array.isArray(data['dist-tags']), 'invalid npm history');
  const entries=Object.entries(data.versions);
  must(entries.length>0 && entries.length<=10000 && Object.hasOwn(data.versions,version), 'npm version is missing');
  const published=timestamp(data.time[version]); must(published<=now,'future npm publication');
  for (const [v,metadata] of entries) {
    must(metadata?.name===PACKAGE && metadata.version===v, 'invalid npm version identity');
    const time=timestamp(data.time[v]);
    must(time<=now && (v===version || time<published), 'newer or ambiguous npm publication floor');
    must(compareVersions(v,version)<=0, 'newer npm version floor');
  }
  for (const value of Object.values(data['dist-tags'])) must(typeof value==='string' && Object.hasOwn(data.versions,value), 'unknown npm dist-tag');
  must(data.versions[version].gitHead===sourceSha, 'npm gitHead mismatch');
}
function tagCheck(tags,version,sourceSha) {
  let found=false; const seen=new Set();
  for (const tag of tags) {
    must(typeof tag?.name==='string' && !seen.has(tag.name) && SHA.test(tag.commit?.sha || ''), 'unknown or duplicate git tag');
    seen.add(tag.name);
    if (!/^v\d/.test(tag.name)) continue;
    const v=tag.name.slice(1);
    must(compareVersions(v,version)<=0, 'newer git tag floor');
    if (v===version) { must(tag.commit.sha===sourceSha, 'git tag source mismatch'); found=true; }
  }
  return found;
}
function checkAssets(receipt,release,assets,version,sourceSha,repository) {
  must(receipt && receipt.version===version && receipt.sha===sourceSha && receipt.repo===repository && receipt.assets && typeof receipt.assets==='object' && !Array.isArray(receipt.assets), 'verified asset receipt mismatch');
  const expected=receipt.assets, names=Object.keys(expected), seen=new Set();
  must(names.length>0, 'empty verified asset receipt');
  for (const name of names) must(name && name!=='.' && name!=='..' && !/[\x00-\x1f\x7f/\\]/.test(name) && DIGEST.test(expected[name]), 'invalid verified asset receipt');
  for (const asset of assets) {
    must(asset && typeof asset.name==='string' && !seen.has(asset.name) && Object.hasOwn(expected,asset.name) && asset.state==='uploaded' && asset.digest===`sha256:${expected[asset.name]}`, 'existing release asset mismatch');
    seen.add(asset.name);
  }
  const missing=names.filter(name=>!seen.has(name)).sort();
  must(!release || release.draft || missing.length===0, 'published release missing verified assets');
  return {reuseAssets:[...seen].sort(),missingAssets:missing};
}
async function collectResumeDecision({version,sourceSha,channel,token,repository,repositoryId,fetchImpl=fetch,now=Date.now,assetReceipt,sleep=defaultSleep}) {
  const identity=repositoryIdentity(repository,String(repositoryId));
  const api=`https://api.github.com/repos/${identity.repository}`;
  must(typeof version==='string' && VERSION.test(version) && SHA.test(sourceSha || '') && channel===(version.includes('-')?'preview':'stable'), 'explicit version, source and matching channel are required');
  must(typeof token==='string' && token.length>0 && typeof fetchImpl==='function', 'GH_TOKEN is required');
  const clock=now(); must(Number.isFinite(clock), 'invalid clock');
  const clientOpts={etagCache:new Map(),sleep};
  const repo=await requestJson(fetchImpl,api,token,api,false,clientOpts);
  must(repo?.id===identity.repositoryId && repo.full_name===identity.repository, 'repository identity mismatch');
  const read=async()=> {
    const [registry,tags,release]=await Promise.all([
      requestJson(fetchImpl,REGISTRY,token,api,false,clientOpts),pages(fetchImpl,token,api,'tags',clientOpts),
      requestJson(fetchImpl,`${api}/releases/tags/v${version}`,token,api,true,clientOpts),
    ]);
    registryCheck(registry,version,sourceSha,clock);
    const tagExists=tagCheck(tags,version,sourceSha);
    if (release!==null) must(Number.isSafeInteger(release.id) && release.id>0 && release.tag_name===`v${version}` && typeof release.draft==='boolean' && release.prerelease===(channel==='preview'), 'invalid GitHub release evidence');
    const assets=assetReceipt!==undefined && release ? await pages(fetchImpl,token,api,`releases/${release.id}/assets`,clientOpts) : [];
    return {registry,tags,release,assets,tagExists};
  };
  const first=await read(), second=await read();
  must(isDeepStrictEqual(first,second), 'publication evidence changed while checking');
  const result={version,sourceSha,channel,publishNpm:false,tagExists:first.tagExists,releaseExists:first.release!==null,assetsChecked:assetReceipt!==undefined};
  if (assetReceipt!==undefined) Object.assign(result,checkAssets(assetReceipt,first.release,first.assets,version,sourceSha,identity.repository));
  return result;
}
async function main() {
  const [command,version,sourceSha,channel,receiptPath,...extra]=process.argv.slice(2);
  must((command==='check' && !receiptPath && !extra.length) || (command==='check-assets' && receiptPath && !extra.length), 'usage: release-resume.cjs check <version> <source-sha> <stable|preview> | check-assets <version> <source-sha> <stable|preview> <verified-receipt.json>');
  let assetReceipt;
  if (command==='check-assets') {
    const stat=lstatSync(receiptPath); must(stat.isFile() && !stat.isSymbolicLink() && stat.size<=1024*1024, 'invalid verified receipt file');
    assetReceipt=JSON.parse(readFileSync(receiptPath,'utf8'));
  }
  const result=await collectResumeDecision({version,sourceSha,channel,token:process.env.GH_TOKEN,repository:process.env.GITHUB_REPOSITORY,repositoryId:process.env.GITHUB_REPOSITORY_ID,assetReceipt});
  process.stdout.write(JSON.stringify(result)+'\n');
}
if (require.main===module) main().catch(error=>{console.error(error.message);process.exitCode=1;});
module.exports={collectResumeDecision};
