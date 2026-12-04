/**
 * Unit tests for shared translator utilities (utils.ts).
 */
import { describe, it, expect } from 'vitest';
import {
  fixParamTypes,
  normalizeToolSchema,
  sanitizeProviderToolSchema,
  normalizeToolArgs,
  resolveUndeclaredToolAlias,
  translateToolCallToNative,
  formatTranslatedResponse,
  collectToolSchemas,
  decodeInlineTextData,
} from '../proxy/translators/utils';

// ─── fixParamTypes ─────────────────────────────────────────────────────────

describe('fixParamTypes', () => {
  it('should lowercase top-level type', () => {
    const props: Record<string, unknown> = { type: { type: 'STRING', properties: {} } };
    fixParamTypes(props);
    expect((props.type as Record<string, string>).type).toBe('string');
  });

  it('should lowercase nested property types', () => {
    const props: Record<string, unknown> = {
      name: { type: 'STRING' },
      age: { type: 'NUMBER' },
    };
    fixParamTypes(props);
    expect((props.name as Record<string, string>).type).toBe('string');
    expect((props.age as Record<string, string>).type).toBe('number');
  });

  it('should handle items with type', () => {
    const props: Record<string, unknown> = {
      tags: { type: 'ARRAY', items: { type: 'STRING' } },
    };
    fixParamTypes(props);
    const tags = props.tags as Record<string, unknown>;
    expect(tags.type).toBe('array');
    expect((tags.items as Record<string, string>).type).toBe('string');
  });

  it('should handle nested properties inside items', () => {
    const props: Record<string, unknown> = {
      results: {
        type: 'ARRAY',
        items: { type: 'OBJECT', properties: { id: { type: 'INTEGER' } } },
      },
    };
    fixParamTypes(props);
    const results = props.results as Record<string, unknown>;
    expect(results.type).toBe('array');
    const items = results.items as Record<string, unknown>;
    expect(items.type).toBe('object');
    const itemProps = items.properties as Record<string, unknown>;
    expect((itemProps.id as Record<string, string>).type).toBe('integer');
  });

  it('should handle undefined gracefully', () => {
    expect(() => fixParamTypes(undefined)).not.toThrow();
  });

  it('should handle empty object', () => {
    expect(() => fixParamTypes({})).not.toThrow();
  });
});

