import type Database from 'better-sqlite3';

// Keep the old join tables for compatibility, but snapshots must only depend
// on the checkpoint itself. A live item/file can be updated or deleted later.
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
  db.transaction(() => {
    for (const { snapshots, links, source, sourceId, fields } of definitions) {
      // All identifiers are internal constants, never caller input.
      const payload = `json_object(${fields.map(field => `'${field}', src.${field}`).join(', ')})`;
      db.exec(`
        CREATE TABLE IF NOT EXISTS ${snapshots} (
          id TEXT PRIMARY KEY,
          checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE,
          ${sourceId} TEXT NOT NULL,
          snapshot TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_${snapshots}_checkpoint ON ${snapshots}(checkpoint_id);
        CREATE TRIGGER IF NOT EXISTS capture_${snapshots}
        AFTER INSERT ON ${links}
        BEGIN
          INSERT INTO ${snapshots} (id, checkpoint_id, ${sourceId}, snapshot)
          SELECT NEW.id, NEW.checkpoint_id, NEW.${sourceId}, ${payload}
          FROM ${source} src WHERE src.id = NEW.${sourceId};
        END;
        -- Upgrade existing checkpoints with the state still available at migration
        -- time. Lost or overwritten historical data cannot be reconstructed.
        INSERT OR IGNORE INTO ${snapshots} (id, checkpoint_id, ${sourceId}, snapshot)
        SELECT link.id, link.checkpoint_id, link.${sourceId}, ${payload}
        FROM ${links} link JOIN ${source} src ON src.id = link.${sourceId};
      `);
    }
  })();
}
