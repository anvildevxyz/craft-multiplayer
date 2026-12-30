// Unit test of actionUrl(): the path goes before Craft's query string (multi-site: `?site=de`).
import assert from 'node:assert/strict';

globalThis.location = { href: 'https://example.test/admin/content' };
const { actionUrl } = await import('../../resources/js/channels.js');

assert.equal(actionUrl({ actionUrl: 'https://example.test/admin/actions' }, 'multiplayer/config'), 'https://example.test/admin/actions/multiplayer/config');
assert.equal(actionUrl({ actionUrl: 'https://example.test/admin/actions/' }, '/multiplayer/config'), 'https://example.test/admin/actions/multiplayer/config');
assert.equal(actionUrl({ actionUrl: 'https://example.test/admin/actions?site=de' }, 'multiplayer/relay/sync'), 'https://example.test/admin/actions/multiplayer/relay/sync?site=de');
assert.equal(actionUrl({ actionUrl: '/index.php/admin/actions?site=de' }, 'multiplayer/auth'), 'https://example.test/index.php/admin/actions/multiplayer/auth?site=de');
console.log('urls: all checks passed');
