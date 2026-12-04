import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    unlinkSync: vi.fn(actual.unlinkSync),
  };
});
import {
  allocateModelIdentities,
  getIdentityMemoStats,
  legacyPlaceholderId,
  NATIVE_MODEL_CAPACITY,
  placeholderIndex,
} from '../modelIdentity';
import { catalogModelSlug, localModelSlug } from '../proxy/modelCatalog';

const directories: string[] = [];
function directory() {
  const value = fs.mkdtempSync(path.join(tmpdir(), 'agy-identity-'));
  directories.push(value);
  return value;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const value of directories.splice(0)) {
    if (path.dirname(value) !== path.resolve(tmpdir()) || !path.basename(value).startsWith('agy-identity-'))
      throw new Error('Unexpected cleanup path');
    fs.rmSync(value, { recursive: true, force: true });
  }
});
const model = (name: string, displayName = name) => ({
  name: `models/${name}`,
  displayName,
  externalModelName: 'shared-upstream',
});

describe('persistent native model identities', () => {
  it('allocates 300 distinct enums even when every display label and external model are identical', () => {
    const models = Array.from({ length: 300 }, (_, index) => model(`variant-${index}`, 'Shared model'));
    const identities = allocateModelIdentities(directory(), models);
    expect(new Set(identities.map((item) => item.placeholderId)).size).toBe(300);
    expect(new Set(identities.map((item) => item.catalogId)).size).toBe(300);
    expect(identities.every((item) => item.placeholderValue! >= 1000 && item.placeholderValue! <= 1650)).toBe(true);
  });

  it('preserves assignments after reload, reordering, label edits and another model with the same legacy hash', () => {
    const dir = directory();
    const initial = [model('first', 'Identical'), model('second', 'Identical')];
    const first = allocateModelIdentities(dir, initial);
    const changed = allocateModelIdentities(dir, [
      model('new', 'Identical'),
      { ...initial[1], displayName: 'Renamed' },
      initial[0],
    ]);
    for (const entry of first)
      expect(changed.find((item) => item.name === entry.name)?.placeholderId).toBe(entry.placeholderId);
  });

  it('retains an unambiguous legacy enum and never gives a deleted model selection to a different model', () => {
    const dir = directory();
    const original = model('first', 'Known label');
    const first = allocateModelIdentities(dir, [original])[0];
    expect(first.placeholderId).toBe(legacyPlaceholderId(original));
    allocateModelIdentities(dir, []);
    const second = allocateModelIdentities(dir, [model('replacement', 'Known label')])[0];
    expect(second.placeholderId).not.toBe(first.placeholderId);
    expect(allocateModelIdentities(dir, [original])[0].placeholderId).toBe(first.placeholderId);
  });

  it('reserves numeric and symbolic native enums and keeps the reservation during offline fallback', () => {
    const dir = directory();
    const original = model('first');
    const initial = allocateModelIdentities(dir, [original])[0];
    const native = { models: { googleA: { model: initial.placeholderId }, googleB: { model: 1000 } } };
    const updated = allocateModelIdentities(dir, [original], native)[0];
    expect(updated.placeholderId).not.toBe(initial.placeholderId);
    expect(updated.placeholderValue).not.toBe(1000);
    expect(allocateModelIdentities(dir, [original])[0]).toEqual(updated);
  });

  it('reports exhaustion without inventing an enum or reusing a tombstoned selection', () => {
    const dir = directory();
    const models = Array.from({ length: NATIVE_MODEL_CAPACITY }, (_, index) => model(`item-${index}`));
    const full = allocateModelIdentities(dir, models);
    expect(full.every((item) => item.placeholderId)).toBe(true);
    const overflow = allocateModelIdentities(dir, [model('overflow')])[0];
    expect(overflow.placeholderId).toBeUndefined();
    expect(overflow.placeholderValue).toBeUndefined();
    expect(overflow.catalogId).toBeTruthy();
  });

  it('never persists keys, endpoints or other model properties in identity metadata', () => {
    const dir = directory();
    allocateModelIdentities(dir, [
      {
        ...model('private'),
        apiKey: 'secret-key',
        apiUrl: 'https://private.example',
        prompt: 'private prompt',
      } as ReturnType<typeof model>,
    ]);
    const metadata = fs.readFileSync(path.join(dir, 'custom_model_identities.json'), 'utf8');
    expect(metadata).not.toMatch(/secret-key|private\.example|private prompt|apiKey|apiUrl/);
    expect(metadata).toContain('models/private');
  });

  it('fails closed on corrupt metadata and a held cross-process allocation lock', () => {
    const dir = directory();
    const filename = path.join(dir, 'custom_model_identities.json');
    fs.writeFileSync(filename, '{broken');
    expect(() => allocateModelIdentities(dir, [model('one')])).toThrow();
    expect(fs.readFileSync(filename, 'utf8')).toBe('{broken');
    expect(fs.existsSync(path.join(dir, 'custom_model_identities.lock'))).toBe(false);
    fs.writeFileSync(
      path.join(dir, 'custom_model_identities.lock'),
      JSON.stringify({ pid: process.pid, token: 'another owner' }),
    );
    expect(() => allocateModelIdentities(dir, [model('one')])).toThrow('another process');
    expect(fs.readFileSync(filename, 'utf8')).toBe('{broken');
  });

  it('prevents an external alias from shadowing another saved model local alias', () => {
    const first = model('first');
    const duplicate = model('duplicate');
    const shadow = { ...model('shadow'), externalModelName: localModelSlug(first).slice('custom-'.length) };
    const models = [first, duplicate, shadow];
    expect(new Set(models.map((entry) => catalogModelSlug(entry, models))).size).toBe(3);
  });

  it('explains a dead-process lock without deleting it or losing enum ownership', () => {
    const dir = directory();
    allocateModelIdentities(dir, [model('original')]);
    const metadata = fs.readFileSync(path.join(dir, 'custom_model_identities.json'), 'utf8');
    const lockfile = path.join(dir, 'custom_model_identities.lock');
    const owner = JSON.stringify({ pid: 999999, token: 'abandoned' });
    fs.writeFileSync(lockfile, owner);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('No process'), { code: 'ESRCH' });
    });
    expect(() => allocateModelIdentities(dir, [model('replacement')])).toThrow(
      'lock remains from stopped process 999999',
    );
    expect(fs.readFileSync(lockfile, 'utf8')).toBe(owner);
    expect(fs.readFileSync(path.join(dir, 'custom_model_identities.json'), 'utf8')).toBe(metadata);
  });

  it('accepts only verified enum values', () => {
    expect(placeholderIndex('MODEL_PLACEHOLDER_M650')).toBe(650);
    expect(placeholderIndex(1650)).toBe(650);
    for (const input of [999, 1651, 1000.5, 'MODEL_PLACEHOLDER_M651', '1000', null])
      expect(placeholderIndex(input)).toBeUndefined();
  });

  it('memoizes repeated unchanged identity reads without acquiring the lock file, while failing closed on lock or file change', () => {
    const dir = directory();
    const list = [model('alpha', 'Alpha'), model('beta', 'Beta')];
    const before = getIdentityMemoStats();

    const first = allocateModelIdentities(dir, list);
    const afterFirst = getIdentityMemoStats();
    expect(afterFirst.misses).toBe(before.misses + 1);

    // Repeated calls with identical models & unchanged metadata file must hit memo without acquiring .lock
    const second = allocateModelIdentities(dir, list);
    const third = allocateModelIdentities(dir, list);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    const afterHits = getIdentityMemoStats();
    expect(afterHits.misses).toBe(afterFirst.misses);
    expect(afterHits.hits).toBe(afterFirst.hits + 2);

    // Mutating returned array must not corrupt memoized state
    second[0].catalogId = 'mutated';
    expect(allocateModelIdentities(dir, list)[0].catalogId).toBe(first[0].catalogId);

    // Presence of a lockfile must bypass memo and fail closed
    const lockfile = path.join(dir, 'custom_model_identities.lock');
    fs.writeFileSync(lockfile, JSON.stringify({ pid: process.pid, token: 'external' }));
    expect(() => allocateModelIdentities(dir, list)).toThrow('another process');
    fs.unlinkSync(lockfile);

    // Corrupting the file on disk must invalidate memo and fail closed
    fs.writeFileSync(path.join(dir, 'custom_model_identities.json'), '{broken');
    expect(() => allocateModelIdentities(dir, list)).toThrow();
  });

  it('retries transient EEXIST briefly and cleans up lockfile if writeFileSync throws', () => {
    const dir = directory();
    const lockfile = path.join(dir, 'custom_model_identities.lock');
    let attempts = 0;
    const openMock = vi.mocked(fs.openSync);
    const realOpen = openMock.getMockImplementation()!;
    openMock.mockImplementation((...args) => {
      if (String(args[0]) === lockfile && attempts++ < 2) {
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      }
      return realOpen(...args);
    });
    try {
      const allocated = allocateModelIdentities(dir, [model('retry-ok')]);
      expect(allocated[0].placeholderId).toMatch(/^MODEL_PLACEHOLDER_M\d+$/);
      expect(fs.existsSync(lockfile)).toBe(false);
    } finally {
      openMock.mockImplementation(realOpen);
    }

    const writeMock = vi.mocked(fs.writeFileSync);
    const realWrite = writeMock.getMockImplementation()!;
    writeMock.mockImplementationOnce((...args) => {
      if (typeof args[0] === 'number') throw new Error('ENOSPC: disk full');
      return realWrite(...args);
    });
    try {
      expect(() => allocateModelIdentities(dir, [model('disk-full')])).toThrow('ENOSPC');
      expect(fs.existsSync(lockfile)).toBe(false);
    } finally {
      writeMock.mockImplementation(realWrite);
    }
  });

  it('retries transient EBUSY/EPERM unlinkSync contention when releasing lockfile', () => {
    const dir = directory();
    const lockfile = path.join(dir, 'custom_model_identities.lock');
    let unlinkFailures = 0;
    const unlinkMock = vi.mocked(fs.unlinkSync);
    const realUnlink = unlinkMock.getMockImplementation()!;
    unlinkMock.mockImplementation((target) => {
      if (String(target) === lockfile && unlinkFailures < 2) {
        unlinkFailures += 1;
        const code = unlinkFailures === 1 ? 'EBUSY' : 'EPERM';
        throw Object.assign(new Error(`${code}: temporary lock`), { code });
      }
      return realUnlink(target);
    });
    try {
      const allocated = allocateModelIdentities(dir, [model('unlink-retry')]);
      expect(allocated[0].placeholderId).toMatch(/^MODEL_PLACEHOLDER_M\d+$/);
      expect(unlinkFailures).toBe(2);
      expect(fs.existsSync(lockfile)).toBe(false);
    } finally {
      unlinkMock.mockImplementation(realUnlink);
    }
  });
});
