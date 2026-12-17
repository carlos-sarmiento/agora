import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, ConfigError } from '../src/config.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'artifacts-config-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(yaml: string): string {
  const p = join(dir, 'artifacts.yaml');
  writeFileSync(p, yaml, { encoding: 'utf8', mode: 0o600 });
  return p;
}

const HAPPY = `
public_origin: http://localhost:8700
port: 8700
data_dir: /data
content_expiration_enabled: true
default_ttl: 7d
max_ttl: 30d
staging_claim: 30m
max_upload_mb: 1024
allowed_extensions: [md, txt, html, css, js, json, csv, png, jpg, jpeg, gif,
                     webp, svg, mp4, webm, mp3, wav, pdf, zip, ico, woff, woff2]
git:
  remote: ""
  branch: master
  ssh_key_path: /data/config/deploy_key
agents:
  example-agent:
    token: plaintext-token-0123456789
`;

describe('optional Kazi configuration', () => {
  function withKazi(extra = '') {
    const token = join(dir,'kazi-token');
    writeFileSync(token,'synthetic-kazi-token\n');
    return HAPPY + '\nkazi:\n  base_url: http://192.0.2.18:9000/\n  token_file: ' + token + '\n' + extra;
  }
  it('defaults refresh, timeout and web URL, allows private service addresses, and is absent by default', () => {
    expect(loadConfig(writeConfig(HAPPY)).kazi).toBeUndefined();
    expect(loadConfig(writeConfig(withKazi())).kazi).toEqual({base_url:'http://192.0.2.18:9000',web_url:'http://192.0.2.18:9000',token_file:join(dir,'kazi-token'),refresh_interval:300_000,timeout:3000});
    expect(loadConfig(writeConfig(withKazi('  web_url: https://kazi.example.test/\n'))).kazi!.web_url).toBe('https://kazi.example.test');
  });
  it.each(['missing','empty','directory','whitespace'])('rejects %s token files before startup', (kind) => {
    const token = join(dir,'token');
    if (kind === 'empty') writeFileSync(token,'');
    if (kind === 'whitespace') writeFileSync(token,'   \n');
    const path = kind === 'directory' ? dir : token;
    expect(() => loadConfig(writeConfig(HAPPY + '\nkazi:\n  base_url: http://kazi.test\n  token_file: ' + path))).toThrow(ConfigError);
  });
  it.each(['not-a-url','file:///tmp/kazi','http://user:secret@kazi.test','http://kazi.test/?token=secret','http://kazi.test/#fragment'])('rejects unsafe or invalid base URL: %s', (url) => {
    const yaml = withKazi().replace('http://192.0.2.18:9000/',url);
    expect(() => loadConfig(writeConfig(yaml))).toThrow(ConfigError);
  });
  it.each(['  timeout: 0s','  timeout: 61s','  refresh_interval: 300','  refresh_interval: 500ms','  timeout_ms: 3000','  refresh_seconds: 300','  web_url: file:///tmp/kazi','  unexpected: true'])('rejects invalid Kazi option: %s', (option) => {
    expect(() => loadConfig(writeConfig(withKazi(option)))).toThrow(ConfigError);
  });
  it('does not expose token contents through errors or returned config', () => {
    const yaml = withKazi();
    writeFileSync(join(dir,'kazi-token'),'secret-with\nembedded-whitespace');
    try { loadConfig(writeConfig(yaml)); expect.unreachable(); }
    catch (error) { expect(String(error)).not.toContain('secret-with'); }
  });
});