describe('normalizeToolSchema', () => {
  it.each([
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minContains',
    'maxContains',
  ])('converts canonical non-negative integer strings for %s', (keyword) => {
    expect(normalizeToolSchema({ [keyword]: '0' })).toEqual({ [keyword]: 0 });
    expect(normalizeToolSchema({ [keyword]: '12' })).toEqual({ [keyword]: 12 });
    expect(normalizeToolSchema({ [keyword]: '9007199254740991' })).toEqual({ [keyword]: Number.MAX_SAFE_INTEGER });
  });

  it.each(['', ' ', ' 1', '1 ', '+1', '-1', '1.5', '1.0', '01', '1e2', '0x10', 'Infinity', '9007199254740992'])(
    'preserves invalid or lossy integer-bound string %j',
    (bound) => {
      const schema = { minLength: bound, maxItems: bound };
      expect(normalizeToolSchema(schema)).toEqual(schema);
    },
  );

  it.each(['object', 'OBJECT'])('adds empty properties to a root %s schema that declares none', (type) => {
    expect(normalizeToolSchema({ type })).toEqual({ type: 'object', properties: {} });
    expect(normalizeToolSchema({ type, required: [] })).toEqual({ type: 'object', properties: {}, required: [] });
  });

  it('keeps declared properties and leaves non-object root schemas without properties', () => {
    const declared = { type: 'object', properties: { path: { type: 'string' } } };
    expect(normalizeToolSchema(declared)).toEqual(declared);
    expect(normalizeToolSchema({ type: 'string' })).toEqual({ type: 'string' });
    expect(normalizeToolSchema({ anyOf: [{ type: 'string' }] })).toEqual({ anyOf: [{ type: 'string' }] });
  });

  it('preserves existing numbers and non-integer constraint keywords', () => {
    const schema = { minLength: 1, maxItems: 0, minimum: '1.5', maximum: '10', multipleOf: '0.1' };
    expect(normalizeToolSchema(schema)).toEqual(schema);
  });

  it('normalizes nested schemas while preserving literal values, refs, and the original declaration', () => {
    const literal = { type: 'STRING', minLength: '7', properties: { nested: { maxLength: '9' } } };
    const schema = {
      type: 'OBJECT',
      minProperties: '1',
      properties: {
        minLength: { type: ['STRING', 'NULL'], minLength: '1', default: '1', enum: ['1'] },
        values: { type: 'ARRAY', maxItems: '2', items: { type: 'STRING', maxLength: '4' } },
      },
      patternProperties: { '^x-': { type: 'STRING', minLength: '2' } },
      $defs: { path: { type: 'STRING', minLength: '3' } },
      definitions: { legacy: { type: 'ARRAY', minItems: '1' } },
      dependentSchemas: { minLength: { maxProperties: '4' } },
      dependencies: { minLength: ['maxLength'], value: { minProperties: '1' } },
      additionalProperties: false,
      required: ['minLength'],
      default: literal,
      enum: [literal],
      const: literal,
      examples: [literal],
      example: literal,
      'x-metadata': literal,
      $ref: '#/$defs/path',
    };
    const original = structuredClone(schema);
    const expected = {
      ...original,
      type: 'object',
      minProperties: 1,
      properties: {
        minLength: { type: ['string', 'null'], minLength: 1, default: '1', enum: ['1'] },
        values: { type: 'array', maxItems: 2, items: { type: 'string', maxLength: 4 } },
      },
      patternProperties: { '^x-': { type: 'string', minLength: 2 } },
      $defs: { path: { type: 'string', minLength: 3 } },
      definitions: { legacy: { type: 'array', minItems: 1 } },
      dependentSchemas: { minLength: { maxProperties: 4 } },
      dependencies: { minLength: ['maxLength'], value: { minProperties: 1 } },
    };
    const normalized = normalizeToolSchema(schema);
    expect(normalized).toEqual(expected);
    expect(normalized).not.toBe(schema);
    expect(schema).toEqual(original);
  });

  it.each(['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'])(
    'normalizes schema arrays under %s, including tuple items and boolean schemas',
    (keyword) => {
      const schema = { [keyword]: [{ type: 'STRING', minLength: '1' }, false, { maxItems: '2' }] };
      expect(normalizeToolSchema(schema)).toEqual({
        [keyword]: [{ type: 'string', minLength: 1 }, false, { maxItems: 2 }],
      });
    },
  );

  it.each([
    'additionalProperties',
    'additionalItems',
    'unevaluatedProperties',
    'unevaluatedItems',
    'propertyNames',
    'contains',
    'not',
    'if',
    'then',
    'else',
    'contentSchema',
  ])('normalizes the subschema under %s while preserving boolean schemas', (keyword) => {
    expect(normalizeToolSchema({ [keyword]: { type: 'STRING', minLength: '1' } })).toEqual({
      [keyword]: { type: 'string', minLength: 1 },
    });
    expect(normalizeToolSchema({ [keyword]: false })).toEqual({ [keyword]: false });
  });
});

// ─── normalizeToolArgs ─────────────────────────────────────────────────────

