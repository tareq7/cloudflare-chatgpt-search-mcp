import{build}from'esbuild';import{readFile,writeFile,mkdir}from'node:fs/promises';import{createHash}from'node:crypto';import{execFileSync}from'node:child_process';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const sourceCommit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const changed=execFileSync('git',['status','--porcelain','--','src','scripts','tests','package.json','package-lock.json','wrangler.jsonc'],{encoding:'utf8'}).trim();if(changed)throw Error('Commit the reviewed release sources before building.');
await mkdir('.release',{recursive:true});
await build({stdin:{contents:"export {default,SearchCoordinator} from './src/index.js';",resolveDir:process.cwd(),sourcefile:'release-entry.js'},bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:'.release/worker.mjs',legalComments:'none',logLevel:'silent'});
const config=await readFile('.release/wrangler.production.jsonc');const parsed=JSON.parse(config);if(parsed.vars.RELEASE_COMMIT!==sourceCommit)throw Error('Release configuration must name the source commit.');
const manifest={source_commit:sourceCommit,bundle_sha256:hash(await readFile('.release/worker.mjs')),config_sha256:hash(config),contract_source_sha256:hash(await readFile('src/server.js')),lockfile_sha256:hash(await readFile('package-lock.json')),built_at:new Date().toISOString(),deployment_id:null};await writeFile('.release/manifest.local.json',JSON.stringify(manifest,null,2));console.log(JSON.stringify(manifest));
