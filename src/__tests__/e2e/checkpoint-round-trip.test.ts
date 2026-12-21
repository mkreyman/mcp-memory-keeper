import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

/**
 * E2E tests for GitHub issue #37: checkpoints (and their checkpoint_items /
 * checkpoint_files join rows) must survive a context_export -> context_import
 * round trip.
 *
 * Before the fix, exports carried the `checkpoints` rows but not the join rows,
 * and import restored neither — so a re-imported session lost its checkpoints.
 * The 0.5.0 export format adds `checkpointItems` / `checkpointFiles`, and import
 * rewires their foreign keys onto the freshly-generated ids.
 *
 * The round-trip test imports into a SEPARATE server instance (its own
 * DATA_DIR), so the only checkpoint named "cp-roundtrip" is the imported one —
 * otherwise context_restore_checkpoint (which matches by name across all
 * checkpoints) could resolve the original source checkpoint and mask a broken
 * import.
 *
 * @see https://github.com/mkreyman/mcp-memory-keeper/issues/37
 */

const SERVER_ENTRY = path.join(__dirname, '../../../dist/index.js');

/** A connected MCP server process with isolated JSON-RPC framing. */
interface Client {
  proc: ChildProcess;
  dataDir: string;
  exportsDir: string;
  call: (name: string, args: Record<string, unknown>) => Promise<string>;
  close: () => Promise<void>;
}

