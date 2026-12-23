import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as net from 'node:net';
import { BRIDGE_SCRIPT } from './bridge';
import { CONTROL_PREFIX, SECRET_HEADER } from './protocol';

/**
 * The engine refuses to be framed (`frame-ancestors 'none'`) because its page can approve agent
 * actions in one click. The IDE has to frame it, so the proxy narrows that rule instead of dropping
 * it: only this application's own schemes may be ancestors. A web page cannot be one of those.
 */
const FRAME_POLICY = 'frame-ancestors vscode-webview: vscode-file:';
const NONCE_TTL_MS = 60_000;

export interface ProxyOptions {
	readonly enginePort: number;
	readonly secret: string;
	/** Issues a one-time pairing credential for the engine. */
	issueCredential(): Promise<string>;
	/** Called with the number of connected windows and what the last one asked for. */
	onLeasesChanged(count: number, keepRunning: boolean): void;
	onStopRequested(): void;
}

export class AgentProxy {
	readonly server: http.Server;
	private readonly nonces = new Map<string, { to: string; expires: number }>();
	private leases = 0;
	/** The extension's own session with the engine. */
	private cookie: string | undefined;

	constructor(private readonly options: ProxyOptions) {
		this.server = http.createServer((req, res) => {
			this.handle(req, res).catch(error => {
				if (!res.headersSent) {
					res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
				}
				res.end(error instanceof Error ? error.message : String(error));
			});
		});
		this.server.on('upgrade', (req, socket, head) => this.upgrade(req, socket as net.Socket, head));
	}

	private get port(): number {
		return (this.server.address() as net.AddressInfo).port;
	}

	/** A DNS name rebound to loopback has the wrong Host; another site has the wrong Origin. */
	private isTrusted(req: http.IncomingMessage): boolean {
		const hosts = [`127.0.0.1:${this.port}`, `localhost:${this.port}`];
		if (!req.headers.host || !hosts.includes(req.headers.host)) {
			return false;
		}
		const origin = req.headers.origin;
		if (origin !== undefined) {
			return origin === `http://${req.headers.host}`;
		}
		// Browsers omit Origin on plain GETs, which must not have side effects; anything else needs it.
		return req.method === 'GET' || req.method === 'HEAD' || this.hasSecret(req);
	}

	private hasSecret(req: http.IncomingMessage): boolean {
		const given = Buffer.from(String(req.headers[SECRET_HEADER] ?? ''));
		const expected = Buffer.from(this.options.secret);
		return given.length === expected.length && crypto.timingSafeEqual(given, expected);
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		if (!this.isTrusted(req)) {
			res.writeHead(403).end('Forbidden');
			return;
		}
		const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
		if (url.pathname.startsWith(`${CONTROL_PREFIX}/`)) {
			return this.control(url, req, res);
		}
		this.forward(req, res);
	}

	private async control(url: URL, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const action = url.pathname.slice(CONTROL_PREFIX.length + 1);
		if (action === 'bridge.js') {
			res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' }).end(BRIDGE_SCRIPT);
			return;
		}
		if (action === 'open') {
			return this.open(url, req, res);
		}
		if (!this.hasSecret(req)) {
			res.writeHead(403).end('Forbidden');
			return;
		}
		switch (action) {
			case 'ping':
				res.writeHead(200).end('ok');
				return;
			case 'ticket': {
				const nonce = crypto.randomBytes(24).toString('base64url');
				const now = Date.now();
				for (const [key, value] of this.nonces) {
					if (value.expires < now) {
						this.nonces.delete(key);
					}
				}
				this.nonces.set(nonce, { to: localPath(url.searchParams.get('to')), expires: now + NONCE_TTL_MS });
				res.writeHead(200).end(nonce);
				return;
			}
			case 'socket':
				res.writeHead(200).end(await this.socketTicket());
				return;
			case 'lease': {
				const keepRunning = url.searchParams.get('keep') === '1';
				res.writeHead(200, { 'content-type': 'text/plain' });
				res.flushHeaders();
				this.options.onLeasesChanged(++this.leases, keepRunning);
				res.on('close', () => this.options.onLeasesChanged(--this.leases, keepRunning));
				return;
			}
			case 'stop':
				res.writeHead(200).end('ok');
				this.options.onStopRequested();
				return;
			default:
				res.writeHead(404).end();
		}
	}

	/** The engine's sockets take a short-lived ticket, which a signed-in session can ask for. */
	private async socketTicket(): Promise<string> {
		const origin = { origin: `http://127.0.0.1:${this.port}`, host: `127.0.0.1:${this.port}` };
		const request = () => this.engineRequest('POST', '/api/auth/websocket-ticket', { ...origin, cookie: this.cookie ?? '' });
		let reply = this.cookie ? await request() : undefined;
		if (reply?.status !== 200) {
			const cookies = await this.signIn(origin);
			this.cookie = cookies.map(cookie => cookie.split(';')[0]).join('; ');
			reply = await request();
		}
		if (reply.status !== 200) {
			throw new Error(`The agent engine refused a connection (HTTP ${reply.status}).`);
		}
		return JSON.parse(reply.body).ticket;
	}