describe('normalizeToolArgs', () => {
  it('should return empty object for null/undefined', () => {
    expect(normalizeToolArgs('view_file', null)).toEqual({});
    expect(normalizeToolArgs('view_file', undefined)).toEqual({});
  });

  it('should normalize view_file args using aliases', () => {
    expect(normalizeToolArgs('view_file', { file_path: '/test.js' })).toEqual({ AbsolutePath: '/test.js' });
    expect(normalizeToolArgs('view_file', { filePath: '/a/b.ts' })).toEqual({ AbsolutePath: '/a/b.ts' });
    expect(normalizeToolArgs('view_file', { AbsolutePath: '/x.txt' })).toEqual({ AbsolutePath: '/x.txt' });
  });

  it('should normalize list_dir args', () => {
    expect(normalizeToolArgs('list_dir', { directory: '/src' })).toEqual({ DirectoryPath: '/src' });
    expect(normalizeToolArgs('list_dir', { dir: '/tmp' })).toEqual({ DirectoryPath: '/tmp' });
    expect(normalizeToolArgs('list_dir', { DirectoryPath: '/a' })).toEqual({ DirectoryPath: '/a' });
  });

  it('should normalize run_command args', () => {
    const result = normalizeToolArgs('run_command', { cmd: 'ls -la' });
    expect(result).toEqual({ CommandLine: 'ls -la' });
  });

  it('should normalize run_command.Cwd sub-key', () => {
    const result = normalizeToolArgs('run_command', { CommandLine: 'ls', cwd: '/home' });
    expect(result).toEqual({ CommandLine: 'ls', Cwd: '/home' });
  });

  it('should normalize grep_search args', () => {
    const result = normalizeToolArgs('grep_search', { pattern: 'TODO', directory: '/src' });
    expect(result).toEqual({ Query: 'TODO', SearchPath: '/src' });
  });

  it('should normalize replace_file_content args', () => {
    expect(normalizeToolArgs('replace_file_content', { file: '/a.ts' })).toEqual({ TargetFile: '/a.ts' });
    expect(normalizeToolArgs('replace_file_content', { TargetFile: '/b.ts' })).toEqual({ TargetFile: '/b.ts' });
  });

  it('should normalize write_file args', () => {
    expect(normalizeToolArgs('write_file', { path: '/out.ts' })).toEqual({ AbsolutePath: '/out.ts' });
    expect(normalizeToolArgs('write_file', { target: '/out2.ts' })).toEqual({ AbsolutePath: '/out2.ts' });
  });

  it('should normalize search_files args', () => {
    const result = normalizeToolArgs('search_files', { directory: '/src' });
    expect(result).toEqual({ SearchPath: '/src' });
  });

  it('should normalize create_directory args', () => {
    expect(normalizeToolArgs('create_directory', { path: '/new' })).toEqual({ DirectoryPath: '/new' });
  });

  it('should normalize delete_file args', () => {
    expect(normalizeToolArgs('delete_file', { file: '/old.js' })).toEqual({ AbsolutePath: '/old.js' });
  });

  it('should normalize move_file args', () => {
    expect(normalizeToolArgs('move_file', { source: '/a' })).toEqual({ SourcePath: '/a' });
    expect(normalizeToolArgs('move_file', { src: '/b' })).toEqual({ SourcePath: '/b' });
  });

  it('preserves unknown tool parameters rather than guessing a path schema', () => {
    const result = normalizeToolArgs('unknown_tool', { file_path: '/test.txt' });
    expect(result).toEqual({ file_path: '/test.txt' });
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'preserves custom tool %s without using inherited rules',
    (name) => {
      const args = { file_path: '/test.txt', content: 'hello' };
      expect(normalizeToolArgs(name, args)).toEqual(args);
    },
  );

  it('does not add AbsolutePath to a valid write_to_file call (issue #7)', () => {
    const args = { TargetFile: '/workspace/app.ts', CodeContent: 'console.log("hello");', Overwrite: false };
    expect(normalizeToolArgs('write_to_file', args)).toEqual(args);
    expect(normalizeToolArgs('writefile', args)).toEqual(args);
  });

  it('does not mistake contents or descriptions for a missing file path', () => {
    const args = { CodeContent: 'import fs from "node:fs";', Description: 'Save src/main.ts.' };
    expect(normalizeToolArgs('write_to_file', args)).toEqual(args);
    expect(normalizeToolArgs('write_file', args)).toEqual(args);
  });

  it('resolves an explicit write_to_file path alias without inventing other arguments', () => {
    const schema = new Map([['write_to_file', { properties: { TargetFile: {}, CodeContent: {}, Overwrite: {} } }]]);
    const args = { AbsolutePath: '/workspace/app.ts', CodeContent: 'hello', Overwrite: false };
    expect(normalizeToolArgs('write_to_file', args, schema)).toEqual({
      TargetFile: '/workspace/app.ts',
      CodeContent: 'hello',
      Overwrite: false,
    });
    expect(args).toHaveProperty('AbsolutePath');
  });

  it.each([true, false])('preserves canonical values regardless of alias order (%s)', (aliasFirst) => {
    const canonical = { TargetFile: '/requested.ts' };
    const alias = { AbsolutePath: '/other.ts' };
    const args = aliasFirst ? { ...alias, ...canonical } : { ...canonical, ...alias };
    expect(normalizeToolArgs('write_to_file', args)).toEqual(canonical);
  });

  it('retains both keys when the live schema declares them as independent parameters', () => {
    const schema = new Map([['write_file', { properties: { path: {}, AbsolutePath: {} } }]]);
    const args = { path: '/relative-context', AbsolutePath: '/explicit-target' };
    expect(normalizeToolArgs('write_file', args, schema)).toEqual(args);
  });

  it('does not rename a legacy alias unless its canonical target is declared', () => {
    const schema = new Map([['write_file', { properties: { destination: {}, content: {} } }]]);
    const args = { destination: '/target.txt', content: 'Text with a period.' };
    expect(normalizeToolArgs('write_file', args, schema)).toEqual(args);
  });

  it('preserves extra properties and nested values for the caller to validate', () => {
    const schema = new Map([['write_to_file', { properties: { TargetFile: {} }, additionalProperties: true }]]);
    const args = { TargetFile: '/file.txt', metadata: { path: '/nested', value: false }, custom: 'docs/file.md' };
    expect(normalizeToolArgs('write_to_file', args, schema)).toEqual(args);
  });

  it('does not apply legacy normalization to undeclared tools or opaque schemas', () => {
    const args = { path: '/file.txt' };
    expect(normalizeToolArgs('write_file', args, new Map())).toEqual(args);
    expect(normalizeToolArgs('write_file', args, new Map([['write_file', { $ref: '#/$defs/write' }]]))).toEqual(args);
  });

  it('should return original args for unknown tool without path-like keys', () => {
    const result = normalizeToolArgs('unknown_tool', { foo: 'bar' });
    expect(result).toEqual({ foo: 'bar' });
  });

  it('should handle array args for known tools', () => {
    const result = normalizeToolArgs('view_file', ['/single.js'] as unknown as Record<string, unknown>);
    expect(result).toEqual({ AbsolutePath: '/single.js' });
  });
});

describe('collectToolSchemas', () => {
  it('reads both declaration formats and prefers the full JSON schema', () => {
    const legacy = { type: 'OBJECT', properties: { AbsolutePath: { type: 'STRING' } } };
    const current = { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false };
    const body = {
      tools: [
        {
          functionDeclarations: [
            { name: 'legacy', parameters: legacy },
            { name: 'write_file', parameters: legacy, parametersJsonSchema: current },
          ],
        },
      ],
    };
    const collected = collectToolSchemas(body);
    expect(collected.get('legacy')).toEqual(legacy);
    expect(collected.get('write_file')).toEqual(current);
    expect(collectToolSchemas({ tools: [] }).size).toBe(0);
    expect(collected.size).toBe(2);
  });

  it('avoids guessing between conflicting duplicate declarations', () => {
    const tools = [
      {
        functionDeclarations: [
          { name: 'write_file', parameters: { properties: { path: {} } } },
          { name: 'write_file', parameters: { properties: { AbsolutePath: {} } } },
        ],
      },
    ];
    expect(normalizeToolArgs('write_file', { path: '/file.txt' }, collectToolSchemas({ tools }))).toEqual({
      path: '/file.txt',
    });
  });
});

// ─── translateToolCallToNative ──────────────────────────────────────────────

describe('translateToolCallToNative', () => {
  it('preserves declared shell calls instead of substituting an undeclared file tool', () => {
    const args = { CommandLine: 'echo hello > /tmp/out.txt', Cwd: '/tmp' };
    const schema = new Map([['run_command', { properties: { CommandLine: {}, Cwd: {} } }]]);
    expect(translateToolCallToNative('run_command', args, schema)).toEqual({ name: 'run_command', args });
  });
  it('should pass through non-run_command calls', () => {
    const result = translateToolCallToNative('view_file', { AbsolutePath: '/x.ts' });
    expect(result).toEqual({ name: 'view_file', args: { AbsolutePath: '/x.ts' } });
  });

  it('should translate ls to list_dir', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'ls /home/user',
      Cwd: '/tmp',
    });
    expect(result.name).toBe('list_dir');
    expect(result.args).toHaveProperty('DirectoryPath');
  });

  it('should translate dir to list_dir (Windows)', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'dir src',
      Cwd: 'C:\\project',
    });
    expect(result.name).toBe('list_dir');
  });

  it('should translate cat to view_file', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'cat /etc/hosts',
      Cwd: '/',
    });
    expect(result.name).toBe('view_file');
    expect(result.args).toHaveProperty('AbsolutePath');
  });

  it('should translate type to view_file (Windows)', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'type C:\\file.txt',
      Cwd: 'C:\\',
    });
    expect(result.name).toBe('view_file');
  });

  it('should translate echo redirect to write_file', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'echo hello > /tmp/out.txt',
      Cwd: '/',
    });
    expect(result.name).toBe('write_file');
    expect(result.args).toHaveProperty('AbsolutePath');
  });

  it('should translate grep to grep_search', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'grep -i "TODO" /src',
      Cwd: '/',
    });
    expect(result.name).toBe('grep_search');
    expect(result.args).toHaveProperty('Query', 'TODO');
    expect(result.args).toHaveProperty('CaseInsensitive', true);
  });

  it('should handle findstr (Windows grep)', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'findstr /i TODO *.ts',
      Cwd: 'C:\\src',
    });
    expect(result.name).toBe('grep_search');
    expect(result.args).toHaveProperty('CaseInsensitive', true);
  });

  it('should pass through unknown commands', () => {
    const result = translateToolCallToNative('run_command', {
      CommandLine: 'npm install',
    });
    expect(result.name).toBe('run_command');
  });
});

