// The admin page's server: behind nginx at /admin/api/, it shows who plays and
// lets the server's owner kick players, change the map, add bots and switch
// the mod. It talks to the game server the way an admin in the game would, by
// rcon, so it needs nothing from the game server that a player could not ask.
//
// Rules set on the page (game type, limits, bots, the map rotation) are kept
// for each game in /var/lib/quakejs/<game>.cfg, which the entrypoint runs
// after server.cfg whenever the game server starts.
//
// Off unless a password is set: ADMIN_PASSWORD, or the file
// /etc/quakejs/admin-password (first line). That is the first password; once
// logged in, the owner can change it on the page. The new one is kept as a
// salted scrypt hash in /var/lib/quakejs/admin-password, and deleting that file
// brings the first password back. Logins are counted and slowed down,
// sessions live in memory and end when the container stops.
'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');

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

// A changed password: scrypt$<salt>$<hash>, both base64.
const CHANGED = '/var/lib/quakejs/admin-password';
const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 32);
function readChanged() {
	try {
		const [kind, salt, hash] = fs.readFileSync(CHANGED, 'utf8').trim().split('$');
		if (kind === 'scrypt' && salt && hash) return { salt: Buffer.from(salt, 'base64'), hash: Buffer.from(hash, 'base64') };
	} catch { /* none */ }
	return null;
}
let changed = readChanged();
let changedKept = true;          // false: the change could not be written, so it ends with the container

function rightPassword(pw) {
	if (typeof pw !== 'string' || pw.length > 128) return false;
	if (changed) return crypto.timingSafeEqual(scrypt(pw, changed.salt), changed.hash);
	return crypto.timingSafeEqual(digest(pw), digest(password));
}

// A password that anyone would try first.
const weak = (pw) => pw.length < 10 || /^(admin\d*|administrator|password\d*|passwort\d*|quake\d*|root|changeme|letmein|12345\d*)$/i.test(pw);

function security() {
	return { firstPassword: !changed, weakPassword: !changed && weak(password), passwordKept: changedKept };
}

function changePassword(pw) {
	const salt = crypto.randomBytes(16);
	changed = { salt, hash: scrypt(pw, salt) };
	try {
		fs.mkdirSync(path.dirname(CHANGED), { recursive: true });
		const tmp = CHANGED + '.new';
		fs.writeFileSync(tmp, `scrypt$${salt.toString('base64')}$${changed.hash.toString('base64')}\n`, { mode: 0o600 });
		fs.renameSync(tmp, CHANGED);
		changedKept = true;
	} catch (e) {
		changedKept = false;
		console.log(`admin: the new password is kept only until the container stops (${e.code || e.message})`);
	}
}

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

// Sends one connectionless packet to the game server and gathers the answer,
// which may come in several packets (rcon sends at most about 1 KB in each);
// it is complete when no more come for a moment. The game server allows each
// address about one request a second, so this service asks from addresses of
// its own, which no player is given (the bridge counts up from 127.0.0.1).
function ask(request, answer, from) {
	return new Promise((resolve, reject) => {
		const socket = dgram.createSocket('udp4');
		let text = '';
		let quiet;
		const finish = (error) => {
			clearTimeout(timeout);
			clearTimeout(quiet);
			try { socket.close(); } catch { /* closed already */ }
			error && !text ? reject(error) : resolve(text);
		};
		const timeout = setTimeout(() => finish(new Error('The game server is not answering.')), 2000);
		socket.on('message', (packet) => {
			const s = packet.toString('latin1');
			if (!s.startsWith('\xff\xff\xff\xff' + answer)) return;
			text += s.slice(4 + answer.length);
			clearTimeout(quiet);
			quiet = setTimeout(finish, 150);
		});
		socket.on('error', finish);
		socket.bind(0, from, () => socket.send(Buffer.from('\xff\xff\xff\xff' + request, 'latin1'), GAME_PORT, '127.0.0.1'));
	});
}

