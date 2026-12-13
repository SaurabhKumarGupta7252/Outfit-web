import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { readMigrationFiles } from 'drizzle-orm/migrator';

const folder = new URL('../drizzle/', import.meta.url);
const journal = JSON.parse(readFileSync(new URL('meta/_journal.json', folder), 'utf8'));
const sqlTags = readdirSync(folder).filter((f) => f.endsWith('.sql')).map((f) => f.slice(0, -4)).sort();
const journalTags = journal.entries.map((e) => e.tag);

describe('drizzle migration journal', () => {
  it('lists every .sql file, so db:migrate never skips one', () => {
    const missing = sqlTags.filter((t) => !journalTags.includes(t));
    assert.deepEqual(missing, [], `Add these to drizzle/meta/_journal.json: ${missing.join(', ')}`);
  });

  it('names only files that exist', () => {
    const orphans = journalTags.filter((t) => !sqlTags.includes(t));
    assert.deepEqual(orphans, []);
  });

  it('has strictly increasing timestamps, since drizzle only applies entries newer than the last applied one', () => {
    for (let i = 1; i < journal.entries.length; i += 1) {
      const prev = journal.entries[i - 1];
      const cur = journal.entries[i];
      assert.ok(cur.when > prev.when, `${cur.tag} (when ${cur.when}) must be later than ${prev.tag} (when ${prev.when})`);
    }
  });

  it('numbers entries 0..n in order', () => {
    assert.deepEqual(journal.entries.map((e) => e.idx), journal.entries.map((_, i) => i));
  });

  it('is readable by the drizzle migrator', () => {
    const migrations = readMigrationFiles({ migrationsFolder: new URL(folder).pathname });
    assert.equal(migrations.length, journal.entries.length);
  });
});
