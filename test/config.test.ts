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
default_ttl_days: 7
max_ttl_days: 30
staging_claim_minutes: 30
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
    expect(loadConfig(writeConfig(withKazi())).kazi).toEqual({base_url:'http://192.0.2.18:9000',web_url:'http://192.0.2.18:9000',token_file:join(dir,'kazi-token'),refresh_seconds:300,timeout_ms:3000});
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
  it.each(['  timeout_ms: 0','  refresh_seconds: -1','  web_url: file:///tmp/kazi','  unexpected: true'])('rejects invalid Kazi option: %s', (option) => {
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
    expect(cfg.default_ttl_days).toBe(7);
    expect(cfg.max_ttl_days).toBe(30);
    expect(cfg.staging_claim_minutes).toBe(30);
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
    expect(cfg.default_ttl_days).toBe(7);
    expect(cfg.max_ttl_days).toBe(30);
    expect(cfg.staging_claim_minutes).toBe(30);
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

  it('default_ttl_days out of range (0) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
default_ttl_days: 0
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('default_ttl_days out of range (31) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
default_ttl_days: 31
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('max_ttl_days out of range (31) throws ConfigError', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
max_ttl_days: 31
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      ),
    ).toThrow(ConfigError);
  });

  it('staging_claim_minutes must be > 0', () => {
    expect(() =>
      loadConfig(
        writeConfig(`
public_origin: http://example.test
staging_claim_minutes: 0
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

  it('default_ttl_days > max_ttl_days throws ConfigError (I2)', () => {
    // Both individually in range (1..30) but the cross-field invariant is violated.
    let caught: ConfigError | undefined;
    try {
      loadConfig(
        writeConfig(`
public_origin: http://example.test
default_ttl_days: 20
max_ttl_days: 10
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
      );
    } catch (e) {
      caught = e as ConfigError;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect(caught!.issue).toContain('default_ttl_days');
    expect(caught!.issue).toContain('max_ttl_days');
  });

  it('default_ttl_days == max_ttl_days is accepted (boundary, I2)', () => {
    const cfg = loadConfig(
      writeConfig(`
public_origin: http://example.test
default_ttl_days: 15
max_ttl_days: 15
agents:
  a:
    token: aaaaaaaaaaaaaaaaaaaa
`),
    );
    expect(cfg.default_ttl_days).toBe(15);
    expect(cfg.max_ttl_days).toBe(15);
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


describe('static content origin', () => {
  it('accepts a separate HTTP(S) hostname and normalizes the origin', () => {
    expect(loadConfig(writeConfig(HAPPY + '\nstatic_base_url: http://content.localhost:8700/')).static_base_url)
      .toBe('http://content.localhost:8700');
  });
  it.each(['http://localhost:9000', 'http://localhost', 'ftp://content.test',
    'http://user:secret@content.test', 'http://content.test/path',
    'http://content.test/?x=1', 'http://content.test/#hash'])('rejects unsafe origin %s', (origin) => {
    expect(() => loadConfig(writeConfig(HAPPY + '\nstatic_base_url: ' + origin))).toThrow(ConfigError);
  });
  it('rejects HTTPS downgrades', () => {
    expect(() => loadConfig(writeConfig(HAPPY.replace('http://localhost:8700', 'https://agora.test') +
      '\nstatic_base_url: http://content.test'))).toThrow(ConfigError);
  });
});