// One rcon command.
function rcon(command) {
	const pw = rconPassword();
	if (!pw) return Promise.reject(new Error('The game server has no rcon password.'));
	// The game server takes the password up to the first space, quotes and all.
	if (/[\s"]/.test(pw)) return Promise.reject(new Error('The rcon password must not contain spaces or quotes.'));
	return ask(`rcon ${pw} ${command}`, 'print\n', '127.255.255.253');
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

// The maps in a game's paks, read from each zip file's central directory, and
// the game types each is made for, from the paks' arena files.
const mapCache = new Map();
function mapsIn(pak) {
	let stat;
	try { stat = fs.statSync(pak); } catch { return { maps: [], types: {} }; }
	const cached = mapCache.get(pak);
	if (cached && cached.mtime === stat.mtimeMs) return cached;
	const found = { mtime: stat.mtimeMs, maps: [], types: {} };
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
				const method = dir.readUInt16LE(p + 10), packed = dir.readUInt32LE(p + 20);
				const n = dir.readUInt16LE(p + 28), x = dir.readUInt16LE(p + 30), c = dir.readUInt16LE(p + 32);
				const local = dir.readUInt32LE(p + 42);
				const name = dir.toString('latin1', p + 46, p + 46 + n);
				const m = name.match(/^maps\/([\w-]+)\.bsp$/i);
				if (m) found.maps.push(m[1].toLowerCase());
				if (/^scripts\/([\w-]+\.arena|arenas\.txt)$/i.test(name) && packed < 1048576) {
					const head = Buffer.alloc(30);
					fs.readSync(fd, head, 0, 30, local);
					const data = Buffer.alloc(packed);
					fs.readSync(fd, data, 0, packed, local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28));
					const text = (method === 8 ? zlib.inflateRawSync(data) : data).toString('latin1');
					for (const [, block] of text.matchAll(/\{([^}]*)\}/g)) {
						const map = (block.match(/\bmap\s+"([\w-]+)"/i) || [])[1];
						const type = (block.match(/\btype\s+"([^"]*)"/i) || [])[1];
						if (map && type !== undefined) {
							const key = map.toLowerCase();
							found.types[key] = [...new Set([...(found.types[key] || []), ...type.toLowerCase().split(/\s+/).filter(Boolean)])];
						}
					}
				}
				p += 46 + n + x + c;
			}
		}
	} catch { /* not a zip file: no maps */ } finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
	mapCache.set(pak, found);
	return found;
}

function paks(dir) {
	try {
		return fs.readdirSync(path.join(BASE, dir)).filter((f) => /\.pk3$/i.test(f)).map((f) => path.join(BASE, dir, f));
	} catch {
		return [];
	}
}

function gamePaks(game) {
	return ['demoq3', 'baseq3', ...(game && game !== 'baseq3' ? [game] : [])].flatMap(paks).map(mapsIn);
}

function maps(game) {
	return [...new Set(gamePaks(game).flatMap((p) => p.maps))].sort();
}

// For each map, the game types its arena files name (none: not said).
function mapTypes(game) {
	const types = {};
	for (const p of gamePaks(game)) {
		for (const [map, list] of Object.entries(p.types)) types[map] = [...new Set([...(types[map] || []), ...list])];
	}
	return types;
}

// The game types. Team Arena (missionpack) has three more; a map that does not
// name a flag game type has no flags, bases or skulls for it.
const GAMETYPES = [
	{ id: 0, name: 'Free for all', fits: ['ffa'] },
	{ id: 1, name: 'Tournament (one on one)', fits: ['tourney'] },
	{ id: 3, name: 'Team deathmatch', fits: ['team', 'ffa'] },
	{ id: 4, name: 'Capture the flag', fits: ['ctf'], needs: 'ctf' },
	{ id: 5, name: 'One flag CTF', fits: ['oneflag'], needs: 'oneflag', missionpack: true },
	{ id: 6, name: 'Overload', fits: ['overload'], needs: 'overload', missionpack: true },
	{ id: 7, name: 'Harvester', fits: ['harvester'], needs: 'harvester', missionpack: true },
];
const gametypes = (game) => GAMETYPES.filter((t) => !t.missionpack || game === 'missionpack');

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
	return { game, games: games(), map: status.map, maps: maps(game), players: status.players, bots: BOTS, said: said && Date.now() - said.at < 60000 ? said.text : '' };
}