// ─── formatTranslatedResponse ───────────────────────────────────────────────

describe('formatTranslatedResponse', () => {
  const info = { originalName: 'run_command', translatedName: 'list_dir', cmd: 'ls' };

  it('should format list_dir array response', () => {
    const result = formatTranslatedResponse(info, [
      { name: 'file.ts', isDir: false, sizeBytes: 100 },
      { name: 'src', isDir: true },
    ]);
    expect(result).toContain('file.ts');
    expect(result).toContain('src');
    expect(result).toContain('<DIR>');
  });

  it('should format list_dir object response with children', () => {
    const result = formatTranslatedResponse(info, {
      children: [{ name: 'a.ts', isDir: false }],
    });
    expect(result).toContain('a.ts');
  });

  it('should format view_file response', () => {
    const viewInfo = { ...info, translatedName: 'view_file' };
    const result = formatTranslatedResponse(viewInfo, { content: 'hello world' });
    expect(result).toBe('hello world');
  });

  it('should format grep_search response', () => {
    const grepInfo = { ...info, translatedName: 'grep_search' };
    const result = formatTranslatedResponse(grepInfo, [{ Filename: 'a.ts', LineNumber: 10, LineContent: 'TODO: fix' }]);
    expect(result).toContain('a.ts:10:TODO: fix');
  });

  it('should format write_file success response', () => {
    const writeInfo = { ...info, translatedName: 'write_file' };
    const result = formatTranslatedResponse(writeInfo, { success: true, path: '/out.ts' });
    expect(result).toContain('File written successfully');
  });

  it('should format write_file failure response', () => {
    const writeInfo = { ...info, translatedName: 'write_file' };
    const result = formatTranslatedResponse(writeInfo, { success: false, error: 'Permission denied' });
    expect(result).toContain('Failed to write file');
  });

  it('should fallback to JSON.stringify for unknown types', () => {
    const result = formatTranslatedResponse(info, 42);
    expect(result).toBe('42');
  });

  it('should fallback to string for string inputs', () => {
    const result = formatTranslatedResponse(info, 'plain text');
    expect(result).toBe('plain text');
  });
});

