/**
 * Powch renders brand.logo on its own origin, so PowchBridgeClient sends it absolute on the host's
 * origin, and refuses a value it cannot parse.
 *
 * Run: `node --test tests/powch-brand-logo.test.js` from descix-app-sdk/.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PowchBridgeClient } from '../src/util/PowchBridgeClient.js';

const BRIDGE = 'https://powch.example.test/';

function withLocation(origin, fn) {
  const prev = globalThis.location;
  globalThis.location = { origin };
  try { return fn(); } finally { globalThis.location = prev; }
}

test('a host-relative logo is sent absolute on the host origin', () => {
  withLocation('https://host.example.test', () => {
    const c = new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { name: 'X', logo: '/logo192.png' } });
    assert.equal(c.brand.logo, 'https://host.example.test/logo192.png');
  });
});

test('an absolute logo is kept as is', () => {
  withLocation('https://host.example.test', () => {
    const c = new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { name: 'X', logo: 'https://cdn.example.test/a.png' } });
    assert.equal(c.brand.logo, 'https://cdn.example.test/a.png');
  });
});

test('no logo stays null', () => {
  const c = new PowchBridgeClient({ bridgeUrl: BRIDGE });
  assert.equal(c.brand.logo, null);
});

test('an unparseable logo is refused, naming the value', () => {
  withLocation('https://host.example.test', () => {
    assert.throws(
      () => new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { logo: 'http://' } }),
      /brand\.logo "http:\/\/" is not a URL/,
    );
  });
});

test('an empty-string logo means no logo', () => {
  withLocation('https://host.example.test', () => {
    assert.equal(new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { logo: '' } }).brand.logo, null);
  });
});

test('a non-string logo is refused loudly', () => {
  withLocation('https://host.example.test', () => {
    for (const bad of [false, 0, 42, {}, ['/a.png']]) {
      assert.throws(
        () => new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { logo: bad } }),
        /brand\.logo must be a string/,
      );
    }
  });
});

test('a relative logo with no host origin names that cause, not "not a URL"', () => {
  const noLocation = () => { const p = globalThis.location; delete globalThis.location; try { return new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { logo: '/a.png' } }); } finally { if (p !== undefined) globalThis.location = p; } };
  assert.throws(noLocation, (e) => /no host origin to resolve it against/.test(e.message) && !/is not a URL/.test(e.message));
  withLocation('null', () => {
    assert.throws(
      () => new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { logo: '/a.png' } }),
      (e) => /no host origin to resolve it against/.test(e.message) && !/is not a URL/.test(e.message),
    );
  });
});

test('an absolute logo needs no host origin', () => {
  withLocation('null', () => {
    assert.equal(new PowchBridgeClient({ bridgeUrl: BRIDGE, brand: { logo: 'https://cdn.example.test/a.png' } }).brand.logo, 'https://cdn.example.test/a.png');
  });
});