// The party page: what a big screen shows everybody, without a login. Nothing
// here is more than the game shows its players anyway. The game server is
// asked at most every two seconds, however many screens show the page.
const LOG = 'games.log';  // the game's log, which the entrypoint turns on
const WEAPONS = {
	GAUNTLET: 'Gauntlet', MACHINEGUN: 'Machinegun', SHOTGUN: 'Shotgun', GRENADE: 'Grenade',
	GRENADE_SPLASH: 'Grenade', ROCKET: 'Rocket', ROCKET_SPLASH: 'Rocket', PLASMA: 'Plasma',
	PLASMA_SPLASH: 'Plasma', RAILGUN: 'Railgun', LIGHTNING: 'Lightning', BFG: 'BFG', BFG_SPLASH: 'BFG',
	TELEFRAG: 'Telefrag', WATER: 'drowned', SLIME: 'slime', LAVA: 'lava', CRUSH: 'crushed',
	FALLING: 'fell', SUICIDE: 'suicide', TARGET_LASER: 'laser', TRIGGER_HURT: 'wrong place',
};
const party = { at: 0, pending: null, state: null };
const log = { count: 0, game: '', offset: 0, rest: '', kills: [], mapStart: 0, ended: false, next: '', nextFor: '' };

const info = (text) => {
	const fields = text.split('\\');
	const out = {};
	for (let i = 1; i + 1 < fields.length; i += 2) out[fields[i].toLowerCase()] = fields[i + 1];
	return out;
};

// Reads what the game logged since last time: kills, and when the map began.
function readLog(game) {
	// With the demo the game writes into demoq3, its base game.
	let file, stat;
	for (const dir of game === 'baseq3' ? ['baseq3', 'demoq3'] : [game]) {
		try { stat = fs.statSync(path.join(BASE, dir, LOG)); file = path.join(BASE, dir, LOG); break; } catch { /* next */ }
	}
	if (!file) return;
	if (log.game !== game || stat.size < log.offset) {
		// Another game, or a new log: start near its end, since only the latest map matters.
		Object.assign(log, { game, offset: Math.max(0, stat.size - 262144), rest: '', kills: [], mapStart: 0, ended: false });
	}
	if (stat.size === log.offset) return;
	const live = log.mapStart !== 0;
	const fd = fs.openSync(file, 'r');
	const buffer = Buffer.alloc(Math.min(stat.size - log.offset, 1048576));
	fs.readSync(fd, buffer, 0, buffer.length, log.offset);
	fs.closeSync(fd);
	log.offset += buffer.length;
	const lines = (log.rest + buffer.toString('latin1')).split('\n');
	log.rest = lines.pop();
	// Lines read live happened just now; older ones when the file last changed.
	const when = live ? Date.now() : stat.mtimeMs;
	for (const line of lines) {
		const m = line.match(/^\s*(\d+):(\d\d) (\w+): ?(.*)$/);
		if (!m) continue;
		const seconds = +m[1] * 60 + +m[2];
		if (m[3] === 'InitGame') {
			Object.assign(log, { kills: [], ended: false });
		} else if (m[3] === 'Exit') {
			log.ended = true;
		} else if (m[3] === 'Kill') {
			const k = m[4].match(/^\d+ \d+ \d+: (.*) killed (.*) by MOD_(\w+)$/);
			if (k) {
				log.kills.push({ id: ++log.count, killer: k[1] === '<world>' ? '' : plain(k[1]), victim: plain(k[2]), weapon: WEAPONS[k[3]] || k[3].toLowerCase(), at: when });
				if (log.kills.length > 8) log.kills.shift();
			}
		}
		log.mapStart = when - seconds * 1000;
	}
}

// A cvar's value. "cvarlist <name>" only lists; asking for a name by itself
// would say it in the game's chat if no such cvar exists.
async function cvar(name) {
	if (!/^[\w-]+$/.test(name)) return '';
	const m = (await rcon(`cvarlist ${name}`)).match(new RegExp(`^[A-Z? ]* ${name} "(.*)"$`, 'mi'));
	return m ? plain(m[1]) : '';
}

