/** Reads WireGuard configuration files, as far as is needed to show them and to refuse bad ones early. */

export interface Server {
	readonly file: string;
	readonly name: string;
	readonly endpoint: string;
	/** Two letters, if the name tells. */
	readonly country?: string;
	/** Only these addresses can be reached, instead of the whole internet. */
	readonly only?: string;
}

const KEY = /^[A-Za-z0-9+/]{43}=$/;
/** "NL-FREE#1" in a comment, or a file called "wg-US-NY-123.conf". */
const PROTON = /(?:^|[-_ ])([A-Z]{2})(?:-[A-Z]{2,3})?(?:-FREE)?[#-]\d+(?:-TOR)?$/i;

export function parseConfig(text: string, file: string): Server {
	if (/^\s*(client|remote\s|<ca>)/m.test(text)) {
		throw new Error('This is an OpenVPN file. YCode needs a WireGuard configuration (.conf); most VPN services offer both.');
	}
	const values = new Map<string, string>();
	let section = '';
	let comment: string | undefined;
	for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim())) {
		const header = /^\[(\w+)\]$/.exec(line);
		const pair = /^(\w+)\s*=\s*(.*?)\s*(?:#.*)?$/.exec(line);
		if (header) {
			section = header[1].toLowerCase();
		} else if (line.startsWith('#') && section === 'peer') {
			comment ??= line.slice(1).trim();
		} else if (pair) {
			const key = `${section}.${pair[1].toLowerCase()}`;
			values.set(key, values.has(key) ? `${values.get(key)}, ${pair[2]}` : pair[2]);
		}
	}
	const need = (key: string, label: string, valid = (value: string) => value !== '') => {
		const value = values.get(key);
		if (value === undefined || !valid(value.split(', ')[0])) {
			throw new Error(`This is not a complete WireGuard configuration: ${label} is missing or wrong.`);
		}
		return value;
	};
	need('interface.privatekey', 'PrivateKey', value => KEY.test(value));
	need('interface.address', 'Address');
	need('peer.publickey', 'PublicKey', value => KEY.test(value));
	const endpoint = need('peer.endpoint', 'Endpoint', value => /:\d{1,5}$/.test(value)).split(', ')[0];
	const allowed = (values.get('peer.allowedips') ?? '').split(',').map(range => range.trim());
	const base = file.replace(/\.conf$/i, '');
	const name = comment && comment.length <= 60 ? comment : base;
	return {
		file, name, endpoint,
		country: (PROTON.exec(name) ?? PROTON.exec(base))?.[1].toUpperCase(),
		only: allowed.some(range => range.endsWith('/0')) || (allowed.includes('0.0.0.0/1') && allowed.includes('128.0.0.0/1')) ? undefined : allowed.join(', '),
	};
}

/** A name that every system can store, and that no other file has. */
export function fileName(wanted: string, taken: readonly string[]): string {
	const base = wanted.replace(/\.(conf|txt)$/i, '').replace(/[^\p{L}\p{N} ._#-]+/gu, '-').replace(/^[. ]+|[. ]+$/g, '').slice(0, 80) || 'server';
	const used = new Set(taken.map(name => name.toLowerCase()));
	for (let i = 1; ; i++) {
		const name = `${base}${i > 1 ? ` (${i})` : ''}.conf`;
		if (!used.has(name.toLowerCase())) {
			return name;
		}
	}
}

export function countryName(code: string | undefined): string | undefined {
	try {
		return code && new Intl.DisplayNames(['en'], { type: 'region' }).of(code);
	} catch {
		return code;
	}
}
