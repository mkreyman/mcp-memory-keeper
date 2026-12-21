import type Database from 'better-sqlite3';

// Keep the old join tables for compatibility, but snapshots must only depend
// on the checkpoint itself. A live item/file can be updated or deleted later.
//
// The captured contents live in checkpoint_payloads and are shared: a record
// that did not change between two checkpoints is stored once, so frequent
// automatic checkpoints do not multiply the size of the database or of exports.
// source_id only narrows the search for an identical payload; it is not a
// foreign key, because the live row may disappear.
export function initializeCheckpointSnapshots(db: Database.Database): void {
  const definitions = [
    {
      snapshots: 'checkpoint_item_snapshots',
      links: 'checkpoint_items',
      source: 'context_items',
      sourceId: 'context_item_id',
      fields: [
        'key',
        'value',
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
      fields: ['file_path', 'content', 'hash', 'size', 'last_read', 'updated_at'],
    },
  ];
  // All identifiers interpolated below are internal constants, never caller input.
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS checkpoint_payloads (
        id INTEGER PRIMARY KEY,
        source_id TEXT NOT NULL,
        snapshot TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_checkpoint_payloads_source ON checkpoint_payloads(source_id);
    `);
    for (const { snapshots, sourceId } of definitions) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ${snapshots} (
          id TEXT PRIMARY KEY,
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE,
          ${sourceId} TEXT NOT NULL,
          payload_id INTEGER NOT NULL REFERENCES checkpoint_payloads(id)
        );
        CREATE INDEX IF NOT EXISTS idx_${snapshots}_checkpoint ON ${snapshots}(checkpoint_id);
        CREATE INDEX IF NOT EXISTS idx_${snapshots}_payload ON ${snapshots}(payload_id);
      `);
    }
    for (const { snapshots, links, source, sourceId, fields } of definitions) {
      const payload = `json_object(${fields.map(field => `'${field}', src.${field}`).join(', ')})`;
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS capture_${snapshots}
        AFTER INSERT ON ${links}
        BEGIN
          INSERT INTO checkpoint_payloads (source_id, snapshot)
          SELECT src.id, ${payload}
          FROM ${source} src
          WHERE src.id = NEW.${sourceId}
            AND NOT EXISTS (
              SELECT 1 FROM checkpoint_payloads p
              WHERE p.source_id = src.id AND p.snapshot = ${payload}
            );
          INSERT INTO ${snapshots} (id, checkpoint_id, ${sourceId}, payload_id)
          SELECT NEW.id, NEW.checkpoint_id, NEW.${sourceId}, MIN(p.id)
          FROM ${source} src
          JOIN checkpoint_payloads p ON p.source_id = src.id AND p.snapshot = ${payload}
          WHERE src.id = NEW.${sourceId}
          GROUP BY src.id;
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
      `;
      const missing = `NOT EXISTS (SELECT 1 FROM ${snapshots} s WHERE s.id = link.id)`;
      db.exec(`
        INSERT INTO checkpoint_payloads (source_id, snapshot)
        SELECT src.id, ${payload}
        FROM ${source} src
        WHERE src.id IN (SELECT link.${sourceId} ${pending} WHERE ${missing})
          AND NOT EXISTS (
            SELECT 1 FROM checkpoint_payloads p
            WHERE p.source_id = src.id AND p.snapshot = ${payload}
          );
        INSERT INTO ${snapshots} (id, checkpoint_id, ${sourceId}, payload_id)
        SELECT link.id, link.checkpoint_id, link.${sourceId}, MIN(p.id)
        ${pending}
        JOIN checkpoint_payloads p ON p.source_id = src.id AND p.snapshot = ${payload}
        WHERE ${missing}
        GROUP BY link.id;
      `);
    }
  })();
}
