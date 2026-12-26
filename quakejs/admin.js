// The admin page's server: behind nginx at /admin/api/, it shows who plays and
// lets the server's owner kick players, change the map, add bots and switch
// the mod. It talks to the game server the way an admin in the game would, by
// rcon, so it needs nothing from the game server that a player could not ask.
//
// Off unless a password is set: ADMIN_PASSWORD, or the file
// /etc/quakejs/admin-password (first line). Logins are counted and slowed
// down, sessions live in memory and end when the container stops.
'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = 27961;                  // TCP, on loopback; nginx forwards /admin/api/ here
const GAME_PORT = 27960;             // the game server, UDP
const BASE = '/quakejs/base';        // the game directories, as the game server sees them
const STATE = '/tmp/quakejs';        // what the entrypoint and this service tell each other
const SESSION_HOURS = 12;
const BOTS = ['Anarki', 'Angel', 'Biker', 'Bitterman', 'Bones', 'Cadavre', 'Crash', 'Daemia', 'Doom',
	'Gorre', 'Grunt', 'Hossman', 'Hunter', 'Keel', 'Klesk', 'Lucy', 'Major', 'Mynx', 'Orbb', 'Patriot',
	'Phobos', 'Razor', 'Ranger', 'Sarge', 'Slash', 'Sorlag', 'Stripe', 'TankJr', 'Uriel', 'Visor', 'Wrack', 'Xaero'];

function adminPassword() {
	if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
	try {
		return fs.readFileSync('/etc/quakejs/admin-password', 'utf8').split('\n')[0].trim();
	} catch {
		return '';
	}
}

const password = adminPassword();
delete process.env.ADMIN_PASSWORD;
const digest = (s) => crypto.createHash('sha256').update(s).digest();

function readState(name) {
	try { return fs.readFileSync(path.join(STATE, name), 'utf8').trim(); } catch { return ''; }
}

// The game being played, and the rcon password: the one the game's settings
// set, or else the one the entrypoint made up for this service.
function rconPassword() {
	const game = readState('game') || 'baseq3';
	let cfg = '';
	try { cfg = fs.readFileSync(path.join(BASE, game, 'server.cfg'), 'latin1'); } catch { /* none */ }
	let found = '';
	for (const line of cfg.split('\n')) {
		const m = line.replace(/\/\/.*$/, '').match(/^\s*seta?\s+rconpassword\s+(?:"([^"]*)"|(\S+))/i);
		if (m) found = m[1] ?? m[2];
	}
	return found || process.env.RCON_PASSWORD || '';
}

// One rcon command. The game server answers in one or more packets of at most
// about 1 KB; the answer is complete when no more come for a moment.
function rcon(command) {
	return new Promise((resolve, reject) => {
		const pw = rconPassword();
		if (!pw) return reject(new Error('The game server has no rcon password.'));
		// The game server takes the password up to the first space, quotes and all.
		if (/[\s"]/.test(pw)) return reject(new Error('The rcon password must not contain spaces or quotes.'));
		const socket = dgram.createSocket('udp4');
		let text = '';
		let quiet;
		const done = () => { socket.close(); resolve(text); };
		const timeout = setTimeout(() => { socket.close(); text ? resolve(text) : reject(new Error('The game server is not answering.')); }, 2000);
		socket.on('message', (packet) => {
			const s = packet.toString('latin1');
			if (!s.startsWith('\xff\xff\xff\xffprint\n')) return;
			text += s.slice(10);
			clearTimeout(quiet);
			quiet = setTimeout(() => { clearTimeout(timeout); done(); }, 150);
		});
		socket.on('error', (e) => { clearTimeout(timeout); socket.close(); reject(e); });
		socket.send(Buffer.from(`\xff\xff\xff\xffrcon ${pw} ${command}`, 'latin1'), GAME_PORT, '127.0.0.1');
	});
}

const plain = (s) => s.replace(/\^[^^]/g, '');

// "status" lists one client per line: number, score, ping, name, address, rate.
function parseStatus(text) {
	const map = (text.match(/^map: (\S+)/m) || [])[1] || '';
	const players = [];
	for (const line of text.split('\n')) {
		const m = line.match(/^\s*(\d+)\s+(-?\d+)\s+(\d+|CON|ZMB)\s(.*)\^7(\S+)\s+(\d+)\s*$/);
		if (!m) continue;
		players.push({ num: +m[1], score: +m[2], ping: m[3], name: plain(m[4]).trim(), bot: m[5] === 'bot' });
	}
	return { map, players };
}

// The maps in a game's paks, read from each zip file's central directory.
const mapCache = new Map();
function mapsIn(pak) {
	let stat;
	try { stat = fs.statSync(pak); } catch { return []; }
	const cached = mapCache.get(pak);
	if (cached && cached.mtime === stat.mtimeMs) return cached.maps;
	const maps = [];
	let fd;
	try {
		fd = fs.openSync(pak, 'r');
		const tail = Buffer.alloc(Math.min(stat.size, 65557));
		fs.readSync(fd, tail, 0, tail.length, stat.size - tail.length);
		const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
		if (end >= 0) {
			const size = tail.readUInt32LE(end + 12);
			const offset = tail.readUInt32LE(end + 16);
			const dir = Buffer.alloc(size);
			fs.readSync(fd, dir, 0, size, offset);
			for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === 0x02014b50;) {
				const n = dir.readUInt16LE(p + 28), x = dir.readUInt16LE(p + 30), c = dir.readUInt16LE(p + 32);
				const name = dir.toString('latin1', p + 46, p + 46 + n);
				const m = name.match(/^maps\/([\w-]+)\.bsp$/i);
				if (m) maps.push(m[1].toLowerCase());
				p += 46 + n + x + c;
			}
		}
	} catch { /* not a zip file: no maps */ } finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	mapCache.set(pak, { mtime: stat.mtimeMs, maps });
	return maps;
}

function paks(dir) {
	try {
		return fs.readdirSync(path.join(BASE, dir)).filter((f) => /\.pk3$/i.test(f)).map((f) => path.join(BASE, dir, f));
	} catch {
		return [];
	}
}

function maps(game) {
	const dirs = ['demoq3', 'baseq3', ...(game && game !== 'baseq3' ? [game] : [])];
	return [...new Set(dirs.flatMap(paks).flatMap(mapsIn))].sort();
}

const games = () => readState('games').split(/\s+/).filter(Boolean);

// Sessions: a random token in an HttpOnly cookie.
const sessions = new Map();
function session(req) {
	const token = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('admin='))?.slice(6);
	const until = token && sessions.get(token);
	if (!until) return false;
	if (until < Date.now()) { sessions.delete(token); return false; }
	return true;
}