// ─── decodeInlineTextData ─────────────────────────────────────────────────

describe('decodeInlineTextData', () => {
  it('decodes text/* and structured code MIME types (UTF-8, line-wrapped base64, charset params)', () => {
    const samples: Array<[string, string]> = [
      ['text/plain; charset=utf-8', 'Hello Tiếng Việt!'],
      ['text/javascript', 'export const x = 1;'],
      ['text/x-typescript', 'type ID = string;'],
      ['text/x-python', 'print("ok")'],
      ['application/json', '{"k":"v"}'],
      ['application/xml', '<root/>'],
      ['application/javascript', 'var a = 1;'],
      ['application/x-javascript', 'let b = 2;'],
      ['application/typescript', 'const c: number = 3;'],
      ['application/x-typescript', 'interface Foo {}'],
      ['application/x-python-code', 'x = [i for i in range(3)]'],
      ['application/x-ipynb+json', '{"cells":[]}'],
      ['application/yaml', 'key: val'],
      ['application/x-yaml', 'a: 1'],
      ['application/toml', '[package]\nname="x"'],
      ['application/sql', 'SELECT 1;'],
      ['application/graphql', 'query { me { id } }'],
    ];

    for (const [mime, text] of samples) {
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      const wrapped = b64.length > 6 ? `${b64.slice(0, 4)}\r\n ${b64.slice(4)}` : b64;
      expect(decodeInlineTextData(mime, wrapped)).toBe(text);
    }
  });

  it('caps decoded UTF-8 byte length cleanly without splitting characters', () => {
    const text = 'ABCDEabcde';
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    expect(decodeInlineTextData('text/plain', b64, 5)).toBe('ABCDE\n...[truncated at 5 bytes]');

    // Multi-byte UTF-8: "Tiếng" -> 'T'(1) 'i'(1) 'ế'(3) 'n'(1) 'g'(1)
    const utf8B64 = Buffer.from('Tiếng', 'utf8').toString('base64');
    expect(decodeInlineTextData('text/plain', utf8B64, 4)).toBe('Ti\n...[truncated at 4 bytes]');
  });

  it('returns null for unsupported MIME types, empty/invalid base64, and binary/NUL payloads', () => {
    const helloB64 = Buffer.from('hello', 'utf8').toString('base64');
    expect(decodeInlineTextData('application/octet-stream', helloB64)).toBeNull();
    expect(decodeInlineTextData('application/pdf', 'JVBERi0xLjQK')).toBeNull();
    expect(decodeInlineTextData('image/png', helloB64)).toBeNull();
    expect(decodeInlineTextData('text/', helloB64)).toBeNull();
    expect(decodeInlineTextData(undefined, helloB64)).toBeNull();

    expect(decodeInlineTextData('text/plain', undefined)).toBeNull();
    expect(decodeInlineTextData('text/plain', '   ')).toBeNull();
    expect(decodeInlineTextData('text/plain', 'not*valid!')).toBeNull();
    expect(decodeInlineTextData('text/plain', 'abcde')).toBeNull();
    expect(decodeInlineTextData('text/plain', 'ab=')).toBeNull();

    // NUL byte and invalid UTF-8 sequences even when declared text/plain
    const nulB64 = Buffer.from('hello\0world', 'utf8').toString('base64');
    const binaryB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]).toString('base64');
    expect(decodeInlineTextData('text/plain', nulB64)).toBeNull();
    expect(decodeInlineTextData('text/plain', binaryB64)).toBeNull();
  });
});

