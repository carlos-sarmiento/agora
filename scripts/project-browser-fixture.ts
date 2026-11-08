// Synthetic-only authenticated UI preview. No production data or credentials.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { makeHarness } from '../test/harness.js';
import { buildApp } from '../src/server.js';
import { Staging } from '../src/staging.js';
import { createRenderer } from '../src/render.js';
import { Store } from '../src/store.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
const h = await makeHarness({remote:'none'});
const mapping = createServer((_req,res) => res.end(JSON.stringify([{agora_project:'garden',kazi_id:'K13',name:'Garden planning',status:'active'}])));
await new Promise<void>((resolve) => mapping.listen(0,'127.0.0.1',resolve));
const url = 'http://127.0.0.1:' + (mapping.address() as AddressInfo).port;
const token = join(h.root,'synthetic-token'); await writeFile(token,'synthetic-kazi-token');
const store = new Store({gitops:h.gitops,repoDir:h.repoDir,cacheDir:h.cacheDir,config:{allowed_extensions:[...DEFAULT_ALLOWED_EXTENSIONS],content_expiration_enabled:false},renderer:await createRenderer()});
for (const [project,name,markdown] of [
  ['home','garden-notes.md','# Garden notes\n\nA shared reference for the house and garden projects.\n\n## Spring planting\n\n- Check the east-facing beds before planting.\n- Keep seed records with the garden project.'],
  ['home','linked-reference.md','# Linked reference\n\nA document filed in the main project planning folder, shared with the garden.'],
  ['garden','season-plan.md','# Seasonal plan\n\nA real main-project document in the garden planning folder.'],
  ['garden','overview.md','# Garden project\n\nPlans, planting notes, and references for the coming season.'],
]) await store.publish({project:project!,name:name!,content:Buffer.from(markdown!),description:'Synthetic project-link preview',ttl_days:7},'preview');
await store.setProjects('home/garden-notes.md',['garden'],'preview');
await store.organize((org) => {
  org.locations['home/linked-reference.md'] = {project:'home',folder:'plans',name:'linked-reference.md'};
  org.locations['garden/season-plan.md'] = {project:'garden',folder:'plans',name:'season-plan.md'};
},'preview');
await store.setProjects('home/linked-reference.md',['garden'],'preview');
const config = {public_origin:'https://agora-project-preview.example.com',port:8793,data_dir:h.root,content_expiration_enabled:false,default_ttl: 7 * 86_400_000,max_ttl: 30 * 86_400_000,staging_claim: 30 * 60_000,max_upload_mb:32,allowed_extensions:[...DEFAULT_ALLOWED_EXTENSIONS],git:{remote:'',branch:'master',ssh_key_path:''},agents:[{name:'preview',token:'synthetic-browser-token'}],kazi:{base_url:url,web_url:'https://kazi.example.test',token_file:token,refresh_interval:300_000,timeout:3000}};
const built = buildApp({config,store,gitops:h.gitops,staging:new Staging({stagingDir:join(h.root,'staging'),claimMs: 30 * 60_000}),repoDir:h.repoDir,version:'preview',now:Date.now});
await built.knowledge.kazi.ensureFresh();
const server = serve({hostname:'127.0.0.1',port:8793,fetch:(request) => {
  const headers = new Headers(request.headers); headers.set('authorization','Bearer synthetic-browser-token');
  return built.app.fetch(new Request(request,{headers}));
}});
console.log('Synthetic project preview ready at http://127.0.0.1:8793/library?project=garden and /home/garden-notes.md');
for (const signal of ['SIGTERM','SIGINT'] as const) process.on(signal,() => {
  server.close(); mapping.closeAllConnections(); mapping.close();
  void built.knowledge.close().then(() => h.cleanup()).then(() => process.exit(0));
});