async function startServer(): Promise<Client> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-checkpoint-'));
  const exportsDir = path.join(dataDir, 'exports');
  const proc = spawn('node', [SERVER_ENTRY], {
    env: { ...process.env, DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if ((global as any).testProcesses) {
    (global as any).testProcesses.push(proc);
  }

  // A single persistent reader dispatches each response to its pending request
  // by id, so concurrent calls cannot share/consume each other's buffer.
  const pending = new Map<number, { resolve: (v: any) => void; timer: NodeJS.Timeout }>();
  let buffer = '';
  let nextId = 0;

  proc.stdout?.on('data', (data: Buffer) => {
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg);
      }
    }
  });

  const send = (method: string, params: Record<string, unknown>): Promise<any> =>
    new Promise((resolve, reject) => {
      const reqId = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error(`Timeout waiting for ${method} (id=${reqId})`));
      }, 5000);
      pending.set(reqId, { resolve, timer });
      proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: reqId }) + '\n');
    });

  const init = await send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'checkpoint-e2e', version: '1.0.0' },
  });
  expect(init.result).toHaveProperty('protocolVersion');
  proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await new Promise(resolve => setTimeout(resolve, 150));

  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const res = await send('tools/call', { name, arguments: args });
    return res.result?.content?.[0]?.text ?? JSON.stringify(res);
  };

  const close = async (): Promise<void> => {
    for (const p of pending.values()) clearTimeout(p.timer);
    pending.clear();
    if (!proc.killed) {
      proc.kill('SIGTERM');
      await new Promise<void>(resolve => {
        const t = setTimeout(() => {
          proc.kill('SIGKILL');
          resolve();
        }, 3000);
        proc.on('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      proc.removeAllListeners();
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  return { proc, dataDir, exportsDir, call, close };
}

/** Pull the export file path out of a context_export success message. */
function parseExportPath(exportText: string): string {
  const match = exportText.match(/to:\s*(.+?\.json)/);
  if (!match) throw new Error(`Could not parse export path from: ${exportText}`);
  return match[1];
}

describe('E2E: checkpoint export/import round trip (issue #37)', () => {
  let server: Client;

  beforeAll(async () => {
    server = await startServer();
  }, 15000);

  afterAll(async () => {
    await server?.close();
  });

  it('restores a checkpoint and its linked items + files into a clean instance', async () => {
    // --- Source instance: seed, checkpoint, export ---
    await server.call('context_session_start', { name: 'cp-source' });
    await server.call('context_save', { key: 'cp_item_a', value: 'value_a', category: 'task' });
    await server.call('context_save', { key: 'cp_item_b', value: 'value_b', category: 'note' });
    await server.call('context_cache_file', {
      filePath: '/tmp/checkpoint-test.ts',
      content: 'cached file content',
    });

    const cpText = await server.call('context_checkpoint', {
      name: 'cp-roundtrip',
      description: 'round trip checkpoint',
      includeFiles: true,
      includeGitStatus: false,
    });
    expect(cpText).toMatch(/Created checkpoint/i);
    expect(cpText).toMatch(/Context items:\s*2\b/);

    const exportText = await server.call('context_export', { confirmEmpty: true });
    const exportPath = parseExportPath(exportText);
    const exportBytes = fs.readFileSync(exportPath);

    // --- Fresh instance: import the file, so the imported checkpoint is the
    // ONLY one named "cp-roundtrip" (unambiguous restore-by-name). ---
    const importer = await startServer();
    try {
      fs.mkdirSync(importer.exportsDir, { recursive: true });
      const importFile = path.join(importer.exportsDir, 'incoming.json');
      fs.writeFileSync(importFile, exportBytes);

      const importText = await importer.call('context_import', { filePath: 'incoming.json' });
      expect(importText).toMatch(/Import successful/i);
      expect(importText).toMatch(/Context items:\s*2\b/);
      // 2 item links + 1 file link = 3, none dropped.
      expect(importText).toMatch(/Checkpoints:\s*1, links restored:\s*3$/m);

      // End-to-end proof: restoring reproduces the items AND the file, which can
      // only be true if the join rows were rewired onto the freshly-imported
      // rows in THIS instance.
      const restoreText = await importer.call('context_restore_checkpoint', {
        name: 'cp-roundtrip',
        restoreFiles: true,
      });
      expect(restoreText).toMatch(/Successfully restored from checkpoint/i);
      expect(restoreText).toMatch(/Context items:\s*2\b/);
      expect(restoreText).toMatch(/Files:\s*1\b/);
    } finally {
      await importer.close();
    }
  }, 20000);

  it('preserves checkpoint contents after ordinary saves, updates and deletion', async () => {
    await server.call('context_session_start', { name: 'immutable-source' });
    await server.call('context_save', {
      key: 'decision',
      value: 'original decision',
      category: 'decision',
      channel: 'design',
      private: true,
    });
    await server.call('context_save', { key: 'removed', value: 'original removed item' });
    await server.call('context_cache_file', {
      filePath: '/tmp/immutable.ts',
      content: 'original file contents',
    });
    await server.call('context_checkpoint', {
      name: 'immutable-cp',
      includeFiles: true,
      includeGitStatus: false,
    });
    await server.call('context_save', { key: 'decision', value: 'replacement decision' });
    await server.call('context_batch_delete', { keys: ['removed'] });
    await server.call('context_cache_file', {
      filePath: '/tmp/immutable.ts',
      content: 'replacement file contents',
    });

    const exported = JSON.parse(await server.call('context_export', { format: 'inline' }));
    const localRestore = await server.call('context_restore_checkpoint', { name: 'immutable-cp' });
    expect(localRestore).toMatch(/Context items:\s*2\b/);
    expect(localRestore).toMatch(/Files:\s*1\b/);
    const importer = await startServer();
    try {
      fs.writeFileSync(path.join(importer.exportsDir, 'immutable.json'), JSON.stringify(exported));
      expect(await importer.call('context_import', { filePath: 'immutable.json' })).toMatch(
        /Import successful/i
      );
      const restored = await importer.call('context_restore_checkpoint', { name: 'immutable-cp' });
      expect(restored).toMatch(/Context items:\s*2\b/);
      expect(restored).toMatch(/Files:\s*1\b/);
      const data = JSON.parse(await importer.call('context_export', { format: 'inline' }));
      expect(data.contextItems).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: 'decision',
            value: 'original decision',
            channel: 'design',
            is_private: 1,
          }),
          expect.objectContaining({ key: 'removed', value: 'original removed item' }),
        ])
      );
      expect(data.fileCache).toEqual([
        expect.objectContaining({ content: 'original file contents' }),
      ]);
    } finally {
      await importer.close();
    }
  }, 20000);

  it('reports legacy exports (no checkpointItems) as not imported, without error', async () => {
    const legacy = path.join(server.exportsDir, 'legacy-export.json');
    fs.mkdirSync(server.exportsDir, { recursive: true });
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        version: '0.4.0',
        session: { name: 'legacy', branch: 'main' },
        contextItems: [{ id: 'old-1', key: 'legacy_key', value: 'legacy_value' }],
        fileCache: [],
        checkpoints: [{ id: 'old-cp', session_id: 'old-sess', name: 'legacy-cp' }],
        // no checkpointItems / checkpointFiles keys
      })
    );
    try {
      const text = await server.call('context_import', { filePath: 'legacy-export.json' });
      expect(text).toMatch(/Import successful/i);
      expect(text).toMatch(/Context items:\s*1\b/);
      expect(text).toMatch(/Checkpoints in file:\s*1 \(not imported/i);
    } finally {
      fs.rmSync(legacy, { force: true });
    }
  });

  it('drops checkpoint links that point at skipped/absent rows and proves DB state', async () => {
    // 0.5.0 export with a checkpoint whose item link references an id that is
    // not present in contextItems — the checkpoint imports, the dangling link is
    // dropped, and a subsequent restore yields exactly the one valid item.
    const partial = path.join(server.exportsDir, 'partial-cp.json');
    fs.mkdirSync(server.exportsDir, { recursive: true });
    fs.writeFileSync(
      partial,
      JSON.stringify({
        version: '0.5.0',
        session: { name: 'partial', branch: 'main' },
        contextItems: [{ id: 'item-1', key: 'k1', value: 'v1' }],
        fileCache: [],
        checkpoints: [{ id: 'cp-1', session_id: 's', name: 'partial-cp' }],
        checkpointItems: [
          { id: 'l1', checkpoint_id: 'cp-1', context_item_id: 'item-1' }, // valid
          { id: 'l2', checkpoint_id: 'cp-1', context_item_id: 'missing' }, // dangling
        ],
        checkpointFiles: [],
      })
    );
    try {
      const text = await server.call('context_import', { filePath: 'partial-cp.json' });
      expect(text).toMatch(/Import successful/i);
      // 1 checkpoint, only the 1 valid link restored, 1 dangling link dropped.
      expect(text).toMatch(/Checkpoints:\s*1, links restored:\s*1 \(dropped 1 dangling\)/);

      // "partial-cp" is unique here, so restore-by-name is unambiguous.
      const restoreText = await server.call('context_restore_checkpoint', {
        name: 'partial-cp',
        restoreFiles: true,
      });
      expect(restoreText).toMatch(/Context items:\s*1\b/); // not 2 — dangling link was dropped
    } finally {
      fs.rmSync(partial, { force: true });
    }
  });

  it('merge import updates a colliding item in place and preserves a pre-existing checkpoint link', async () => {
    // Regression guard: a merge import whose item key collides with an existing
    // row must UPDATE in place (preserving the row id) rather than INSERT OR
    // REPLACE. REPLACE would cascade-delete the existing checkpoint's link.
    await server.call('context_session_start', { name: 'merge-target' });
    await server.call('context_save', { key: 'shared_key', value: 'original', category: 'task' });
    const cp = await server.call('context_checkpoint', {
      name: 'pre-merge-cp',
      includeFiles: false,
      includeGitStatus: false,
    });
    expect(cp).toMatch(/Context items:\s*1\b/);

    const mergeFile = path.join(server.exportsDir, 'merge-in.json');
    fs.mkdirSync(server.exportsDir, { recursive: true });
    fs.writeFileSync(
      mergeFile,
      JSON.stringify({
        version: '0.5.0',
        session: { name: 'incoming', branch: 'main' },
        contextItems: [{ id: 'x', key: 'shared_key', value: 'updated' }],
        fileCache: [],
        checkpoints: [],
        checkpointItems: [],
        checkpointFiles: [],
      })
    );
    try {
      const imp = await server.call('context_import', { filePath: 'merge-in.json', merge: true });
      expect(imp).toMatch(/Mode:\s*Merged/);

      // The colliding item was updated in place (value changed).
      const got = await server.call('context_get', { key: 'shared_key' });
      expect(got).toContain('updated');

      // The pre-existing checkpoint still restores its 1 item — the link
      // survived because the row id was preserved (no REPLACE-cascade).
      const restore = await server.call('context_restore_checkpoint', {
        name: 'pre-merge-cp',
        restoreFiles: false,
      });
      expect(restore).toMatch(/Context items:\s*1\b/);
      expect(await server.call('context_get', { key: 'shared_key' })).toContain('original');
    } finally {
      fs.rmSync(mergeFile, { force: true });
    }
  });

  it('exports unchanged contents once and restores the captured updated_at', async () => {
    const source = await startServer();
    const importer = await startServer();
    try {
      const content = 'x'.repeat(10000);
      await source.call('context_session_start', { name: 'many-checkpoints' });
      await source.call('context_save', { key: 'k', value: 'v' });
      await source.call('context_cache_file', { filePath: '/tmp/big.ts', content });
      for (const name of ['m1', 'm2', 'm3']) {
        // Caching the same content again replaces the row.
        await source.call('context_cache_file', { filePath: '/tmp/big.ts', content });
        await source.call('context_checkpoint', { name, includeGitStatus: false });
      }
      const exported = JSON.parse(await source.call('context_export', { format: 'inline' }));
      expect(exported.checkpointFiles).toHaveLength(3);
      expect(exported.checkpointPayloads).toHaveLength(2);

      for (const link of exported.checkpointItems) {
        const snapshot = JSON.parse(link.snapshot);
        link.snapshot = JSON.stringify({ ...snapshot, updated_at: '2020-01-01 00:00:00' });
      }
      fs.mkdirSync(importer.exportsDir, { recursive: true });
      fs.writeFileSync(path.join(importer.exportsDir, 'many.json'), JSON.stringify(exported));
      expect(await importer.call('context_import', { filePath: 'many.json' })).toMatch(
        /Checkpoints:\s*3, links restored:\s*6$/m
      );
      expect(await importer.call('context_restore_checkpoint', { name: 'm2' })).toMatch(
        /Files:\s*1\b/
      );
      const restored = JSON.parse(await importer.call('context_export', { format: 'inline' }));
      expect(restored.contextItems).toEqual([
        expect.objectContaining({ key: 'k', updated_at: '2020-01-01 00:00:00' }),
      ]);
      expect(restored.fileCache).toEqual([expect.objectContaining({ content })]);

      // Importing the same file again adds checkpoints, not copies of the content.
      for (let i = 0; i < 2; i++) {
        await importer.call('context_import', { filePath: 'many.json', merge: true });
      }
      const merged = JSON.parse(await importer.call('context_export', { format: 'inline' }));
      expect(merged.checkpointFiles).toHaveLength(6);
      expect(merged.checkpointPayloads).toHaveLength(2);
    } finally {
      await source.close();
      await importer.close();
    }
  }, 30000);

  it.each([
    ['0.5.0', false],
    ['0.6.0', true],
  ])(
    'keeps a %s checkpoint restorable when the file repeats a key or path',
    async (version, withPayloads) => {
      const name = `duplicate-${version}`;
      const file = path.join(server.exportsDir, `${name}.json`);
      const item = (value: string) => ({ key: 'dup', value, is_private: 0 });
      const cached = (content: string) => ({ file_path: '/dup', content });
      const ref = (snapshot: object, id: number) =>
        withPayloads ? { snapshot: JSON.stringify(snapshot), payload_id: id } : {};
      const itemRef = (id: number) => ref({ key: 'dup', is_private: 0 }, id);
      const fileRef = (id: number) => ref({ file_path: '/dup' }, id);
      fs.mkdirSync(server.exportsDir, { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          version,
          session: { name },
          contextItems: [
            { id: 'i1', ...item('a') },
            { id: 'i2', ...item('b') },
          ],
          fileCache: [
            { id: 'f1', ...cached('a') },
            { id: 'f2', ...cached('b') },
          ],
          checkpoints: [{ id: 'c', name }],
          checkpointItems: [
            { checkpoint_id: 'c', context_item_id: 'i1', ...itemRef(1) },
            { checkpoint_id: 'c', context_item_id: 'i2', ...itemRef(2) },
          ],
          checkpointFiles: [
            { checkpoint_id: 'c', file_cache_id: 'f1', ...fileRef(3) },
            { checkpoint_id: 'c', file_cache_id: 'f2', ...fileRef(4) },
          ],
          ...(withPayloads && {
            checkpointPayloads: ['a', 'b', 'a', 'b'].map((content, index) => ({
              id: index + 1,
              content,
            })),
          }),
        })
      );
      try {
        expect(await server.call('context_import', { filePath: `${name}.json` })).toMatch(
          /links restored:\s*2 \(dropped 2 duplicate\)/
        );
        const restored = await server.call('context_restore_checkpoint', { name });
        expect(restored).toMatch(/Context items:\s*1\b/);
        expect(restored).toMatch(/Files:\s*1\b/);
        // Timestamps absent from the file fall back to now, not NULL.
        const data = JSON.parse(await server.call('context_export', { format: 'inline' }));
        expect(data.contextItems).toEqual([
          expect.objectContaining({
            created_at: expect.any(String),
            updated_at: expect.any(String),
          }),
        ]);
      } finally {
        fs.rmSync(file, { force: true });
      }
    }
  );

  it('keeps captured contents apart from newer live rows on import, and drops broken payloads', async () => {
    const file = path.join(server.exportsDir, 'captured.json');
    const snapshot = JSON.stringify({ key: 'k', is_private: 0 });
    fs.mkdirSync(server.exportsDir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: '0.6.0',
        session: { name: 'captured' },
        contextItems: [{ id: 'i', key: 'k', value: 'newer live value' }],
        fileCache: [],
        checkpoints: [{ id: 'c', name: 'captured-cp' }],
        checkpointItems: [
          { checkpoint_id: 'c', context_item_id: 'i', snapshot, payload_id: 1 },
          { checkpoint_id: 'c', context_item_id: 'x', snapshot, payload_id: 99 },
        ],
        checkpointFiles: [
          {
            checkpoint_id: 'c',
            file_cache_id: 'f',
            snapshot: JSON.stringify({ file_path: '/empty' }),
            payload_id: null,
          },
        ],
        checkpointPayloads: [{ id: 1, content: 'captured value' }],
      })
    );
    try {
      expect(await server.call('context_import', { filePath: 'captured.json' })).toMatch(
        /links restored:\s*2 \(dropped 1 dangling\)/
      );
      expect(await server.call('context_restore_checkpoint', { name: 'captured-cp' })).toMatch(
        /Files:\s*1\b/
      );
      const data = JSON.parse(await server.call('context_export', { format: 'inline' }));
      expect(data.contextItems).toEqual([expect.objectContaining({ value: 'captured value' })]);
      expect(data.fileCache).toEqual([
        expect.objectContaining({ file_path: '/empty', content: null }),
      ]);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
});