describe('loadConfig happy path', () => {
  it('parses the shipped example defaults', () => {
    const cfg = loadConfig(writeConfig(HAPPY));
    expect(cfg.public_origin).toBe('http://localhost:8700');
    expect(cfg.port).toBe(8700);
    expect(cfg.data_dir).toBe('/data');
    expect(cfg.content_expiration_enabled).toBe(true);
    expect(cfg.default_ttl).toBe(7 * 86_400_000);
    expect(cfg.max_ttl).toBe(30 * 86_400_000);
    expect(cfg.staging_claim).toBe(30 * 60_000);
    expect(cfg.max_upload_mb).toBe(1024);
    expect(cfg.allowed_extensions).toContain('woff2');
    expect(cfg.git.remote).toBe('');
    expect(cfg.git.branch).toBe('master');
    expect(cfg.git.ssh_key_path).toBe('/data/config/deploy_key');
    expect(cfg.agents).toHaveLength(1);
    expect(cfg.agents[0]!.name).toBe('example-agent');
    expect(cfg.agents[0]!.token).toBe('plaintext-token-0123456789');
  });

  it('applies defaults when optional keys are omitted', () => {
    const cfg = loadConfig(
      writeConfig(`
public_origin: http://example.test
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
    );
    expect(cfg.port).toBe(8700);
    expect(cfg.data_dir).toBe('/data');
    expect(cfg.content_expiration_enabled).toBe(false);
    expect(cfg.default_ttl).toBe(7 * 86_400_000);
    expect(cfg.max_ttl).toBe(30 * 86_400_000);
    expect(cfg.staging_claim).toBe(30 * 60_000);
    expect(cfg.max_upload_mb).toBe(1024);
    // allowed_extensions default is the list
    expect(cfg.allowed_extensions).toContain('md');
    expect(cfg.git.branch).toBe('master');
    expect(cfg.git.remote).toBe('');
  });

  it('normalises public_origin to its origin', () => {
    const cfg = loadConfig(
      writeConfig(`
public_origin: http://Example.test:9000/
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
    );
    expect(cfg.public_origin).toBe('http://example.test:9000');
  });

  it.each(['http://example.test/prefix', 'http://example.test/?q=1', 'http://user@example.test', 'ftp://example.test'])(
    'rejects public_origin %s that is not a bare HTTP(S) origin', (value) => {
      expect(() => loadConfig(writeConfig(`
public_origin: ${value}
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`))).toThrow(ConfigError);
    });

  it('rejects the retired base_url key', () => {
    expect(() => loadConfig(writeConfig(`
base_url: http://example.test
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`))).toThrow(ConfigError);
  });
});

describe('loadConfig invalid cases (-> ConfigError)', () => {
  it('rejects a configuration readable by other users', () => {
    const path = writeConfig(HAPPY);
    chmodSync(path, 0o644);
    expect(() => loadConfig(path)).toThrow('private regular file');
  });

  it('rejects symbolic links', () => {
    const link = join(dir, 'linked.yaml');
    symlinkSync(writeConfig(HAPPY), link);
    expect(() => loadConfig(link)).toThrow(ConfigError);
  });

  it('does not expose malformed secret YAML in diagnostics', () => {
    const secret = 'sensitive-token-do-not-log';
    const path = writeConfig(`agents: [${secret}`);
    try {
      loadConfig(path);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect(String(error)).not.toContain(secret);
    }
  });

  it('missing public_origin throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('short token (<16 chars) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
agents:
  a:
    token: shorttoken
`),
      ),
    ).toThrow(ConfigError);
  });

  it('agents is a map keyed by agent ID', () => {
    const cfg = loadConfig(
      writeConfig(`
public_origin: http://example.test
agents:
  codex:
    token: codex-token-0123456789
  claude-code:
    token: claude-token-0123456789
`),
    );
    expect(cfg.agents).toEqual([
      { name: 'codex', token: 'codex-token-0123456789' },
      { name: 'claude-code', token: 'claude-token-0123456789' },
    ]);
  });

  it('rejects the legacy agents list without echoing tokens', () => {
    try {
      loadConfig(
        writeConfig(`
public_origin: http://example.test
agents:
  - name: codex
    token: legacy-secret-0123456789
`),
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).issue).toBe('agents: must be a map keyed by agent ID, not a list');
      expect(String(error)).not.toContain('legacy-secret');
    }
  });

  it('rejects an empty agents map', () => {
    expect(() => loadConfig(writeConfig(`
public_origin: http://example.test
agents: {}
`))).toThrow(/agents: at least one agent is required/);
  });

  it('rejects an invalid agent ID and a leftover name field', () => {
    expect(() => loadConfig(writeConfig(`
public_origin: http://example.test
agents:
  Codex:
    token: aaaaaaaaaaaaaaaaaaaa
`))).toThrow(/agents\.Codex: agent IDs are/);
    expect(() => loadConfig(writeConfig(`
public_origin: http://example.test
agents:
  codex:
    name: codex
    token: aaaaaaaaaaaaaaaaaaaa
`))).toThrow(/agents\.codex: Unrecognized key/);
  });

  it('token exactly 16 chars is accepted (boundary)', () => {
    const cfg = loadConfig(
      writeConfig(`
public_origin: http://example.test
agents:
  a:
    token: '0123456789abcdef'
`),
    );
    expect(cfg.agents[0]!.token).toHaveLength(16);
  });

  it('bad extension list (not an array of strings) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
allowed_extensions: "md,txt,png"
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('default_ttl out of range (0d) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
default_ttl: 0d
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('default_ttl out of range (31d) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
default_ttl: 31d
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('max_ttl out of range (31d) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
max_ttl: 31d
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('staging_claim must be > 0', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
staging_claim: 0s
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('zero agents throws ConfigError (>=1 required)', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
agents: []
`),
      ),
    ).toThrow(ConfigError);
  });

  it('empty allowed_extensions throws ConfigError (I1)', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
allowed_extensions: []
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('default_ttl > max_ttl throws ConfigError (I2)', () => {
    // Both individually in range (1..30) but the cross-field invariant is violated.
    let caught: ConfigError | undefined;
    try {
      loadConfig(
        writeConfig(`
public_origin: http://example.test
default_ttl: 20d
max_ttl: 10d
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      );
    } catch (e) {
      caught = e as ConfigError;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect(caught!.issue).toContain('default_ttl');
    expect(caught!.issue).toContain('max_ttl');
  });

  it('default_ttl == max_ttl is accepted (boundary, I2)', () => {
    const cfg = loadConfig(
      writeConfig(`
public_origin: http://example.test
default_ttl: 15d
max_ttl: 15d
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
    );
    expect(cfg.default_ttl).toBe(15 * 86_400_000);
    expect(cfg.max_ttl).toBe(15 * 86_400_000);
  });

  it('unknown top-level key throws ConfigError naming the key (I4)', () => {
    let caught: ConfigError | undefined;
    try {
      loadConfig(
        writeConfig(`
public_origin: http://example.test
bogus_key: 1
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      );
    } catch (e) {
      caught = e as ConfigError;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect(caught!.issue).toContain('bogus_key');
  });

  it('unknown nested git key throws ConfigError naming the key (I4)', () => {
    let caught: ConfigError | undefined;
    try {
      loadConfig(
        writeConfig(`
public_origin: http://example.test
git:
  branch: master
  typo_key: x
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      );
    } catch (e) {
      caught = e as ConfigError;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect(caught!.issue).toContain('typo_key');
  });

  it('unknown agent key throws ConfigError naming the key (I4)', () => {
    let caught: ConfigError | undefined;
    try {
      loadConfig(
        writeConfig(`
public_origin: http://example.test
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
    extra: nope
`),
      );
    } catch (e) {
      caught = e as ConfigError;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect(caught!.issue).toContain('extra');
  });

  it('missing config file throws ConfigError', () => {
    expect(() => loadConfig(join(dir, 'does-not-exist.yaml'))).toThrow(ConfigError);
  });

  it('malformed YAML throws ConfigError', () => {
    expect(() => loadConfig(writeConfig('public_origin: [unclosed'))).toThrow(ConfigError);
  });

  it('ConfigError message includes the path and an issue', () => {
    const p = writeConfig(`
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`);
    try {
      loadConfig(p);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const err = e as ConfigError;
      expect(err.path).toBe(p);
      expect(err.issue.length).toBeGreaterThan(0);
    }
  });
});


describe('duration keys', () => {
  const minimal = (extra: string) => `
public_origin: http://example.test
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
${extra}
`;
  it('converts each unit to milliseconds', () => {
    const cfg = loadConfig(writeConfig(minimal('default_ttl: 2d\nmax_ttl: 3d\nstaging_claim: 90s')));
    expect(cfg.default_ttl).toBe(2 * 86_400_000);
    expect(cfg.max_ttl).toBe(3 * 86_400_000);
    expect(cfg.staging_claim).toBe(90_000);
    expect(loadConfig(writeConfig(minimal('max_ttl: 720h'))).max_ttl).toBe(30 * 86_400_000);
    expect(loadConfig(writeConfig(minimal('staging_claim: 1500ms'))).staging_claim).toBe(1500);
  });
  it('accepts a whole-day TTL written in another unit', () => {
    expect(loadConfig(writeConfig(minimal('default_ttl: 48h'))).default_ttl).toBe(2 * 86_400_000);
  });
  it.each(['default_ttl: 36h', 'default_ttl: 1h', 'max_ttl: 30d1h'])('rejects TTLs that are not whole days in 1d..30d: %s', (line) => {
    expect(() => loadConfig(writeConfig(minimal(line)))).toThrow(ConfigError);
  });
  it.each(['staging_claim: 30', 'staging_claim: "30"', 'staging_claim: 1.5m', 'staging_claim: 1h30m',
    'staging_claim: 30M', 'staging_claim: " 30m"', 'staging_claim: 30 m', 'staging_claim: 030m',
    'staging_claim: -5m', 'staging_claim: 5w', 'staging_claim: 99999999999999999999d'])('rejects malformed duration %s', (line) => {
    expect(() => loadConfig(writeConfig(minimal(line)))).toThrow(ConfigError);
  });
  it.each(['default_ttl_days: 7', 'max_ttl_days: 30', 'staging_claim_minutes: 30', 'static_base_url: http://content.test'])('rejects the retired key %s', (line) => {
    expect(() => loadConfig(writeConfig(minimal(line)))).toThrow(ConfigError);
  });
});

describe('static content origin', () => {
  it('accepts a separate HTTP(S) hostname and normalizes the origin', () => {
    expect(loadConfig(writeConfig(HAPPY + '\nsites_public_origin: http://content.localhost:8700/')).sites_public_origin)
      .toBe('http://content.localhost:8700');
  });
  it.each(['http://localhost:9000', 'http://localhost', 'ftp://content.test',
    'http://user:secret@content.test', 'http://content.test/path',
    'http://content.test/?x=1', 'http://content.test/#hash'])('rejects unsafe origin %s', (origin) => {
    expect(() => loadConfig(writeConfig(HAPPY + '\nsites_public_origin: ' + origin))).toThrow(ConfigError);
  });
  it('rejects HTTPS downgrades', () => {
    expect(() => loadConfig(writeConfig(HAPPY.replace('http://localhost:8700', 'https://agora.test') +
      '\nsites_public_origin: http://content.test'))).toThrow(ConfigError);
  });
});

describe('the forward-auth gateway browser identity', () => {
  const browser = (lines: string) => HAPPY + '\nbrowser:\n' + lines;
  const DEFAULTS = { user: 'Remote-User', email: 'Remote-Email', name: 'Remote-Name', groups: 'Remote-Groups', group_separator: ',' };
  it('parses the profile with default header names', () => {
    expect(loadConfig(writeConfig(browser(
      '  trusted_proxy_ips: [192.0.2.10]\n  allowed_groups: [admins]\n',
    ))).browser).toEqual({ trusted_proxy_ips: ['192.0.2.10'], allowed_groups: ['admins'] });
    expect(loadConfig(writeConfig(HAPPY)).browser).toBeUndefined();
  });
  it('takes configured header names, a separator, and none for email and name', () => {
    expect(loadConfig(writeConfig(browser(
      '  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    user: X-Forwarded-User\n    groups: X-Forwarded-Groups\n' +
      '    email: none\n    name: none\n    group_separator: "|"\n',
    ))).browser!.headers).toEqual({ user: 'X-Forwarded-User', email: 'none', name: 'none', groups: 'X-Forwarded-Groups', group_separator: '|' });
    expect(loadConfig(writeConfig(browser(
      '  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    email: X-Email\n',
    ))).browser!.headers).toEqual({ ...DEFAULTS, email: 'X-Email' });
    for (const sep of ['","', '"|"', '";"', '" "']) {
      expect(() => loadConfig(writeConfig(browser(`  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    group_separator: ${sep}\n`)))).not.toThrow();
    }
  });
  it('defaults a missing allowed_groups to the empty list, which admits nobody', () => {
    expect(loadConfig(writeConfig(browser('  trusted_proxy_ips: [192.0.2.10]\n')))
      .browser!.allowed_groups).toEqual([]);
  });
  it.each(['"admins "', '"ad mins"', '""', 'admins/ops', '"' + 'a'.repeat(65) + '"'])('rejects the configured group %s at startup', (group) => {
    expect(() => loadConfig(writeConfig(browser(
      `  trusted_proxy_ips: [192.0.2.10]\n  allowed_groups: [${group}]\n`,
    )))).toThrow(ConfigError);
  });
  it.each([
    ['missing trusted proxies', '  allowed_groups: [admins]\n'],
    ['an empty trusted proxy list', '  trusted_proxy_ips: []\n'],
    ['an unknown key', '  trusted_proxy_ips: [192.0.2.10]\n  identity_header: X-Forwarded-User\n'],
    ['the removed issuer key', '  issuer: https://id.example.com\n  trusted_proxy_ips: [192.0.2.10]\n'],
    ['an unknown header key', '  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    session: X-Session\n'],
    ['a header name with a colon', '  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    user: "X-User:"\n'],
    ['none for the user header', '  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    user: none\n'],
    ['none for the groups header', '  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    groups: none\n'],
    ['another group separator', '  trusted_proxy_ips: [192.0.2.10]\n  headers:\n    group_separator: "/"\n'],
  ])('rejects %s', (_label, lines) => {
    expect(() => loadConfig(writeConfig(browser(lines)))).toThrow(ConfigError);
  });
  it('rejects the retired browser_auth block', () => {
    expect(() => loadConfig(writeConfig(HAPPY + '\nbrowser_auth:\n  trusted_proxy_ips: [192.0.2.10]\n'))).toThrow(ConfigError);
  });
});
