import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Kazi, type KaziConfig } from '../src/kazi.js';

let root: string, server: Server, client: Kazi, config: KaziConfig;
let handler: (res: ServerResponse) => void;
let calls: number;
// Real-time budgets must not decide a test that is not about them. A cold first
// fetch in a loaded worker can take well over 100 ms, and a stalled worker can
// outlive a short TTL. Success paths therefore get a deadline and TTL far above
// any scheduling delay; TTL tests advance fake time by INTERVAL, and deadline
// tests use DEADLINE against a server that never answers.
const INTERVAL = 60_000;
const DEADLINE = 100;
const mapping = {agora_project:'garden',kazi_id:'K13',name:'Garden planning',status:'active'};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(),'agora-kazi-'));
  const token = join(root,'token'); await writeFile(token,'mock-secret-token\n');
  calls = 0;
  handler = (res) => res.end(JSON.stringify([{...mapping,unknown_field:'ignored'}]));
  server = createServer((req,res) => {
    calls++;
    expect(req.url).toBe('/api/v1/agora-projects');
    expect(req.headers.authorization).toBe('Bearer mock-secret-token');
    handler(res);
  });
  await new Promise<void>((resolve) => server.listen(0,'127.0.0.1',resolve));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  config = {base_url:url,web_url:url,token_file:token,refresh_interval:INTERVAL,timeout:30_000};
  client = new Kazi(config);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await client.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root,{recursive:true,force:true});
});
describe('read-only Kazi projection', () => {
  it('uses the bearer endpoint, strips unknown fields, caches lazily and replaces the snapshot', async () => {
    expect(client.status).toBe('unavailable');
    await Promise.all([client.ensureFresh(),client.ensureFresh()]);
    expect(calls).toBe(1);
    expect(client.status).toBe('fresh');
    expect(client.project('garden')).toEqual({id:'K13',name:'Garden planning',status:'active',freshness:'fresh'});
    expect(client.resolve('K13')).toBe('garden');
    expect(client.project('other')).toBeNull();
    await client.ensureFresh(); expect(calls).toBe(1);
    handler = (res) => res.end('[]'); await client.refresh();
    expect(client.status).toBe('fresh');
    expect(client.resolve('K13')).toBeUndefined(); expect(client.project('garden')).toBeNull();
  });
  it('keeps last-good data stale after an HTTP failure and recovers', async () => {
    await client.refresh();
    handler = (res) => {res.statusCode = 503; res.end('do not log upstream details');};
    await client.refresh();
    expect(client.status).toBe('stale');
    expect(client.project('garden')?.freshness).toBe('stale');
    expect(client.resolve('K13')).toBe('garden');
    handler = (res) => res.end(JSON.stringify([mapping])); await client.refresh();
    expect(client.status).toBe('fresh');
  });
  it('is unavailable without a successful snapshot, and backs off lazy failures', async () => {
    handler = (res) => {res.statusCode = 500; res.end('failed');};
    await client.ensureFresh(); await client.ensureFresh();
    expect(calls).toBe(1); expect(client.status).toBe('unavailable');
    expect(client.project('garden')).toBeNull();
  });
  it('bounds a timeout waiting for headers', async () => {
    await client.close(); client = new Kazi({...config,timeout:DEADLINE});
    handler = () => {};
    await client.refresh(); expect(client.status).toBe('unavailable');
  });
  it('bounds a timeout waiting for the JSON body and retains previous data', async () => {
    await client.close(); client = new Kazi({...config,timeout:DEADLINE});
    // The seed fetch must succeed however slow the worker is, so only the
    // hanging body is held to the configured deadline.
    const timeout = vi.spyOn(AbortSignal,'timeout')
      .mockImplementationOnce(() => new AbortController().signal);
    await client.refresh(); expect(client.status).toBe('fresh');
    handler = (res) => {res.writeHead(200,{'content-type':'application/json'});res.write('[');};
    await client.refresh(); expect(client.status).toBe('stale');
    expect(timeout).toHaveBeenLastCalledWith(DEADLINE);
  });
  it.each([
    null, {}, [{...mapping,kazi_id:'not-an-id'}], [{...mapping,agora_project:'../bad'}],
    [{...mapping,name:''}], [{...mapping,status:null}], [mapping,{...mapping,kazi_id:'K14'}],
    [mapping,{...mapping,agora_project:'other'}], [mapping,null],
  ])('rejects malformed or ambiguous snapshots atomically: %j', async (raw) => {
    await client.refresh();
    handler = (res) => res.end(JSON.stringify(raw)); await client.refresh();
    expect(client.status).toBe('stale'); expect(client.resolve('K13')).toBe('garden');
    expect(client.project('garden')?.id).toBe('K13');
    expect(client.resolve('K14')).toBeUndefined();
  });
  it('rejects malformed JSON and excessive body size', async () => {
    handler = (res) => res.end('not JSON'); await client.refresh();
    expect(client.status).toBe('unavailable');
    handler = (res) => res.end('x'.repeat(4*1024*1024+1)); await client.refresh();
    expect(client.status).toBe('unavailable');
  });
  it('does not follow redirects with the credential', async () => {
    handler = (res) => {res.writeHead(302,{location:'/elsewhere'});res.end();};
    await client.refresh(); expect(calls).toBe(1); expect(client.status).toBe('unavailable');
  });
  it('refreshes in the background and lazily after TTL without blocking stale reads', async () => {
    await client.refresh();
    vi.useFakeTimers({toFake:['Date','setInterval','clearInterval']});
    client.start();
    vi.advanceTimersByTime(INTERVAL + 1);
    expect(client.status).toBe('stale');
    await client.refresh(); expect(client.status).toBe('fresh'); expect(calls).toBe(2);
    vi.advanceTimersByTime(INTERVAL + 1);
    await client.ensureFresh(); await client.refresh();
    expect(client.status).toBe('fresh'); expect(calls).toBe(3);
    await client.close();
    vi.advanceTimersByTime(5000); await client.ensureFresh(); expect(calls).toBe(3);
  });
  it('does not skip a background tick because the prior response arrived after the timer began', async () => {
    await client.refresh();
    // Keep wall time real so the existing successful TTL is still fresh when
    // the interval fires. Network response latency must not skip that tick.
    vi.useFakeTimers({toFake:['setInterval','clearInterval']});
    const fetches = vi.spyOn(globalThis,'fetch');
    client.start();
    vi.advanceTimersByTime(INTERVAL);
    // The tick itself must issue the request; refresh() then joins it.
    expect(fetches).toHaveBeenCalledTimes(1);
    await client.refresh();
    expect(fetches).toHaveBeenCalledTimes(1); expect(calls).toBe(2);
  });
  it('is disabled with no config and never fetches', async () => {
    const disabled = new Kazi(); disabled.start();
    await disabled.refresh(); await disabled.ensureFresh();
    expect(disabled.status).toBe('disabled'); expect(disabled.project('garden')).toBeNull();
    expect(disabled.resolve('K13')).toBeUndefined(); expect(calls).toBe(0); await disabled.close();
  });
});
