import type Database from 'better-sqlite3';

// Keep the old join tables for compatibility, but snapshots must only depend
// on the checkpoint itself. A live item/file can be updated or deleted later.
//
// A snapshot row holds the captured metadata. The bulk of a record (an item's
// value, a file's content) lives in checkpoint_payloads and is shared by every
// snapshot with equal text, so frequent checkpoints, or caching the same file
// again, do not multiply the size of the database or of exports.
export function initializeCheckpointSnapshots(db: Database.Database): void {
  const definitions = [
    {
      snapshots: 'checkpoint_item_snapshots',
      links: 'checkpoint_items',
      source: 'context_items',
      sourceId: 'context_item_id',
      bulk: 'value',
      fields: [
        'key',
        'category',
        'priority',
        'metadata',
        'size',
        'is_private',
        'channel',
        'created_at',
        'updated_at',
      ],
    },
    {
      snapshots: 'checkpoint_file_snapshots',
      links: 'checkpoint_files',
      source: 'file_cache',
      sourceId: 'file_cache_id',
      bulk: 'content',
      fields: ['file_path', 'hash', 'size', 'last_read', 'updated_at'],
    },
  ];
  // All identifiers interpolated below are internal constants, never caller input.
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS checkpoint_payloads (
        id INTEGER PRIMARY KEY,
        content TEXT NOT NULL
      );
      -- Narrows the search for equal content without indexing all of it.
      CREATE INDEX IF NOT EXISTS idx_checkpoint_payloads_content
        ON checkpoint_payloads(length(content), substr(content, 1, 64));
    `);
    for (const { snapshots, sourceId } of definitions) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ${snapshots} (
          id TEXT PRIMARY KEY,
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE,
          ${sourceId} TEXT NOT NULL,
          snapshot TEXT NOT NULL,
          payload_id INTEGER REFERENCES checkpoint_payloads(id) -- NULL: no content
        );
        CREATE INDEX IF NOT EXISTS idx_${snapshots}_checkpoint ON ${snapshots}(checkpoint_id);
        CREATE INDEX IF NOT EXISTS idx_${snapshots}_payload ON ${snapshots}(payload_id);
      `);
    }
    for (const { snapshots, links, source, sourceId, bulk, fields } of definitions) {
      const metadata = `json_object(${fields.map(field => `'${field}', src.${field}`).join(', ')})`;
      const sameContent = `
        length(p.content) = length(src.${bulk})
        AND substr(p.content, 1, 64) = substr(src.${bulk}, 1, 64)
        AND p.content = src.${bulk}
      `;
      const storeContent = (rows: string) => `
        INSERT INTO checkpoint_payloads (content)
        SELECT DISTINCT src.${bulk}
        FROM ${source} src
        WHERE ${rows}
          AND src.${bulk} IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM checkpoint_payloads p WHERE ${sameContent});
      `;
      const payloadId = `(SELECT MIN(p.id) FROM checkpoint_payloads p WHERE ${sameContent})`;

      // An import stores the exported snapshot first, then the link with the same
      // id: that link must not capture the live row.
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS capture_${snapshots}
        AFTER INSERT ON ${links}
        WHEN NOT EXISTS (SELECT 1 FROM ${snapshots} WHERE id = NEW.id)
        BEGIN
          ${storeContent(`src.id = NEW.${sourceId}`)}
          INSERT INTO ${snapshots} (id, checkpoint_id, ${sourceId}, snapshot, payload_id)
          SELECT NEW.id, NEW.checkpoint_id, NEW.${sourceId}, ${metadata}, ${payloadId}
          FROM ${source} src WHERE src.id = NEW.${sourceId};
        END;

        CREATE TRIGGER IF NOT EXISTS release_${snapshots}
        AFTER DELETE ON ${snapshots}
        BEGIN
          DELETE FROM checkpoint_payloads
          WHERE id = OLD.payload_id
            AND NOT EXISTS (SELECT 1 FROM checkpoint_item_snapshots WHERE payload_id = OLD.payload_id)
            AND NOT EXISTS (SELECT 1 FROM checkpoint_file_snapshots WHERE payload_id = OLD.payload_id);
        END;
      `);

      // Upgrade existing checkpoints with the state still available at migration
      // time. Lost or overwritten historical data cannot be reconstructed. Only
      // links without a snapshot are read, so later starts build no payloads.
      // The checkpoints join skips links orphaned by a client that ran without
      // foreign keys (the sqlite3 CLI default): they would violate the snapshot
      // foreign key and stop the server from starting.
      const pending = `
        FROM ${links} link
        JOIN checkpoints cp ON cp.id = link.checkpoint_id
        JOIN ${source} src ON src.id = link.${sourceId}
        WHERE NOT EXISTS (SELECT 1 FROM ${snapshots} s WHERE s.id = link.id)
      `;
      db.exec(`
        ${storeContent(`src.id IN (SELECT link.${sourceId} ${pending})`)}
        INSERT INTO ${snapshots} (id, checkpoint_id, ${sourceId}, snapshot, payload_id)
        SELECT link.id, link.checkpoint_id, link.${sourceId}, ${metadata}, ${payloadId}
        ${pending};
      `);
    }
  })();
}
