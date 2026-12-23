import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { countryName, fileName, parseConfig } from '../src/config';

const KEY = `${'A'.repeat(43)}=`;
const config = (peer = '', allowed = '0.0.0.0/0, ::/0') => `[Interface]\r\n# Key for laptop\r\nPrivateKey = ${KEY}\r\nAddress = 10.2.0.2/32\r\nDNS = 10.2.0.1\r\n\r\n[Peer]\r\n${peer}PublicKey = ${KEY}\r\nAllowedIPs = ${allowed}\r\nEndpoint = 185.1.2.3:51820\r\n`;

test('reads the name and country of a server', () => {
	assert.deepEqual(parseConfig(config('# NL-FREE#12\r\n'), 'x.conf'), { file: 'x.conf', name: 'NL-FREE#12', endpoint: '185.1.2.3:51820', country: 'NL', only: undefined });
	assert.equal(parseConfig(config(), 'wg-US-NY-123.conf').country, 'US');
	assert.equal(parseConfig(config(), 'office.conf').name, 'office');
	assert.equal(parseConfig(config(), 'office.conf').country, undefined);
	assert.equal(countryName('NL'), 'Netherlands');
});

test('says when a configuration does not carry all traffic', () => {
	assert.equal(parseConfig(config('', '10.0.0.0/8'), 'x.conf').only, '10.0.0.0/8');
	assert.equal(parseConfig(config('', '0.0.0.0/1, 128.0.0.0/1'), 'x.conf').only, undefined);
});

test('refuses files that cannot work, without repeating keys', () => {
	assert.throws(() => parseConfig('client\nremote vpn.example 1194\n', 'x.ovpn'), /OpenVPN/);
	assert.throws(() => parseConfig('hello', 'x.conf'), /PrivateKey/);
	assert.throws(() => parseConfig(config().replace(/Endpoint.*/, ''), 'x.conf'), /Endpoint/);
	assert.throws(() => parseConfig(config().replace(KEY, 'secret'), 'x.conf'), error => !String(error).includes('secret'));
});

test('stores files under safe names that are not taken', () => {
	assert.equal(fileName('../../etc/a:b.conf', []), '-..-etc-a-b.conf');
	assert.equal(fileName('home.CONF', ['Home.conf', 'home (2).conf']), 'home (3).conf');
	assert.equal(fileName('…', []), '-.conf');
});