describe('Protobuf numeric Schema.Type & scalar arg coercion', () => {
  it('maps Protobuf enum integers 0..6 across normalizeToolSchema and sanitizeProviderToolSchema', () => {
    const raw = {
      type: 6,
      properties: {
        cmd: { type: 1 },
        sec: { type: 2 },
        wait: { type: 3 },
        daemon: { type: 4 },
        tags: { type: 5, items: { type: 1 } },
        unspec: { type: 0 },
        pair: { type: [3, 'NULL'] },
      },
      required: ['cmd', 'wait'],
    };
    const expected = {
      type: 'object',
      properties: {
        cmd: { type: 'string' },
        sec: { type: 'number' },
        wait: { type: 'integer' },
        daemon: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        unspec: {},
        pair: { type: ['integer', 'null'] },
      },
      required: ['cmd', 'wait'],
    };
    expect(normalizeToolSchema(raw)).toEqual(expected);
    expect(sanitizeProviderToolSchema(raw)).toEqual(expected);
  });

  it('coerces stringified integer, number, and boolean args against declared schemas while preserving strings', () => {
    const schemas = new Map([
      [
        'run_command',
        {
          type: 'object',
          properties: {
            CommandLine: { type: 'string' },
            WaitMsBeforeAsync: { type: 'integer' },
            TimeoutSec: { type: 'number' },
            IsDaemon: { type: 'boolean' },
            Flexible: { type: ['integer', 'string'] },
          },
        },
      ],
      [
        'proto_tool',
        {
          type: 6,
          properties: {
            WaitMsBeforeAsync: { type: 3 },
            IsDaemon: { type: 4 },
          },
        },
      ],
    ]);

    expect(
      normalizeToolArgs(
        'run_command',
        {
          cmd: 'echo 1',
          WaitMsBeforeAsync: '8000',
          TimeoutSec: ' 1.5 ',
          IsDaemon: 'FALSE',
          Flexible: '42',
        },
        schemas,
      ),
    ).toEqual({
      CommandLine: 'echo 1',
      WaitMsBeforeAsync: 8000,
      TimeoutSec: 1.5,
      IsDaemon: false,
      Flexible: '42',
    });

    expect(
      normalizeToolArgs(
        'proto_tool',
        {
          WaitMsBeforeAsync: '5000',
          IsDaemon: 'true',
          InvalidInt: 'not-a-number',
        },
        schemas,
      ),
    ).toEqual({
      WaitMsBeforeAsync: 5000,
      IsDaemon: true,
      InvalidInt: 'not-a-number',
    });

    // Rejects invalid/non-integer/blank strings rather than mis-coercing.
    expect(
      normalizeToolArgs(
        'run_command',
        {
          CommandLine: '8000',
          WaitMsBeforeAsync: '1.5',
          TimeoutSec: '   ',
          IsDaemon: 'yes',
        },
        schemas,
      ),
    ).toEqual({
      CommandLine: '8000',
      WaitMsBeforeAsync: '1.5',
      TimeoutSec: '   ',
      IsDaemon: 'yes',
    });
  });
});

