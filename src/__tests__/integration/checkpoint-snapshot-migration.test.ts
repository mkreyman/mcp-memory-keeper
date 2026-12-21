import { DatabaseManager } from '../../utils/database';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

describe('checkpoint snapshot migration', () => {
  it('backfills surviving legacy links once and retains snapshots after replacement and restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-migration-'));
    const filename = path.join(dir, 'context.db');
    let manager = new DatabaseManager({ filename });
    try {
      let db = manager.getDatabase();
      // Re-create the legacy checkpoint layout using the unchanged join tables.
      db.exec(`
        DROP TRIGGER capture_checkpoint_item_snapshots;
        DROP TRIGGER capture_checkpoint_file_snapshots;
        DROP TABLE checkpoint_item_snapshots;
        DROP TABLE checkpoint_file_snapshots;
        INSERT INTO sessions (id, name) VALUES ('s', 'legacy');
        INSERT INTO context_items (id, session_id, key, value) VALUES ('i', 's', 'key', 'before');
        INSERT INTO file_cache (id, session_id, file_path, content) VALUES ('f', 's', '/file', 'old');
        INSERT INTO checkpoints (id, session_id, name) VALUES ('c', 's', 'checkpoint');
        INSERT INTO checkpoint_items (id, checkpoint_id, context_item_id) VALUES ('ci', 'c', 'i');
        INSERT INTO checkpoint_files (id, checkpoint_id, file_cache_id) VALUES ('cf', 'c', 'f');
      `);
      manager.close();

      manager = new DatabaseManager({ filename });
      db = manager.getDatabase();
      db.exec(`
        INSERT OR REPLACE INTO context_items (id, session_id, key, value)
          VALUES ('i2', 's', 'key', 'after');
        DELETE FROM file_cache WHERE id = 'f';
      `);
      manager.close();
      manager = new DatabaseManager({ filename });
      db = manager.getDatabase();
      expect(
        db
          .prepare(
            "SELECT json_extract(snapshot, '$.value') AS value FROM checkpoint_item_snapshots"
          )
          .all()
      ).toEqual([{ value: 'before' }]);
      expect(
        db
          .prepare(
            "SELECT json_extract(snapshot, '$.content') AS content FROM checkpoint_file_snapshots"
          )
          .all()
      ).toEqual([{ content: 'old' }]);
      db.prepare("DELETE FROM checkpoints WHERE id = 'c'").run();
      expect(db.prepare('SELECT * FROM checkpoint_item_snapshots').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM checkpoint_file_snapshots').all()).toEqual([]);
    } finally {
      if (manager.getDatabase().open) manager.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
