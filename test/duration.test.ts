import { describe, expect, it } from 'vitest';
import { NebartvaSchema } from '../src/nebartva.js';
import { KaziSchema } from '../src/kazi.js';
import { formatDuration, parseDuration } from '../src/duration.js';

describe('parseDuration', () => {
  it.each([
    ['0s', 0], ['0ms', 0], ['500ms', 500], ['30s', 30_000], ['5m', 300_000],
    ['48h', 172_800_000], ['14d', 1_209_600_000], ['1d', 86_400_000],
  ])('parses %s', (value, ms) => {
    expect(parseDuration(value)).toBe(ms);
  });
  it.each(['', '5', '05s', '1.5s', '1h30m', '5S', '5 s', ' 5s', '5s ', '-5s', '+5s', '5w', '5sec', 'ms', '1e3ms',
    '99999999999999999999d'])('rejects %j', (value) => {
    expect(() => parseDuration(value)).toThrow();
  });
  it.each([5, null, undefined, true])('rejects non-string %j', (value) => {
    expect(() => parseDuration(value)).toThrow();
  });
  it('formats in the largest whole unit', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(1500)).toBe('1500ms');
    expect(formatDuration(30_000)).toBe('30s');
    expect(formatDuration(86_400_000)).toBe('1d');
  });
});

describe('nested duration keys', () => {
  const nebartva = { authority_url: 'https://nebartva.test', service_id: 'agora', service_token: 's'.repeat(32), validation_token: 'v'.repeat(32) };
  it('defaults the Nebartva timeout to 5s and bounds it to 30s', () => {
    expect(NebartvaSchema.parse(nebartva).timeoutMs).toBe(5_000);
    expect(NebartvaSchema.parse({ ...nebartva, timeout: '30s' }).timeoutMs).toBe(30_000);
    expect(NebartvaSchema.parse({ ...nebartva, timeout: '250ms' }).timeoutMs).toBe(250);
    for (const bad of ['31s', '0s', 5, '5']) expect(NebartvaSchema.safeParse({ ...nebartva, timeout: bad }).success).toBe(false);
    expect(NebartvaSchema.safeParse({ ...nebartva, timeout_seconds: 5 }).success).toBe(false);
  });
  it('accepts token files and keeps the service ID agora', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const directory = await mkdtemp(join(tmpdir(), 'agora-nebartva-'));
    try {
      await writeFile(join(directory, 'service'), 's'.repeat(32) + '\n');
      await writeFile(join(directory, 'validation'), 'v'.repeat(32));
      const { service_token: _s, validation_token: _v, ...files } = nebartva;
      const config = NebartvaSchema.parse({ ...files, service_token_file: join(directory, 'service'), validation_token_file: join(directory, 'validation') });
      expect(config.serviceToken.reveal()).toBe('s'.repeat(32));
      expect(JSON.stringify(config)).not.toContain('s'.repeat(32));
    } finally { await rm(directory, { recursive: true, force: true }); }
    expect(NebartvaSchema.safeParse({ ...nebartva, service_id: 'other' }).success).toBe(false);
    expect(NebartvaSchema.safeParse({ ...nebartva, authority_url: 'http://nebartva.test' }).success).toBe(false);
  });
  it('parses Kazi refresh_interval and timeout', () => {
    const kazi = { base_url: 'http://kazi.test', token_file: '/run/token' };
    expect(KaziSchema.parse(kazi)).toMatchObject({ refresh_interval: 300_000, timeout: 3_000 });
    expect(KaziSchema.parse({ ...kazi, refresh_interval: '1h', timeout: '10s' })).toMatchObject({ refresh_interval: 3_600_000, timeout: 10_000 });
    for (const bad of [{ refresh_interval: '2d' }, { refresh_interval: '500ms' }, { timeout: '61s' }, { refresh_seconds: 300 }, { timeout_ms: 3000 }])
      expect(KaziSchema.safeParse({ ...kazi, ...bad }).success).toBe(false);
  });
});