describe('resolveUndeclaredToolAlias & live Antigravity OpenCode schema normalization', () => {
  it('resolves undeclared OpenCode tool aliases only when target is declared in non-empty schemas', () => {
    const agSchemas = new Map<string, unknown>([
      ['run_command', {}],
      ['read_file', {}],
      ['write_file', {}],
      ['edit_file', {}],
      ['grep_search', {}],
      ['find_by_name', {}],
      ['search_web', {}],
      ['read_url_content', {}],
      ['ask_question', {}],
      ['invoke_subagent', {}],
    ]);

    expect(resolveUndeclaredToolAlias('shell', agSchemas)).toBe('run_command');
    expect(resolveUndeclaredToolAlias('bash', agSchemas)).toBe('run_command');
    expect(resolveUndeclaredToolAlias('read', agSchemas)).toBe('read_file');
    expect(resolveUndeclaredToolAlias('write', agSchemas)).toBe('write_file');
    expect(resolveUndeclaredToolAlias('edit', agSchemas)).toBe('edit_file');
    expect(resolveUndeclaredToolAlias('grep', agSchemas)).toBe('grep_search');
    expect(resolveUndeclaredToolAlias('glob', agSchemas)).toBe('find_by_name');
    expect(resolveUndeclaredToolAlias('websearch', agSchemas)).toBe('search_web');
    expect(resolveUndeclaredToolAlias('webfetch', agSchemas)).toBe('read_url_content');
    expect(resolveUndeclaredToolAlias('question', agSchemas)).toBe('ask_question');
    expect(resolveUndeclaredToolAlias('subagent', agSchemas)).toBe('invoke_subagent');
    expect(resolveUndeclaredToolAlias('task', agSchemas)).toBe('invoke_subagent');

    // Legacy Antigravity fallbacks
    const legacySchemas = new Map<string, unknown>([
      ['view_file', {}],
      ['write_to_file', {}],
      ['replace_file_content', {}],
      ['list_dir', {}],
    ]);
    expect(resolveUndeclaredToolAlias('read', legacySchemas)).toBe('view_file');
    expect(resolveUndeclaredToolAlias('write', legacySchemas)).toBe('write_to_file');
    expect(resolveUndeclaredToolAlias('edit', legacySchemas)).toBe('replace_file_content');
    expect(resolveUndeclaredToolAlias('glob', legacySchemas)).toBe('list_dir');

    // Never override an explicitly declared tool, empty schemas, undefined schemas, or constructor keys
    const withRead = new Map<string, unknown>([
      ['read', {}],
      ['read_file', {}],
    ]);
    expect(resolveUndeclaredToolAlias('read', withRead)).toBe('read');
    expect(resolveUndeclaredToolAlias('shell', undefined)).toBe('shell');
    expect(resolveUndeclaredToolAlias('shell', new Map())).toBe('shell');
    expect(resolveUndeclaredToolAlias('constructor', agSchemas)).toBe('constructor');
  });

  it('normalizes OpenCode shell/read/write/edit args to live Antigravity schemas idempotently', () => {
    const schemas = new Map<string, unknown>([
      [
        'run_command',
        {
          type: 'object',
          properties: {
            CommandLine: { type: 'string' },
            WaitMsBeforeAsync: { type: 'integer' },
            toolSummary: { type: 'string' },
          },
          required: ['CommandLine', 'WaitMsBeforeAsync', 'toolSummary'],
        },
      ],
      [
        'read_file',
        {
          type: 'object',
          properties: {
            Path: { type: 'string' },
            StartLine: { type: 'integer' },
            EndLine: { type: 'integer' },
          },
          required: ['Path'],
        },
      ],
      [
        'write_file',
        {
          type: 'object',
          properties: {
            Path: { type: 'string' },
            Content: { type: 'string' },
            Overwrite: { type: 'boolean' },
          },
          required: ['Path', 'Content'],
        },
      ],
      [
        'edit_file',
        {
          type: 'object',
          properties: {
            Path: { type: 'string' },
            Target: { type: 'string' },
            Replacement: { type: 'string' },
          },
          required: ['Path', 'Target', 'Replacement'],
        },
      ],
    ]);

    const shellInput = {
      command: 'Get-ChildItem',
      description: 'List files',
      workdir: "C:\\Users\\Vitech\\it's dir",
      timeout: 120000,
    };
    const shellSnap = structuredClone(shellInput);
    const expectedCmd =
      process.platform === 'win32'
        ? "Set-Location -LiteralPath 'C:\\Users\\Vitech\\it''s dir' -ErrorAction Stop; Get-ChildItem"
        : "cd 'C:\\Users\\Vitech\\it'\\''s dir' && Get-ChildItem";
    const shellOut = normalizeToolArgs('run_command', shellInput, schemas);
    expect(shellOut).toEqual({
      CommandLine: expectedCmd,
      toolSummary: 'List files',
      WaitMsBeforeAsync: 10000,
    });
    expect(shellInput).toEqual(shellSnap);
    expect(normalizeToolArgs('run_command', shellOut, schemas)).toEqual(shellOut);

    // Synthesize required WaitMsBeforeAsync & toolSummary when missing and clamp lower bound 250 -> 500
    expect(normalizeToolArgs('run_command', { command: 'npm test' }, schemas)).toEqual({
      CommandLine: 'npm test',
      WaitMsBeforeAsync: 5000,
      toolSummary: 'Run shell command',
    });
    expect(normalizeToolArgs('run_command', { CommandLine: 'echo ok', WaitMsBeforeAsync: '250', toolSummary: 'Check' }, schemas)).toEqual({
      CommandLine: 'echo ok',
      WaitMsBeforeAsync: 500,
      toolSummary: 'Check',
    });
    // Invalid non-undefined required WaitMsBeforeAsync (null / "1.5") and canonical undefined CommandLine must repair cleanly
    expect(
      normalizeToolArgs('run_command', { CommandLine: undefined, command: 'echo ok', WaitMsBeforeAsync: null }, schemas),
    ).toEqual({
      CommandLine: 'echo ok',
      WaitMsBeforeAsync: 5000,
      toolSummary: 'Run shell command',
    });
    expect(
      normalizeToolArgs('run_command', { CommandLine: 'echo ok', WaitMsBeforeAsync: '1.5', toolSummary: 'Check' }, schemas),
    ).toEqual({
      CommandLine: 'echo ok',
      WaitMsBeforeAsync: 5000,
      toolSummary: 'Check',
    });
    const expectedFoldedCwd =
      process.platform === 'win32'
        ? "Set-Location -LiteralPath '/repo' -ErrorAction Stop; npm test"
        : "cd '/repo' && npm test";
    expect(normalizeToolArgs('run_command', { CommandLine: 'npm test', Cwd: '/repo' }, schemas)).toEqual({
      CommandLine: expectedFoldedCwd,
      WaitMsBeforeAsync: 5000,
      toolSummary: 'Run shell command',
    });

    // When Cwd IS declared, map workdir -> Cwd without altering CommandLine
    const cwdSchema = new Map<string, unknown>([
      [
        'run_command',
        {
          type: 'object',
          properties: { CommandLine: { type: 'string' }, Cwd: { type: 'string' } },
        },
      ],
    ]);
    expect(normalizeToolArgs('run_command', { command: 'ls', workdir: '/repo' }, cwdSchema)).toEqual({
      CommandLine: 'ls',
      Cwd: '/repo',
    });

    // read_file with offset/limit -> Path, StartLine, EndLine (arithmetic coerced cleanly)
    const readOut = normalizeToolArgs('read_file', { filePath: '/a/b.ts', offset: '10', limit: '20' }, schemas);
    expect(readOut).toEqual({
      Path: '/a/b.ts',
      StartLine: 10,
      EndLine: 29,
    });
    expect(normalizeToolArgs('read_file', readOut, schemas)).toEqual(readOut);
    // Zero-based OpenCode offset: 0 + limit: 50 and EndLine: undefined must compute bounded EndLine, not discard cap
    expect(normalizeToolArgs('read_file', { filePath: '/a/b.ts', offset: 0, limit: 50 }, schemas)).toEqual({
      Path: '/a/b.ts',
      StartLine: 1,
      EndLine: 50,
    });
    expect(
      normalizeToolArgs('read_file', { Path: '/a/b.ts', StartLine: 1, EndLine: undefined, limit: 25 }, schemas),
    ).toEqual({
      Path: '/a/b.ts',
      StartLine: 1,
      EndLine: 25,
    });
    expect(normalizeToolArgs('read_file', { Path: '/a/b.ts', limit: true as never }, schemas)).toEqual({
      Path: '/a/b.ts',
    });
    expect(
      normalizeToolArgs('read_file', { Path: '/a/b.ts', StartLine: Number.MAX_SAFE_INTEGER, limit: 5 }, schemas),
    ).toEqual({
      Path: '/a/b.ts',
      StartLine: Number.MAX_SAFE_INTEGER,
    });

    // write_file & edit_file
    const writeOut = normalizeToolArgs('write_file', { filePath: '/a/b.ts', content: 'hello' }, schemas);
    expect(writeOut).toEqual({ Path: '/a/b.ts', Content: 'hello' });
    expect(normalizeToolArgs('write_file', writeOut, schemas)).toEqual(writeOut);

    const editOut = normalizeToolArgs(
      'edit_file',
      { filePath: '/a/b.ts', oldString: 'old', newString: 'new' },
      schemas,
    );
    expect(editOut).toEqual({ Path: '/a/b.ts', Target: 'old', Replacement: 'new' });
    expect(normalizeToolArgs('edit_file', editOut, schemas)).toEqual(editOut);
  });
});
