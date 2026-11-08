import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { type AddressInfo } from 'node:net';
import { makeHarness, type Harness } from './harness.js';
import { Knowledge } from '../src/knowledge.js';
import { Store } from '../src/store.js';
import { organize, organizeSchema } from '../src/knowledge-tools.js';
import type { Config } from '../src/config.js';
import { DEFAULT_ALLOWED_EXTENSIONS } from '../src/names.js';
import { buildMcpServer } from '../src/mcp-tools.js';
import { Staging } from '../src/staging.js';
import { buildApp } from '../src/server.js';
import { writeRenderCache } from '../src/render.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

let h: Harness, k: Knowledge, config: Config;
let http: Server | undefined;
beforeEach(async () => {
  h = await makeHarness({ remote: 'none' });
  config = {
    public_origin: 'http://localhost:8700', port: 8700, data_dir: h.root,
    content_expiration_enabled: false, default_ttl: 7 * 86_400_000, max_ttl: 30 * 86_400_000,
    staging_claim: 30 * 60_000, max_upload_mb: 32,
    allowed_extensions: [...DEFAULT_ALLOWED_EXTENSIONS],
    git: { remote: '', branch: 'master', ssh_key_path: '' },
    agents: [{ name: 'test', token: 'test-token-1234567890' }],
  };
  k = new Knowledge(h.store, config);
});
afterEach(async () => {
  await k.close();
  if (http) { http.closeAllConnections(); await new Promise<void>((resolve) => http!.close(() => resolve())); http = undefined; }
  await h.cleanup();
});
async function publish(project: string, name = 'note.md') {
  return h.store.publish({ project, name, content: Buffer.from('Orchids reference'), description: 'Reference', ttl_days: 7 }, 'test');
}
async function set(projects: string[], id = 'home/note.md') {
  return organize(k, organizeSchema.parse({ action: 'set_projects', id, projects }), 'test');
}
describe('additional project memberships', () => {
  it('deduplicates, excludes the main project, persists across edits, moves, rename, and index rebuild', async () => {
    await publish('home'); await publish('garden');
    await set(['home', 'garden', 'garden']);
    expect(await k.projectMetadata('home/note.md')).toEqual({main_project:'home', projects:[{name:'home',kazi:null},{name:'garden',kazi:null}], kazi_status:'disabled'});
    const sidecar = join(h.repoDir, '.index/home/note.md.json');
    expect(JSON.parse(await readFile(sidecar, 'utf8')).additional_projects).toEqual(['garden']);
    expect(execFileSync('git', ['-C',h.repoDir,'show','HEAD:.index/home/note.md.json'],{encoding:'utf8'})).toContain('garden');
    const read = await k.read('home/note.md');
    await h.store.publish({project:'home',name:'note.md',content:Buffer.from('Orchids updated'),overwrite:true,expected_revision:read.revision,ttl_days:7},'test');
    await organize(k, organizeSchema.parse({action:'move_document',id:'home/note.md',project:'archive',folder:'plans',name:'renamed.md'}),'test');
    await h.gitops.recover(); await h.store.rebuildIndex();
    expect(await k.read('home/note.md')).toMatchObject({main_project:'archive',name:'renamed.md', projects:[{name:'archive',kazi:null},{name:'garden',kazi:null}]});
    expect((await k.browse('garden')).items.filter((e) => e.type === 'document')).toHaveLength(2);
    expect((await k.search('Orchids','garden')).results.map((e) => e.id)).toContain('home/note.md');
    await set([]);
    expect((await k.projectMetadata('home/note.md')).projects).toHaveLength(1);
  });
  it('preserves gallery memberships when reloading and moving the gallery', async () => {
    await publish('garden');
    const bin = join(h.root,'image.bin');
    await writeFile(bin, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="green"/></svg>');
    await h.store.createGallery({project:'home',name:'album',title:'Album',description:'Reference',metadata:{},ttlDays:7,images:[{index:0,name:'image.svg',uploadHandle:'test',binPath:bin,claimedPath:bin+'.claimed',caption:null,alt:null,group:null,metadata:{}}]},'test');
    await set(['garden'],'home/gallery/album');
    await organize(k,organizeSchema.parse({action:'move_document',id:'home/gallery/album',project:'archive',name:'renamed-album'}),'test');
    await h.store.rebuildIndex();
    expect(await k.projectMetadata('home/gallery/album')).toMatchObject({main_project:'archive',projects:[{name:'archive',kazi:null},{name:'garden',kazi:null}]});
    expect((await k.browse('garden')).items.filter((e) => 'id' in e && e.id === 'home/gallery/album')).toHaveLength(1);
  });
  it.each(['mixed names','non-array','null'])('keeps content indexed and sidecars untouched with %s optional memberships', async (kind) => {
    await publish('home'); await publish('garden'); await publish('gone');
    await h.store.remove('gone','note.md','test');
    await organize(k,organizeSchema.parse({action:'create_folder',project:'folder-only',folder:'refs'}),'test');
    const bin = join(h.root,'image.bin');
    await writeFile(bin,'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    await h.store.createGallery({project:'home',name:'album',title:'Album',description:'Reference',metadata:{},ttlDays:7,images:[{index:0,name:'image.svg',uploadHandle:'test',binPath:bin,claimedPath:bin+'.claimed',caption:null,alt:null,group:null,metadata:{}}]},'test');
    const raw = kind === 'mixed names'
      ? ['garden','../private-content','gone','missing-secret-project',123,null,'folder-only','garden']
      : kind === 'null' ? null : {secret:'private-content'};
    const sidecars = ['.index/home/note.md.json','.index/home/image.svg.json','.galleries/home/album.json'];
    const original = new Map<string,string>();
    for (const path of sidecars) {
      const meta = JSON.parse(await readFile(join(h.repoDir,path),'utf8'));
      const bytes = JSON.stringify({...meta,additional_projects:raw});
      await writeFile(join(h.repoDir,path),bytes); original.set(path,bytes);
    }
    await h.gitops.addAll(sidecars); await h.gitops.commit('fixture: imported optional memberships');
    const revision = h.repoRev();
    const warn = vi.spyOn(console,'warn').mockImplementation(() => {});
    try {
      await h.gitops.recover(); await h.store.rebuildIndex();
      const expected = kind === 'mixed names' ? ['garden','folder-only'] : [];
      expect(h.store.get('home','note.md')?.additional_projects).toEqual(raw);
      expect((await h.store.responseMetadata(h.store.get('home','note.md')!)).additional_projects).toEqual(expected);
      expect(h.store.get('home','image.svg')?.additional_projects).toEqual(raw);
      expect((await h.store.responseMetadata(h.store.get('home','image.svg')!)).additional_projects).toEqual(expected);
      expect(h.store.getGallery('home','album')?.additional_projects).toEqual(raw);
      expect((await h.store.responseMetadata(h.store.getGallery('home','album')!)).additional_projects).toEqual(expected);
      expect(h.store.getGallery('home','album')?.images).toHaveLength(1);
      const server = buildMcpServer('test',{config,store:h.store,staging:new Staging({stagingDir:join(h.root,'staging'),claimMs: 30 * 60_000}),repoDir:h.repoDir,now:h.now},'test');
      const client = new Client({name:'test',version:'1'});
      const [a,b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
      try {
        for (const tool of ['get_artifact','list_artifacts','get_gallery','list_galleries']) {
          const result = await client.callTool({name:tool,arguments:{project:'home',...(tool === 'get_artifact' ? {name:'note.md'} : tool === 'get_gallery' ? {name:'album'} : {})}});
          expect(result.isError).not.toBe(true);
          const data = JSON.parse((result.content as {text:string}[])[0]!.text);
          const entries = tool === 'list_artifacts' ? data.artifacts : tool === 'list_galleries' ? data.galleries : [data];
          for (const entry of entries) expect(entry.additional_projects).toEqual(expected);
        }
      } finally { await client.close(); await server.close(); }
      expect((await k.read('home/note.md')).content).toContain('Orchids');
      expect((await k.browse('home')).items.filter((entry) => 'id' in entry).map((entry) => entry.id).sort()).toEqual(['home/gallery/album','home/note.md']);
      expect((await k.search('Orchids')).results.map((entry) => entry.id)).toContain('home/note.md');
      expect(warn).toHaveBeenCalled();
      expect(warn.mock.calls.flat().join(' ')).not.toMatch(/private-content|missing-secret-project|Orchids/);
      expect(h.repoRev()).toBe(revision);
      for (const [path,bytes] of original) expect(await readFile(join(h.repoDir,path),'utf8')).toBe(bytes);
      expect(execFileSync('git',['-C',h.repoDir,'status','--porcelain'],{encoding:'utf8'})).toBe('');
      await expect(set(['gone'])).rejects.toThrow('already exist');
      await h.store.updateExpiry('home','note.md',8,'test');
      await h.store.updateGallery({project:'home',name:'album',operations:[
        {op:'update_gallery',title:'Unrelated title edit'},
        {op:'update_image',name:'image.svg',caption:'Unrelated caption edit'},
      ]},'test');
      for (const path of sidecars) expect(JSON.parse(await readFile(join(h.repoDir,path),'utf8')).additional_projects).toEqual(raw);
      await set([]); await set([],'home/gallery/album');
      for (const path of [sidecars[0]!,sidecars[2]!]) expect(JSON.parse(await readFile(join(h.repoDir,path),'utf8')).additional_projects).toEqual([]);
    } finally { warn.mockRestore(); }
  });
  it('filters memberships against current primary projects on reads without persisting changes', async () => {
    await publish('home'); await publish('garden'); await set(['garden']);
    const path = join(h.repoDir,'.index/home/note.md.json');
    const bytes = await readFile(path,'utf8');
    await h.store.remove('garden','note.md','test');
    const revision = h.repoRev();
    expect((await k.projectMetadata('home/note.md')).projects).toEqual([{name:'home',kazi:null}]);
    expect((await k.browse('garden')).items.filter((entry) => 'id' in entry)).toEqual([]);
    expect(await readFile(path,'utf8')).toBe(bytes);
    expect(h.repoRev()).toBe(revision);
  });
  it.each(['deleted','moved'])('restores dormant memberships after the only target item is %s, a restart, and unrelated edits', async (removal) => {
    await publish('home'); await publish('garden');
    const bin = join(h.root,'image.bin');
    await writeFile(bin,'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
    await h.store.createGallery({project:'home',name:'album',title:'Album',description:'Reference',metadata:{},ttlDays:7,images:[{index:0,name:'image.svg',uploadHandle:'test',binPath:bin,claimedPath:bin+'.claimed',caption:null,alt:null,group:null,metadata:{}}]},'test');
    for (const id of ['home/note.md','home/gallery/album','home/image.svg']) await set(['garden'],id);
    if (removal === 'deleted') await h.store.remove('garden','note.md','test');
    else await organize(k,organizeSchema.parse({action:'move_document',id:'garden/note.md',project:'archive'}),'test');
    await k.close();
    h.store = new Store({gitops:h.gitops,repoDir:h.repoDir,cacheDir:h.cacheDir,config:{allowed_extensions:[...DEFAULT_ALLOWED_EXTENSIONS],content_expiration_enabled:true},now:h.now});
    await h.gitops.recover(); await h.store.rebuildIndex();
    k = new Knowledge(h.store,config);
    expect((await k.projectMetadata('home/note.md')).projects).toEqual([{name:'home',kazi:null}]);
    expect((await k.projectMetadata('home/gallery/album')).projects).toEqual([{name:'home',kazi:null}]);
    expect((await k.browse('garden')).items.filter((entry) => 'id' in entry)).toEqual([]);
    const revision = (await k.read('home/note.md')).revision;
    await h.store.publish({project:'home',name:'note.md',content:Buffer.from('Orchids unrelated edit'),overwrite:true,expected_revision:revision,ttl_days:7},'test');
    await organize(k,organizeSchema.parse({action:'move_document',id:'home/note.md',project:'home',folder:'plans',name:'renamed.md'}),'test');
    await h.store.updateGallery({project:'home',name:'album',operations:[
      {op:'update_gallery',title:'Unrelated title edit'},
      {op:'rename',name:'image.svg',newName:'renamed.svg'},
    ]},'test');
    for (const path of ['.index/home/note.md.json','.index/home/renamed.svg.json','.galleries/home/album.json']) {
      expect(JSON.parse(await readFile(join(h.repoDir,path),'utf8')).additional_projects).toEqual(['garden']);
    }
    expect((await k.projectMetadata('home/note.md')).projects).toEqual([{name:'home',kazi:null}]);
    await publish('garden','restored.md');
    for (const id of ['home/note.md','home/gallery/album','home/renamed.svg']) {
      expect((await k.projectMetadata(id)).projects).toEqual([{name:'home',kazi:null},{name:'garden',kazi:null}]);
    }
    expect((await k.browse('garden')).items.filter((entry) => 'id' in entry).map((entry) => entry.id).sort()).toEqual(['garden/restored.md','home/gallery/album','home/note.md']);
    expect((await k.search('Orchids','garden')).results.map((entry) => entry.id)).toContain('home/note.md');
    await set([]);
    expect(JSON.parse(await readFile(join(h.repoDir,'.index/home/note.md.json'),'utf8')).additional_projects).toEqual([]);
  });
  it('validates names, existing projects, required fields and missing IDs without partial writes', async () => {
    await publish('home'); await publish('garden'); await set(['garden']);
    const before = h.repoRev();
    await expect(set(['garden','missing'])).rejects.toThrow('already exist');
    await expect(set(['garden'],'home/missing.md')).rejects.toThrow('not found');
    await expect(organize(k,organizeSchema.parse({action:'set_projects',id:'home/note.md'}),'test')).rejects.toThrow('required');
    await expect(organize(k,organizeSchema.parse({action:'create_folder',folder:'x'}),'test')).rejects.toThrow('project');
    expect(organizeSchema.safeParse({action:'set_projects',id:'home/note.md',projects:['../outside']}).success).toBe(false);
    expect(h.repoRev()).toBe(before);
  });
  it('rolls back metadata and in-memory memberships on commit failure', async () => {
    await publish('home'); await publish('garden');
    vi.spyOn(h.gitops,'commit').mockRejectedValueOnce(new Error('disk failure'));
    await expect(set(['garden'])).rejects.toThrow('disk failure');
    expect((await k.projectMetadata('home/note.md')).projects).toHaveLength(1);
    await h.store.rebuildIndex();
    expect((await k.projectMetadata('home/note.md')).projects).toHaveLength(1);
  });
  it('keeps linked memberships flat at the target root without leaking main-project folders', async () => {
    await publish('home','linked.md');
    for (const name of ['root.md','plan.md','nested.md']) await publish('garden',name);
    for (const [id,project,folder] of [
      ['home/linked.md','home','plans'],
      ['garden/plan.md','garden','plans'],
      ['garden/nested.md','garden','plans/nested'],
    ]) await organize(k,organizeSchema.parse({action:'move_document',id,project,folder}),'test');
    await set(['garden','garden'],'home/linked.md');
    await k.close();
    http = createServer((_req,res) => res.end(JSON.stringify([{agora_project:'garden',kazi_id:'K13',name:'Garden planning',status:'active'}])));
    await new Promise<void>((resolve) => http!.listen(0,'127.0.0.1',resolve));
    const token = join(h.root,'kazi-token'); await writeFile(token,'mock-token');
    const url = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
    config.kazi = {base_url:url,web_url:url,token_file:token,refresh_interval:300_000,timeout:1000};
    k = new Knowledge(h.store,config);
    for (const [project,kaziId] of [['garden',undefined],[undefined,'K13'],['garden','K13']]) {
      const root = (await k.browse(project,'',0,50,kaziId)).items.filter((e) => 'id' in e);
      expect(root.map((e) => e.id).sort()).toEqual(['garden/root.md','home/linked.md']);
      expect(root.find((e) => e.id === 'home/linked.md')).toMatchObject({membership:'additional',folder:'plans',main_project:'home',main_folder:'plans'});
      const all = (await k.browse(project,undefined,0,50,kaziId)).items.filter((e) => 'id' in e);
      expect(all.map((e) => e.id).sort()).toEqual(['garden/nested.md','garden/plan.md','garden/root.md','home/linked.md']);
      expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
      const folder = (await k.browse(project,'plans',0,50,kaziId)).items.filter((e) => 'id' in e);
      expect(folder.map((e) => e.id)).toEqual(['garden/plan.md']);
      expect(folder[0]).toMatchObject({membership:'main',folder:'plans',main_folder:'plans'});
      const search = await k.search('Orchids',project,'plans',20,0,kaziId);
      expect(search.results.map((e) => e.id).sort()).toEqual(['garden/nested.md','garden/plan.md']);
      const rootSearch = await k.search('Orchids',project,'',20,0,kaziId);
      expect(rootSearch.results.find((e) => e.id === 'home/linked.md')).toMatchObject({membership:'additional',folder:'plans',main_project:'home',main_folder:'plans'});
      const recursive = await k.search('Orchids',project,undefined,20,0,kaziId);
      expect(recursive.results.map((e) => e.id).sort()).toEqual(['garden/nested.md','garden/plan.md','garden/root.md','home/linked.md']);
    }
    // When filters intersect different projects, the explicit project owns F.
    const intersected = await k.search('Orchids','home','plans',20,0,'K13');
    expect(intersected.results.map((e) => e.id)).toEqual(['home/linked.md']);
    expect(intersected.results[0]).toMatchObject({membership:'main',folder:'plans',main_folder:'plans'});
    const built = buildApp({config,store:h.store,gitops:h.gitops,staging:new Staging({stagingDir:join(h.root,'staging'),claimMs: 30 * 60_000}),repoDir:h.repoDir,version:'test',now:h.now});
    try {
      for (const query of ['project=garden&folder=','project=garden','project=garden&folder=&q=Orchids']) {
        const response = await built.app.request('/library?' + query);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('href="http://localhost:8700/home/linked.md"');
        expect(html).toContain('Linked member from home/plans');
      }
      for (const query of ['project=garden&folder=plans','project=garden&folder=plans&q=Orchids']) {
        const html = await (await built.app.request('/library?' + query)).text();
        expect(html).not.toContain('/home/linked.md');
        expect(html).toContain('/garden/plan.md');
      }
    } finally { await built.knowledge.close(); }
  });
  it('resolves Kazi filters through main or additional membership and exposes artifact metadata', async () => {
    await publish('home'); await publish('garden'); await publish('other'); await set(['garden']);
    await k.close();
    http = createServer((req,res) => {
      expect(req.url).toBe('/api/v1/agora-projects');
      expect(req.headers.authorization).toBe('Bearer mock-token');
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify([{agora_project:'garden',kazi_id:'K13',name:'Garden planning',status:'active'}]));
    });
    await new Promise<void>((resolve) => http!.listen(0,'127.0.0.1',resolve));
    const token = join(h.root,'kazi-token'); await writeFile(token,'mock-token');
    const url = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
    config.kazi = {base_url:url,web_url:url,token_file:token,refresh_interval:300_000,timeout:1000};
    k = new Knowledge(h.store,config);
    const browse = await k.browse(undefined,undefined,0,50,'K13');
    expect(browse.kazi_status).toBe('fresh');
    expect(browse.items.filter((e) => e.type === 'document').map((e) => 'id' in e && e.id).sort()).toEqual(['garden/note.md','home/note.md']);
    expect((await k.search('Orchids',undefined,undefined,20,0,'K13')).results.map((e) => e.id).sort()).toEqual(['garden/note.md','home/note.md']);
    expect((await k.browse(undefined,undefined,0,50,'K99')).items).toEqual([]);
    expect((await k.search('Orchids',undefined,undefined,20,0,'K99')).results).toEqual([]);
    expect((await k.browse('other',undefined,0,50,'K13')).items).toEqual([]);
    await writeRenderCache(h.cacheDir,'home','note.md',{bodyHtml:'<h1>Orchids reference</h1>',toc:[]});
    const built = buildApp({config,store:h.store,gitops:h.gitops,staging:new Staging({stagingDir:join(h.root,'staging'),claimMs: 30 * 60_000}),repoDir:h.repoDir,version:'test',now:h.now});
    try {
      const projectPage = await built.app.request('/library?project=garden');
      expect(projectPage.status).toBe(200);
      expect(await projectPage.text()).toContain(url + '/projects/K13');
      const documentPage = await built.app.request('/home/note.md');
      expect(documentPage.status).toBe(200);
      const html = await documentPage.text();
      expect(html).toContain('aria-label="Document projects"');
      expect(html).toContain('home</a> <small>(main)</small>');
      expect(html).toContain('garden</a>');
      expect(html).toContain('K13 · Garden planning');
    } finally { await built.knowledge.close(); }
    const server = buildMcpServer('test',{ config,store:h.store,staging:new Staging({stagingDir:join(h.root,'staging'),claimMs: 30 * 60_000}),repoDir:h.repoDir,knowledge:k,now:h.now },'test');
    const client = new Client({name:'test',version:'1'});
    const [a,b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
    try {
      for (const name of ['browse_knowledge','search_knowledge']) {
        const result = await client.callTool({name,arguments:{kazi_id:'K13',...(name === 'search_knowledge' ? {query:'Orchids'} : {})}});
        const data = JSON.parse((result.content as {text:string}[])[0]!.text);
        expect(data.kazi_status).toBe('fresh');
        const docs = name === 'browse_knowledge' ? data.items : data.results;
        expect(docs.map((e: {id:string}) => e.id).sort()).toEqual(['garden/note.md','home/note.md']);
      }
      const setResult = await client.callTool({name:'organize_knowledge',arguments:{action:'set_projects',id:'home/note.md',projects:['garden','home','garden']}});
      expect(setResult.isError).not.toBe(true);
      const response = await client.callTool({name:'get_artifact',arguments:{project:'home',name:'note.md'}});
      const content = response.content as {type:string;text:string}[];
      expect(JSON.parse(content[0]!.text)).toMatchObject({main_project:'home',kazi_status:'fresh',projects:[{name:'home',kazi:null},{name:'garden',kazi:{id:'K13',name:'Garden planning',status:'active',freshness:'fresh'}}]});
    } finally { await client.close(); await server.close(); }
    http.removeAllListeners('request');
    http.on('request', (_req,res) => {res.statusCode = 503; res.end('unavailable');});
    await k.kazi.refresh();
    const stale = await k.search('Orchids',undefined,undefined,20,0,'K13');
    expect(stale.kazi_status).toBe('stale');
    expect(stale.results.map((e) => e.id).sort()).toEqual(['garden/note.md','home/note.md']);
    expect(stale.results.find((e) => e.id === 'home/note.md')!.projects[1]!.kazi!.freshness).toBe('stale');
  });
});
