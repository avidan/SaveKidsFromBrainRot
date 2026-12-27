import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setUpFamily, startServer } from './server';

test('an empty database is set up on the first request', async () => {
  const server = startServer(() => undefined);
  const { device } = await setUpFamily(server);
  const { status, body } = await server.call('/policy', { token: device });
  assert.deepEqual([status, body.web.settings.mode], [200, 'off']);
});