// The map the rotation goes to next: "nextmap" holds "vstr d2", d2 holds "map q3dm7 ; …".
async function nextMap() {
	let next = await cvar('nextmap');
	// After a map change by hand the game server sets "map_restart 0"; at the
	// end of the map the game then starts the rotation again from d1, if any.
	if (/^map_restart\b/.test(next)) next = (await cvar('d1')) ? 'vstr d1' : '';
	const v = next.match(/^vstr\s+([\w-]+)/);
	if (v) next = await cvar(v[1]);
	return (next.match(/\bmap\s+([\w-]+)/) || [])[1] || '';
}

async function partyState() {
	if (party.state && Date.now() - party.at < 2000) return party.state;
	party.pending ??= (async () => {
		try {
			const game = readState('game') || 'baseq3';
			const lines = (await ask('getstatus', 'statusResponse\n', '127.255.255.252')).split('\n');
			const cvars = info(lines[0]);
			const players = lines.slice(1).map((line) => line.match(/^(-?\d+) (\d+) "(.*)"$/)).filter(Boolean)
				.map((m) => ({ name: plain(m[3]), score: +m[1], ping: +m[2] }))
				.sort((x, y) => y.score - x.score);
			readLog(game);
			if (log.nextFor !== cvars.mapname) {
				log.next = await nextMap().catch(() => null);
				if (log.next !== null) log.nextFor = cvars.mapname;
			}
			const limit = +cvars.timelimit * 60;
			const left = limit && log.mapStart && !log.ended ? Math.max(0, Math.round(limit - (Date.now() - log.mapStart) / 1000)) : null;
			party.state = {
				hostname: plain(cvars.sv_hostname || ''), game, map: cvars.mapname || '', next: log.next || '',
				timeLeft: left, ended: log.ended, fraglimit: +cvars.fraglimit || 0, players,
				gametype: (GAMETYPES.find((t) => t.id === +cvars.g_gametype) || {}).name || '',
				said: said && Date.now() - said.at < 60000 ? said.text : '',
				kills: log.kills.map((k) => ({ ...k, at: undefined, ago: Math.round((Date.now() - k.at) / 1000) })).reverse(),
			};
			party.at = Date.now();
			return party.state;
		} finally {
			party.pending = null;
		}
	})();
	return party.pending;
}

// What the owner said to everybody last, for the party page.
let said = null;

// Rules: what the page sets, kept for each game.
const RULES = '/var/lib/quakejs';
const rulesFile = (game) => path.join(RULES, `${game}.json`);
const LIMITS = { fraglimit: 999, timelimit: 999, capturelimit: 99, minplayers: 16 };

function savedRules(game) {
	try { return JSON.parse(fs.readFileSync(rulesFile(game), 'utf8')); } catch { return null; }
}