// Wrong passwords: after five, each address waits longer, up to a minute.
const failures = new Map();
function wait(addr) {
	const f = failures.get(addr);
	return f && f.count >= 5 ? Math.max(0, f.until - Date.now()) : 0;
}
function failed(addr) {
	const f = failures.get(addr) || { count: 0, until: 0 };
	f.count++;
	f.until = Date.now() + Math.min(60000, 1000 * 2 ** Math.max(0, f.count - 5));
	failures.set(addr, f);
}

function send(res, code, body, headers = {}) {
	res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
	res.end(JSON.stringify(body));
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let data = '';
		req.setEncoding('utf8');
		req.on('data', (chunk) => { data += chunk; if (data.length > 4096) { reject(new Error('too large')); req.destroy(); } });
		req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('not JSON')); } });
		req.on('error', reject);
	});
}

const name = /^[\w-]{1,32}$/;

async function state() {
	const game = readState('game') || 'baseq3';
	const status = parseStatus(await rcon('status'));
	return { game, games: games(), map: status.map, maps: maps(game), players: status.players, bots: BOTS };
}

const actions = {
	async kick({ num }) {
		if (!Number.isInteger(num) || num < 0 || num > 63) throw new Error('No such player.');
		await rcon(`clientkick ${num}`);
	},
	async map({ map }) {
		const game = readState('game') || 'baseq3';
		if (!name.test(map || '') || !maps(game).includes(map)) throw new Error('No such map.');
		await rcon(`map ${map}`);
	},
	async addbot({ bot, skill }) {
		if (!name.test(bot || '')) throw new Error('A bot name has letters and digits only.');
		if (![1, 2, 3, 4, 5].includes(skill)) throw new Error('Skill is 1 to 5.');
		await rcon(`addbot ${bot} ${skill}`);
	},
	async game({ game }) {
		if (!games().includes(game)) throw new Error('No such game.');
		// The entrypoint starts the game server again, with this game.
		fs.writeFileSync(path.join(STATE, 'next-game'), game + '\n');
		await rcon('quit').catch(() => {});
	},
};

const server = http.createServer(async (req, res) => {
	const url = req.url.split('?')[0];
	const addr = req.headers['x-real-ip'] || req.socket.remoteAddress;
	try {
		if (!password) return send(res, 503, { error: 'The admin page is off: no admin password is set.' });
		if (req.method === 'POST') {
			// Only this page may send commands: browsers send Origin with every POST from a script.
			const origin = req.headers.origin;
			if (!origin || new URL(origin).host !== req.headers.host) return send(res, 403, { error: 'Wrong origin.' });
		}
		if (url === '/admin/api/login' && req.method === 'POST') {
			const left = wait(addr);
			if (left) return send(res, 429, { error: `Too many wrong passwords. Try again in ${Math.ceil(left / 1000)} s.` });
			const body = await readBody(req);
			if (typeof body.password !== 'string' || !crypto.timingSafeEqual(digest(body.password), digest(password))) {
				failed(addr);
				console.log(`admin: wrong password from ${addr}`);
				return send(res, 401, { error: 'Wrong password.' });
			}
			failures.delete(addr);
			const token = crypto.randomBytes(32).toString('base64url');
			sessions.set(token, Date.now() + SESSION_HOURS * 3600000);
			console.log(`admin: login from ${addr}`);
			return send(res, 200, {}, { 'Set-Cookie': `admin=${token}; Path=/admin/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}` });
		}
		if (!session(req)) return send(res, 401, { error: 'Not logged in.' });
		if (url === '/admin/api/logout' && req.method === 'POST') {
			const token = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('admin='))?.slice(6);
			sessions.delete(token);
			return send(res, 200, {}, { 'Set-Cookie': 'admin=; Path=/admin/; HttpOnly; SameSite=Strict; Max-Age=0' });
		}
		if (url === '/admin/api/state' && req.method === 'GET') return send(res, 200, await state());
		const action = url.startsWith('/admin/api/') && actions[url.slice(11)];
		if (action && req.method === 'POST' && Object.hasOwn(actions, url.slice(11))) {
			const body = await readBody(req);
			await action(body);
			console.log(`admin: ${url.slice(11)} ${JSON.stringify(body)} from ${addr}`);
			return send(res, 200, {});
		}
		send(res, 404, { error: 'Not found.' });
	} catch (e) {
		send(res, 400, { error: e.message });
	}
});

server.headersTimeout = 10000;
server.requestTimeout = 10000;
server.listen(PORT, '127.0.0.1');
