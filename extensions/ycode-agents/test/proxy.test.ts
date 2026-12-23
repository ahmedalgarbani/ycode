import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import { after, before, describe, test } from 'node:test';
import { AgentProxy, frameCookies, injectBridge, localPath } from '../src/proxy';

const SECRET = 'test-secret';
const COOKIE = 'session=good';

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

describe('AgentProxy', () => {
	const seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders }[] = [];
	const leases: [number, boolean][] = [];
	let credentials = 0;
	let engine: http.Server;
	let proxy: AgentProxy;
	let port: number;

	const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));

	function request(path: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET'): Promise<Reply> {
		return new Promise((resolve, reject) => {
			const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
				let body = '';
				res.on('data', chunk => body += chunk).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
			});
			req.on('error', reject).end();
		});
	}

	function upgrade(headers: Record<string, string>): Promise<string> {
		return new Promise((resolve, reject) => {
			const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET /ws HTTP/1.1\r\n${Object.entries({ Host: `127.0.0.1:${port}`, Connection: 'Upgrade', Upgrade: 'websocket', ...headers }).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`));
			socket.once('data', data => { resolve(String(data).split('\r\n')[0]); socket.destroy(); }).once('error', reject);
		});
	}

	before(async () => {
		engine = http.createServer((req, res) => {
			seen.push({ method: req.method, url: req.url, headers: req.headers });
			if (req.url === '/api/auth/session') {
				res.end(JSON.stringify({ authenticated: req.headers.cookie === COOKIE }));
			} else if (req.url === '/api/auth/browser-session') {
				res.setHeader('set-cookie', `${COOKIE}; Path=/; HttpOnly; SameSite=Lax`);
				res.end('{}');
			} else if (req.url === '/api/auth/websocket-ticket') {
				res.writeHead(req.headers.cookie === COOKIE ? 200 : 401).end(JSON.stringify({ ticket: 'socket-ticket' }));
			} else if (req.url === '/other') {
				res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': `default-src 'none'; frame-ancestors 'none'`, 'x-frame-options': 'DENY' }).end('<head></head>');
			} else {
				res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': `frame-ancestors 'none'`, 'x-frame-options': 'DENY', etag: 'x' }).end('<html><head lang="en"></head></html>');
			}
		});
		engine.on('upgrade', (_, socket) => socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
		proxy = new AgentProxy({
			enginePort: await listen(engine),
			secret: SECRET,
			issueCredential: async () => { credentials++; return 'one-time'; },
			onLeasesChanged: (count, keep) => leases.push([count, keep]),
			onStopRequested: () => { },
		});
		port = await listen(proxy.server);
	});
	after(() => { proxy.server.close(); proxy.server.closeAllConnections(); engine.close(); engine.closeAllConnections(); });

	const ticket = async (to: string) => (await request(`/__ycode/ticket?to=${encodeURIComponent(to)}`, { 'x-ycode-secret': SECRET })).body;

	test('lets only the application frame the page, and adds the bridge', async () => {
		const reply = await request('/', { accept: 'text/html' });
		assert.equal(reply.headers['content-security-policy'], 'frame-ancestors vscode-webview: vscode-file:');
		assert.equal(reply.headers['x-frame-options'], undefined);
		assert.match(reply.body, /<head lang="en"><script src="\/__ycode\/bridge\.js">/);
		assert.equal(Number(reply.headers['content-length']), reply.body.length);
	});

	test('leaves pages with a different policy unframeable', async () => {
		const reply = await request('/other', { accept: 'text/html' });
		assert.equal(reply.headers['x-frame-options'], 'DENY');
		assert.doesNotMatch(reply.body, /bridge/);
	});

	test('refuses rebound hosts and foreign origins', async () => {
		assert.equal((await request('/', { host: `evil.example:${port}` })).status, 403);
		assert.equal((await request('/', { origin: 'https://evil.example' })).status, 403);
		assert.equal((await request('/api/x', {}, 'POST')).status, 403);
		assert.equal((await request('/api/x', { origin: `http://127.0.0.1:${port}` }, 'POST')).status, 200);
	});

	test('gives socket tickets to the application only, and signs in once', async () => {
		assert.notEqual((await request('/__ycode/socket')).status, 200);
		const before = credentials;
		for (let i = 0; i < 2; i++) {
			assert.deepEqual(await request('/__ycode/socket', { 'x-ycode-secret': SECRET }).then(({ status, body }) => [status, body]), [200, 'socket-ticket']);
		}
		assert.equal(credentials, before + 1);
		assert.match(await upgrade({ 'x-ycode-secret': SECRET }), /101/);
	});

	test('checks the origin of WebSockets', async () => {
		assert.match(await upgrade({ Origin: `http://127.0.0.1:${port}` }), /101/);
		assert.match(await upgrade({ Origin: 'https://evil.example' }), /403/);
		assert.match(await upgrade({}), /403/);
	});

	test('keeps control actions behind the secret', async () => {
		for (const action of ['ping', 'ticket?to=/', 'lease', 'stop']) {
			assert.equal((await request(`/__ycode/${action}`)).status, 403, action);
			assert.equal((await request(`/__ycode/${action}`, { 'x-ycode-secret': 'wrong' })).status, 403, action);
		}
		assert.equal((await request('/__ycode/ping', { 'x-ycode-secret': SECRET })).body, 'ok');
	});

	test('a ticket signs in once and cannot be reused', async () => {
		const nonce = await ticket('/env/thread');
		const reply = await request(`/__ycode/open?ticket=${nonce}`);
		assert.equal(reply.status, 302);
		assert.equal(reply.headers.location, '/env/thread');
		assert.deepEqual(reply.headers['set-cookie'], [`${COOKIE}; Path=/; HttpOnly; SameSite=None; Secure`]);
		assert.equal((await request(`/__ycode/open?ticket=${nonce}`)).status, 403);
		assert.equal((await request('/__ycode/open')).status, 403);
	});

	test('an existing session is kept', async () => {
		const before = credentials;
		const reply = await request(`/__ycode/open?ticket=${await ticket('/')}`, { cookie: COOKIE });
		assert.equal(reply.status, 302);
		assert.equal(reply.headers['set-cookie'], undefined);
		assert.equal(credentials, before);
	});

	test('counts windows', async () => {
		const req = http.get({ host: '127.0.0.1', port, path: '/__ycode/lease?keep=1', headers: { 'x-ycode-secret': SECRET } });
		req.on('error', () => { });
		await new Promise(resolve => req.once('response', resolve));
		assert.deepEqual(leases.at(-1), [1, true]);
		req.destroy();
		while (leases.at(-1)![0] !== 0) {
			await new Promise(resolve => setTimeout(resolve, 5));
		}
	});

	test('never passes the secret to the engine', async () => {
		await request('/leak', { 'x-ycode-secret': SECRET });
		assert.equal(seen.find(entry => entry.url === '/leak')!.headers['x-ycode-secret'], undefined);
	});
});

test('localPath only accepts paths on this server', () => {
	assert.equal(localPath('/new?prompt=a%20b'), '/new?prompt=a%20b');
	for (const bad of [null, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/a\r\nx: y']) {
		assert.equal(localPath(bad), '/', String(bad));
	}
});

test('cookies and pages without anything to change stay valid', () => {
	assert.deepEqual(frameCookies(undefined), []);
	assert.deepEqual(frameCookies(['a=b; Secure; samesite=strict']), ['a=b; SameSite=None; Secure']);
	assert.equal(injectBridge('<p>'), '<p>');
});