// The rotation in a game's settings file: "set m1 "map q3dm17 ; set nextmap vstr m2"", …, "vstr m1".
function cfgRotation(game) {
	let text = '';
	for (const file of [`/etc/quakejs/${game}.cfg`, '/etc/quakejs/server.cfg']) {
		try { text = fs.readFileSync(file, 'latin1'); break; } catch { /* next */ }
	}
	const entries = {};
	let start = '';
	for (const raw of text.split('\n')) {
		const line = raw.replace(/\/\/.*$/, '').trim();
		const set = line.match(/^seta?\s+([\w-]+)\s+"(.*)"$/i);
		if (set) entries[set[1].toLowerCase()] = set[2];
		const v = line.match(/^vstr\s+([\w-]+)$/i);
		if (v) start = v[1].toLowerCase();
	}
	const rotation = [];
	for (let at = start, seen = new Set(); at && entries[at] && !seen.has(at) && rotation.length < 32;) {
		seen.add(at);
		const map = (entries[at].match(/\bmap\s+([\w-]+)/i) || [])[1];
		if (map) rotation.push(map.toLowerCase());
		at = ((entries[at].match(/\bnextmap\s+"?vstr\s+([\w-]+)/i) || [])[1] || '').toLowerCase();
	}
	return rotation;
}

async function currentRules(game) {
	const saved = savedRules(game);
	if (saved) return { ...saved, saved: true };
	const cvars = info((await ask('getstatus', 'statusResponse\n', '127.255.255.252')).split('\n')[0]);
	return {
		gametype: +cvars.g_gametype || 0, fraglimit: +cvars.fraglimit || 0, timelimit: +cvars.timelimit || 0,
		capturelimit: +cvars.capturelimit || 0, minplayers: +(await cvar('bot_minplayers')) || 0,
		skill: Math.min(5, Math.max(1, Math.round(+(await cvar('g_spSkill')) || 3))), rotation: cfgRotation(game), saved: false,
	};
}

function checkRules(game, rules) {
	const type = gametypes(game).find((t) => t.id === rules.gametype);
	if (!type) throw new Error('No such game type.');
	for (const [key, max] of Object.entries(LIMITS)) {
		if (!Number.isInteger(rules[key]) || rules[key] < 0 || rules[key] > max) throw new Error(`${key} is 0 to ${max}.`);
	}
	if (![1, 2, 3, 4, 5].includes(rules.skill)) throw new Error('Skill is 1 to 5.');
	const all = maps(game), types = mapTypes(game);
	if (!Array.isArray(rules.rotation) || !rules.rotation.length || rules.rotation.length > 32) throw new Error('The rotation has 1 to 32 maps.');
	for (const map of rules.rotation) {
		if (typeof map !== 'string' || !all.includes(map)) throw new Error('No such map in the rotation.');
		if (type.needs && types[map] && !types[map].includes(type.needs)) throw new Error(`${map} is not made for ${type.name}.`);
	}
}

// The settings file the game server runs: the rules, the rotation as qa0, qa1, …
// and, when it starts a map, the rotation's first map.
function rulesCfg(rules, next) {
	const n = rules.rotation.length;
	return [
		'// Written by the admin page. Delete this file and the .json beside it to go back to server.cfg.',
		`set g_gametype ${rules.gametype}`,
		`set fraglimit ${rules.fraglimit}`,
		`set timelimit ${rules.timelimit}`,
		`set capturelimit ${rules.capturelimit}`,
		`set bot_minplayers ${rules.minplayers}`,
		`set g_spSkill ${rules.skill}`,
		...rules.rotation.map((map, i) => `set qa${i} "map ${map} ; set nextmap vstr qa${(i + 1) % n}"`),
		next === undefined ? 'vstr qa0' : `set nextmap "vstr qa${next}"`,
		'',
	].join('\n');
}

const actions = {
	async kick({ num }) {
		if (!Number.isInteger(num) || num < 0 || num > 63) throw new Error('No such player.');
		await rcon(`clientkick ${num}`);
	},
	async map({ map }) {
		const game = readState('game') || 'baseq3';
		if (!name.test(map || '') || !maps(game).includes(map)) throw new Error('No such map.');
		// Loading a map resets the rotation's "nextmap": keep it, so the
		// rotation goes on where it was when this map ends.
		const next = await cvar('nextmap').catch(() => '');
		await rcon(`map ${map}`);
		if (next && !/^map_restart\b/.test(next) && !/["\\]/.test(next)) await rcon(`set nextmap "${next}"`);
		log.nextFor = '';
	},
	async addbot({ bot, skill }) {
		if (!name.test(bot || '')) throw new Error('A bot name has letters and digits only.');
		if (![1, 2, 3, 4, 5].includes(skill)) throw new Error('Skill is 1 to 5.');
		await rcon(`addbot ${bot} ${skill}`);
	},
	async rules(body) {
		const game = readState('game') || 'baseq3';
		const rules = {};
		for (const key of ['gametype', 'fraglimit', 'timelimit', 'capturelimit', 'minplayers', 'skill', 'rotation']) rules[key] = body[key];
		checkRules(game, rules);
		fs.mkdirSync(RULES, { recursive: true });
		fs.writeFileSync(rulesFile(game) + '.new', JSON.stringify(rules) + '\n');
		fs.renameSync(rulesFile(game) + '.new', rulesFile(game));
		// For the next start of the game server; the entrypoint links it in as admin.cfg.
		fs.writeFileSync(path.join(RULES, `${game}.cfg`), rulesCfg(rules));
		const dir = path.join(BASE, game);
		fs.mkdirSync(dir, { recursive: true });
		try { fs.symlinkSync(path.join(RULES, `${game}.cfg`), path.join(dir, 'admin.cfg')); } catch (e) { if (e.code !== 'EEXIST') throw e; }
		if (body.now) {
			await rcon('exec admin.cfg');
		} else {
			// The rotation goes on after the current map, if it is in it.
			const map = parseStatus(await rcon('status')).map;
			const at = rules.rotation.indexOf(map);
			fs.writeFileSync(path.join(dir, 'admin-now.cfg'), rulesCfg(rules, at < 0 ? 0 : (at + 1) % rules.rotation.length));
			await rcon('exec admin-now.cfg');
		}
		log.nextFor = '';
	},
	async forget() {
		// Back to server.cfg: the game server starts again with the same game.
		const game = readState('game') || 'baseq3';
		for (const file of [rulesFile(game), path.join(RULES, `${game}.cfg`), path.join(BASE, game, 'admin.cfg'), path.join(BASE, game, 'admin-now.cfg')]) {
			fs.rmSync(file, { force: true });
		}
		// The game server keeps some of these in q3config_server.cfg when it
		// stops; back to their defaults, so that server.cfg alone decides.
		fs.writeFileSync(path.join(BASE, game, 'admin-reset.cfg'),
			['g_gametype', 'fraglimit', 'timelimit', 'capturelimit', 'bot_minplayers', 'g_spSkill'].map((c) => `reset ${c}`).join('\n') + '\n');
		await rcon('exec admin-reset.cfg');
		fs.writeFileSync(path.join(STATE, 'next-game'), game + '\n');
		await rcon('quit').catch(() => {});
	},
	async say({ text }) {
		// One line; quotes, semicolons and backslashes would end the command or start another.
		const clean = String(text || '').replace(/[\x00-\x1f\x7f"\\;]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
		if (!clean) throw new Error('Nothing to say.');
		await rcon(`say ${clean}`);
		said = { text: clean.replace(/\^[0-9a-z]/gi, ''), at: Date.now() };
		party.at = 0;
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
		if (url === '/party/api/state' && req.method === 'GET') return send(res, 200, await partyState());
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
			if (!rightPassword(body.password)) {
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
		if (url === '/admin/api/state' && req.method === 'GET') return send(res, 200, { ...await state(), ...security() });
		if (url === '/admin/api/rules' && req.method === 'GET') {
			const game = readState('game') || 'baseq3';
			return send(res, 200, { game, rules: await currentRules(game), gametypes: gametypes(game), types: mapTypes(game), maps: maps(game) });
		}
		if (url === '/admin/api/password' && req.method === 'POST') {
			// Not one of the actions: its body must never reach the log.
			const left = wait(addr);
			if (left) return send(res, 429, { error: `Too many wrong passwords. Try again in ${Math.ceil(left / 1000)} s.` });
			const body = await readBody(req);
			if (!rightPassword(body.current)) {
				failed(addr);
				console.log(`admin: wrong current password from ${addr}`);
				return send(res, 403, { error: 'The current password is wrong.' });
			}
			failures.delete(addr);
			const pw = body.password;
			if (typeof pw !== 'string' || pw.length < 10 || pw.length > 128) return send(res, 400, { error: 'The new password needs 10 to 128 characters.' });
			if (weak(pw) || pw === body.current) return send(res, 400, { error: 'Choose a password nobody would guess.' });
			changePassword(pw);
			// Whoever else was logged in has to log in again, with the new password.
			const mine = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith('admin='))?.slice(6);
			for (const t of [...sessions.keys()]) if (t !== mine) sessions.delete(t);
			console.log(`admin: password changed from ${addr}`);
			return send(res, 200, security());
		}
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