	private async signIn(origin: http.OutgoingHttpHeaders): Promise<string[]> {
		const credential = await this.options.issueCredential();
		const reply = await this.engineRequest('POST', '/api/auth/browser-session', { ...origin, 'content-type': 'application/json' }, JSON.stringify({ credential }));
		if (reply.status !== 200) {
			throw new Error(`The agent engine refused to sign in (HTTP ${reply.status}).`);
		}
		return reply.headers['set-cookie'] ?? [];
	}

	/** Signs the frame in, then sends it to the page it was opened for. */
	private async open(url: URL, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const nonce = url.searchParams.get('ticket') ?? '';
		const ticket = this.nonces.get(nonce);
		this.nonces.delete(nonce);
		if (!ticket || ticket.expires < Date.now()) {
			res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('This link has expired. Reload the agent view.');
			return;
		}
		const headers: http.OutgoingHttpHeaders = { location: ticket.to, 'cache-control': 'no-store' };
		if (!await this.hasSession(req)) {
			headers['set-cookie'] = frameCookies(await this.signIn({ origin: `http://${req.headers.host}`, host: req.headers.host }));
		}
		res.writeHead(302, headers).end();
	}

	private async hasSession(req: http.IncomingMessage): Promise<boolean> {
		if (!req.headers.cookie) {
			return false;
		}
		const reply = await this.engineRequest('GET', '/api/auth/session', { host: req.headers.host, cookie: req.headers.cookie });
		try {
			return JSON.parse(reply.body).authenticated === true;
		} catch {
			return false;
		}
	}

	private engineRequest(method: string, path: string, headers: http.OutgoingHttpHeaders, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
		return new Promise((resolve, reject) => {
			const req = http.request({ host: '127.0.0.1', port: this.options.enginePort, method, path, headers }, async res => {
				try {
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body: (await readAll(res)).toString('utf8') });
				} catch (error) {
					reject(error);
				}
			});
			req.on('error', reject);
			req.end(body);
		});
	}

	private forward(req: http.IncomingMessage, res: http.ServerResponse): void {
		const headers = { ...req.headers };
		delete headers[SECRET_HEADER];
		const wantsPage = req.method === 'GET' && (req.headers.accept ?? '').includes('text/html');
		if (wantsPage) {
			// The page is edited below, so it must arrive whole and uncompressed.
			delete headers['accept-encoding'];
			delete headers['if-none-match'];
			delete headers['if-modified-since'];
		}
		const upstream = http.request({ host: '127.0.0.1', port: this.options.enginePort, method: req.method, path: req.url, headers }, reply => {
			const out = { ...reply.headers };
			if (out['set-cookie']) {
				out['set-cookie'] = frameCookies(out['set-cookie']);
			}
			const isAppPage = wantsPage && reply.statusCode === 200
				&& (out['content-type'] ?? '').startsWith('text/html')
				&& out['content-security-policy'] === `frame-ancestors 'none'`;
			if (!isAppPage) {
				res.writeHead(reply.statusCode ?? 502, out);
				reply.pipe(res);
				return;
			}
			readAll(reply).then(body => {
				const page = Buffer.from(injectBridge(body.toString('utf8')));
				delete out['x-frame-options'];
				delete out['transfer-encoding'];
				delete out['etag'];
				out['content-security-policy'] = FRAME_POLICY;
				out['content-length'] = String(page.length);
				res.writeHead(200, out).end(page);
			}, () => res.destroy());
		});
		upstream.on('error', error => {
			if (res.headersSent) {
				res.destroy();
			} else {
				res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }).end(`The agent engine is not responding: ${error.message}`);
			}
		});
		res.on('close', () => upstream.destroy());
		req.pipe(upstream);
	}

	private upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
		// Unlike fetch, a browser always sends Origin here, so a missing one is not a page of ours.
		if (!this.isTrusted(req) || (req.headers.origin === undefined && !this.hasSecret(req))) {
			socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
			return;
		}
		const upstream = net.connect(this.options.enginePort, '127.0.0.1', () => {
			const lines = [`${req.method} ${req.url} HTTP/1.1`];
			for (let i = 0; i < req.rawHeaders.length; i += 2) {
				if (req.rawHeaders[i].toLowerCase() !== SECRET_HEADER) {
					lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
				}
			}
			upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
			upstream.write(head);
			upstream.pipe(socket).pipe(upstream);
		});
		upstream.setNoDelay(true);
		socket.setNoDelay(true);
		const close = () => { upstream.destroy(); socket.destroy(); };
		upstream.on('error', close).on('close', close);
		socket.on('error', close).on('close', close);
	}
}

/** Only a path on this server: `//host` and `https://host` would leave it. */
export function localPath(value: string | null): string {
	if (!value || !value.startsWith('/') || /^\/[/\\]/.test(value) || /[\r\n]/.test(value)) {
		return '/';
	}
	return value;
}

export function injectBridge(page: string): string {
	return page.replace(/<head[^>]*>/i, match => `${match}<script src="${CONTROL_PREFIX}/bridge.js"></script>`);
}

/** The page is a cross-site frame inside the workbench, where a `SameSite=Lax` cookie is never sent. */
export function frameCookies(cookies: string[] | undefined): string[] {
	return (cookies ?? []).map(cookie => {
		const kept = cookie.split(';').map(part => part.trim()).filter(part => !/^(samesite=.*|secure)$/i.test(part));
		return [...kept, 'SameSite=None', 'Secure'].join('; ');
	});
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.from(chunk as Buffer));
	}
	return Buffer.concat(chunks);
}
