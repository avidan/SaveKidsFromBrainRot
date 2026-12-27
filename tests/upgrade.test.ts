import assert from 'node:assert/strict';
import { test } from 'node:test';
import schemaSql from '../backend/schema.sql';
import { startServer } from './server';

test('a database from before website controls upgrades itself and keeps its data', async () => {
  const server = startServer((db) => {
    db.exec(schemaSql);
    db.exec(`DROP TABLE web_policies; DROP TABLE site_verdicts;
      INSERT INTO families VALUES ('fam_old', 'old@example.com', 'x', 'x', 1);
      INSERT INTO devices (id, family_id, name, token) VALUES ('dev_old', 'fam_old', 'Laptop', 'tok');
      INSERT INTO policies VALUES ('fam_old', 'week rules', 'weekend rules', '{"dailyLimitMinutes":30}', NULL, 77);
      INSERT INTO overrides VALUES ('fam_old', 'channel', '@x', 'block', NULL, 1);`);
  });
  const { status, body } = await server.call('/policy', { token: 'tok' });
  assert.equal(status, 200);
  assert.deepEqual(
    [body.criteria, body.weekendCriteria, body.settings.dailyLimitMinutes, body.updatedAt, body.overrides.length],
    ['week rules', 'weekend rules', 30, 77, 1],
  );
  assert.equal(body.web.settings.mode, 'off');
});
