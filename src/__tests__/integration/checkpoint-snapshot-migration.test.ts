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
        DROP TABLE checkpoint_payloads;
        INSERT INTO sessions (id, name) VALUES ('s', 'legacy');
        INSERT INTO context_items (id, session_id, key, value) VALUES ('i', 's', 'key', 'before');
        INSERT INTO file_cache (id, session_id, file_path, content) VALUES ('f', 's', '/file', 'old');
        INSERT INTO checkpoints (id, session_id, name) VALUES ('c', 's', 'checkpoint');
        INSERT INTO checkpoint_items (id, checkpoint_id, context_item_id) VALUES ('ci', 'c', 'i');
        INSERT INTO checkpoint_files (id, checkpoint_id, file_cache_id) VALUES ('cf', 'c', 'f');
      `);
      // A link whose checkpoint was deleted by a client without foreign keys must
      // not stop the upgrade.
      db.pragma('foreign_keys = OFF');
      db.exec(
        "INSERT INTO checkpoint_items (id, checkpoint_id, context_item_id) VALUES ('orphan', 'gone', 'i')"
      );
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
            'SELECT p.content AS value FROM checkpoint_item_snapshots s JOIN checkpoint_payloads p ON p.id = s.payload_id'
          )
          .all()
      ).toEqual([{ value: 'before' }]);
      expect(
        db
          .prepare(
            'SELECT p.content FROM checkpoint_file_snapshots s JOIN checkpoint_payloads p ON p.id = s.payload_id'
          )
          .all()
      ).toEqual([{ content: 'old' }]);
      db.prepare("DELETE FROM checkpoints WHERE id = 'c'").run();
      expect(db.prepare('SELECT * FROM checkpoint_item_snapshots').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM checkpoint_file_snapshots').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM checkpoint_payloads').all()).toEqual([]);
    } finally {
      if (manager.getDatabase().open) manager.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores equal content once and frees it with its last checkpoint', () => {
    const manager = new DatabaseManager({ filename: ':memory:' });
    try {
      const db = manager.getDatabase();
      const values = () =>
        db.prepare('SELECT content FROM checkpoint_payloads ORDER BY id').pluck().all();
      db.exec(`
        INSERT INTO sessions (id, name) VALUES ('s', 'shared');
        INSERT INTO context_items (id, session_id, key, value) VALUES ('i', 's', 'key', 'one');
        INSERT INTO checkpoints (id, session_id, name) VALUES ('c1', 's', '1'), ('c2', 's', '2'), ('c3', 's', '3');
        INSERT INTO checkpoint_items (id, checkpoint_id, context_item_id) VALUES ('l1', 'c1', 'i');
        -- Saving again replaces the row: new id, same value.
        INSERT OR REPLACE INTO context_items (id, session_id, key, value) VALUES ('i-again', 's', 'key', 'one');
        INSERT INTO checkpoint_items (id, checkpoint_id, context_item_id) VALUES ('l2', 'c2', 'i-again');
        UPDATE context_items SET value = 'two' WHERE id = 'i-again';
        INSERT INTO checkpoint_items (id, checkpoint_id, context_item_id) VALUES ('l3', 'c3', 'i-again');
      `);
      expect(values()).toEqual(['one', 'two']);
      db.exec("DELETE FROM checkpoints WHERE id = 'c1'");
      expect(values()).toEqual(['one', 'two']);
      db.exec("DELETE FROM checkpoints WHERE id = 'c2'");
      expect(values()).toEqual(['two']);
      db.exec("DELETE FROM sessions WHERE id = 's'");
      expect(values()).toEqual([]);
    } finally {
      manager.close();
    }
  });
});
