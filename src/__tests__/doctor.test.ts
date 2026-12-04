import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { diagnose, languageServerEndpointCheck } from '../../scripts/doctor.mjs';

const directories: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
  for (const directory of directories.splice(0)) {
    expect(path.dirname(directory)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(directory)).toMatch(/^agy-doctor-/);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
async function fixture(contents?: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doctor-'));
  directories.push(directory);
  const models = path.join(directory, 'models.json');
  if (contents) fs.writeFileSync(models, contents);
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end('{"status":"ok"}');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { directory, models, proxyUrl: url, gatewayUrl: url };
}
describe('native model picker endpoint diagnostics', () => {
  it('warns when a recognized language server still targets the remote catalogue', () => {
    const check = languageServerEndpointCheck('dynamic');
    expect(check).toEqual(expect.objectContaining({ name: 'native model picker', status: 'warning' }));
    expect(check?.message).toContain('--patch-language-server');
    expect(check?.message).toContain('50999');
  });

  it('confirms the fixed local endpoint and ignores unknown binaries', () => {
    expect(languageServerEndpointCheck('fixed')).toEqual({
      name: 'native model picker',
      status: 'ok',
      message: 'The language-server endpoint is configured to use the local proxy on port 50999.',
    });
    expect(languageServerEndpointCheck('unknown')).toBeNull();
  });
});

describe('read-only diagnostics', () => {
  it('reports absent build files and preserves malformed model files', async () => {
    const f = await fixture('{broken');
    const before = fs.readFileSync(f.models, 'utf8');
    const report = await diagnose({ ...f, dist: path.join(f.directory, 'absent-build') });
    expect(report.healthy).toBe(false);
    expect(report.checks.find((check) => check.name === 'build').status).toBe('error');
    expect(fs.readFileSync(f.models, 'utf8')).toBe(before);
  });
  it('validates configuration and warns about missing fallbacks without exposing credentials', async () => {
    const f = await fixture(
      JSON.stringify({
        models: [
          {
            name: 'models/test',
            provider: 'openai',
            externalModelName: 'test',
            apiUrl: 'http://localhost:1234/v1',
            apiKey: 'private-test-key',
            fallbackModels: ['models/missing'],
          },
        ],
      }),
    );
    const before = fs.readFileSync(f.models, 'utf8');
    const report = await diagnose(f);
    expect(report.healthy).toBe(true);
    expect(report.checks).toContainEqual(expect.objectContaining({ name: 'model 1 fallback', status: 'warning' }));
    expect(report.checks).toContainEqual(expect.objectContaining({ name: 'gateway', status: 'ok' }));
    expect(JSON.stringify(report)).not.toContain('private-test-key');
    expect(fs.readFileSync(f.models, 'utf8')).toBe(before);
  });

  it('reports a stale stopped-PID identity lock as an error without modifying or deleting it', async () => {
    const f = await fixture(JSON.stringify({ models: [] }));
    const lockfile = path.join(path.dirname(f.models), 'custom_model_identities.lock');
    const contents = JSON.stringify({ pid: 999999, token: 'abandoned' });
    fs.writeFileSync(lockfile, contents);
    const realKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid === 999999 && signal === 0) {
        throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
      }
      return realKill(pid, signal as number);
    });

    const report = await diagnose(f);
    expect(report.healthy).toBe(false);
    const lockCheck = report.checks.find((check: { name: string }) => check.name === 'identity lock');
    expect(lockCheck).toBeDefined();
    expect(lockCheck.status).toBe('error');
    expect(lockCheck.message).toContain('999999');
    expect(lockCheck.message).toContain(lockfile);
    expect(lockCheck.message).toContain('custom_model_identities.json');
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(contents);
  });

  it('warns when a live process holds the identity lock without modifying or deleting it', async () => {
    const f = await fixture(JSON.stringify({ models: [] }));
    const lockfile = path.join(path.dirname(f.models), 'custom_model_identities.lock');
    const contents = JSON.stringify({ pid: process.pid, token: 'active' });
    fs.writeFileSync(lockfile, contents);

    const report = await diagnose(f);
    const lockCheck = report.checks.find((check: { name: string }) => check.name === 'identity lock');
    expect(lockCheck).toBeDefined();
    expect(lockCheck.status).toBe('warning');
    expect(lockCheck.message).toContain(String(process.pid));
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(contents);
  });

  it('reports orchestrator roles notice when opted-in models run under AICode Mendel health or language-server log', async () => {
    const modelsJson = JSON.stringify({
      models: [
        {
          name: 'models/codex-astra',
          provider: 'custom',
          apiFormat: 'openai',
          externalModelName: 'gpt-6.2-astra',
          apiUrl: 'http://localhost:57756/v1',
          apiKey: '',
          enabled: true,
          nativeRoles: ['orchestrator', 'executor'],
        },
      ],
    });
    const f = await fixture(modelsJson);

    // Without AICode Mendel signal, no orchestrator roles notice is emitted
    const baseline = await diagnose(f);
    expect(baseline.checks.find((check: { name: string }) => check.name === 'orchestrator roles')).toBeUndefined();

    // Via /health returning aicodeMendelActive: true
    const aicodeServer = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"status":"ok","aicodeMendelActive":true}');
    });
    servers.push(aicodeServer);
    await new Promise<void>((resolve) => aicodeServer.listen(0, '127.0.0.1', resolve));
    const aicodeUrl = `http://127.0.0.1:${(aicodeServer.address() as AddressInfo).port}`;

    const viaHealth = await diagnose({ ...f, proxyUrl: aicodeUrl, gatewayUrl: aicodeUrl });
    expect(viaHealth.healthy).toBe(true);
    const healthCheck = viaHealth.checks.find((check: { name: string }) => check.name === 'orchestrator roles');
    expect(healthCheck).toBeDefined();
    expect(healthCheck.status).toBe('info');
    expect(healthCheck.message).toContain('AICode Mendel');
    expect(healthCheck.message).toContain('1 enabled model');

    // Via explicit lsLog containing UseAICodeMendel routing switch
    const lsLog = path.join(f.directory, 'language_server.log');
    fs.writeFileSync(
      lsLog,
      'I1204 12:44:18.023888 130 code_assist_client.go:666] CCPA routed this account to AICode; serving AICode FetchConfig flags\n' +
        'I1204 12:44:18.111741 99 http_helpers.go:108] UseAICodeMendel routing switch changed: false -> true\n',
    );
    const viaLog = await diagnose({ ...f, lsLog });
    expect(viaLog.healthy).toBe(true);
    const logCheck = viaLog.checks.find((check: { name: string }) => check.name === 'orchestrator roles');
    expect(logCheck).toBeDefined();
    expect(logCheck.status).toBe('info');
    expect(logCheck.message).toContain('aicode.googleapis.com');
  });
});
