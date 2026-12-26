// Shows the licence, downloads the game data, then starts the engine and
// connects to the game server behind the address that served this page.
// The server offers either the demo (id's installers, unpacked here) or its
// owner's own game data (baseq3/pak0.pk3 and up, maybe Team Arena or a mod).
import ioquake3 from './ioquake3.js';

// id's installers are served intact. Each is a shell script followed by a
// gzipped tar archive; these are the paks the game needs out of them.
const INSTALLERS = [
	{ name: 'linuxq3ademo-1.11-6.x86.gz.sh', scriptLines: 164, paks: /^demoq3\/pak0\.pk3$/ },
	{ name: 'linuxq3apoint-1.32b-3.x86.run', scriptLines: 355, paks: /^baseq3\/pak\d\.pk3$/ },
];
const SOCKET_URL = location.origin.replace(/^http/, 'ws') + '/ws';
// Where the engine keeps the player's settings (name, controls, video), under
// the directory of the game being played.
const CONFIG_ROOT = '/home/web_user/.config/Quake3/';

// Graphics options each player picks for their own device. A ticked option
// sets the cvars in "on", an unticked one those in "off"; anything not set
// keeps the renderer's default.
const GRAPHICS = [
	{ id: 'detail', label: 'Full texture and model detail', ticked: true,
		on: { r_picmip: 0, r_lodbias: -2, r_subdivisions: 2, r_ext_texture_filter_anisotropic: 1, r_ext_max_anisotropy: 8 } },
	// The renderer turns HDR on by default, but in WebGL it draws skies black.
	{ id: 'hdr', label: 'HDR lighting and tone mapping (skies may turn black)', ticked: false,
		off: { r_hdr: 0, r_postProcess: 0, r_toneMap: 0, r_autoExposure: 0 } },
	{ id: 'shadows', label: 'Sun shadows', ticked: true, off: { r_sunShadows: 0 } },
	{ id: 'relief', label: 'Surface relief (normal maps made from the textures)', ticked: false, on: { r_genNormalMaps: 1 } },
	{ id: 'ssao', label: 'Ambient occlusion (SSAO)', ticked: false, on: { r_ssao: 1 } },
	{ id: 'upsample', label: 'Smoother low-resolution textures', ticked: false, on: { r_imageUpsample: 1, r_imageUpsampleMaxSize: 1024 } },
	{ id: 'fps', label: 'Show frames per second', ticked: false, on: { cg_drawFPS: 1 }, off: { cg_drawFPS: 0 } },
];
const graphics = document.getElementById('graphics');

const play = document.getElementById('play');
const status = document.getElementById('status');
let engine;

// Asks the game server which map it is running.
function serverInfo() {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(SOCKET_URL);
		const fail = () => {
			socket.close();
			reject(new Error('The game server is not answering.'));
		};
		socket.binaryType = 'arraybuffer';
		socket.onopen = () => socket.send(Uint8Array.from('\xff\xff\xff\xffgetinfo', (c) => c.charCodeAt(0)));
		socket.onmessage = (event) => {
			const fields = new TextDecoder('latin1').decode(event.data).split('\\');
			const info = {};
			for (let i = 1; i + 1 < fields.length; i += 2) {
				info[fields[i]] = fields[i + 1];
			}
			socket.onclose = null;
			socket.close();
			resolve(info);
		};
		socket.onclose = fail;
		setTimeout(fail, 5000);
	});
}

// Lists the files in a directory under assets/ (nginx's JSON directory index).
// A directory the server does not have lists as empty.
async function list(dir) {
	const response = await fetch('assets/' + dir);
	if (response.status === 404) {
		return [];
	}
	if (!response.ok) {
		throw new Error(`Could not list assets/${dir} (HTTP ${response.status}).`);
	}
	return (await response.json())
		.filter((entry) => entry.type === 'file')
		.map((entry) => ({ path: dir + entry.name, size: entry.size, mtime: entry.mtime }));
}

// Game data this browser keeps between visits, in IndexedDB (the Cache API
// needs HTTPS, which a LAN server rarely has). Each file is kept with the size
// and time the server listed; when either changes, it is downloaded again.
// Without storage (a private window, a full disk) everything still works, it
// is only downloaded every time.
const STORE = 'paks';
let database;
function openStore() {
	database ??= new Promise((resolve) => {
		try {
			const request = indexedDB.open('quakejs-gold', 1);
			request.onupgradeneeded = () => request.result.createObjectStore(STORE);
			request.onsuccess = () => resolve(request.result);
			request.onerror = request.onblocked = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
	return database;
}

async function storeRequest(mode, act) {
	const db = await openStore();
	if (!db) {
		return undefined;
	}
	return new Promise((resolve) => {
		try {
			const request = act(db.transaction(STORE, mode).objectStore(STORE));
			request.onsuccess = () => resolve(request.result);
			request.onerror = (event) => {
				event.preventDefault();
				resolve(undefined);
			};
		} catch {
			resolve(undefined);
		}
	});
}

const kept = (file) => storeRequest('readonly', (store) => store.get(file.path))
	.then((entry) => entry && entry.size === file.size && entry.mtime === file.mtime ? entry.blob : null);
const keep = (file, blob) => storeRequest('readwrite', (store) => store.put({ size: file.size, mtime: file.mtime, blob }, file.path));

// How much game data this browser keeps.
async function keptSize() {
	const entries = await storeRequest('readonly', (store) => store.getAll());
	return (entries || []).reduce((sum, entry) => sum + entry.size, 0);
}

// Gets files one after another, from this browser's storage if it has the
// same file, or else from the server, reporting progress across all of them.
// Returns their contents, or with keepOnly just stores them for next time.
async function download(files, keepOnly = false) {
	const total = files.reduce((sum, file) => sum + file.size, 0);
	const downloads = [];
	let done = 0;
	let fetched = 0;
	const report = () => {
		status.textContent = `Getting game data: ${Math.round(done / 2 ** 20)} of ${Math.round(total / 2 ** 20)} MB` +
			(done > fetched ? ` (${Math.round((done - fetched) / 2 ** 20)} MB already in this browser)` : '');
	};
	for (const file of files) {
		let blob = await kept(file);
		if (blob) {
			done += file.size;
			report();
		} else {
			const response = await fetch('assets/' + file.path);
			if (!response.ok) {
				throw new Error(`Could not download ${file.path} (HTTP ${response.status}).`);
			}
			const chunks = [];
			let at = 0;
			const reader = response.body.getReader();
			for (;;) {
				const { done: end, value } = await reader.read();
				if (end) {
					break;
				}
				chunks.push(value);
				at += value.length;
				done += value.length;
				fetched += value.length;
				report();
			}
			// The size came from the listing; the file may have been replaced since.
			if (at !== file.size) {
				throw new Error(`${file.path} is not the size the server listed.`);
			}
			blob = new Blob(chunks);
			chunks.length = 0;
			await keep(file, blob);
		}
		if (!keepOnly) {
			downloads.push(new Uint8Array(await blob.arrayBuffer()));
		}
	}
	return downloads;
}

// Calls write(path, bytes) for the wanted paks inside an installer.
async function unpack(installer, bytes, write) {
	let start = 0;
	for (let line = 0; line < installer.scriptLines; line++) {
		start = bytes.indexOf(10, start) + 1;
	}
	const archive = new Blob([bytes.subarray(start)]).stream().pipeThrough(new DecompressionStream('gzip'));
	const tar = new Uint8Array(await new Response(archive).arrayBuffer());
	const text = new TextDecoder();
	// A tar archive is a sequence of 512-byte headers, each followed by its file padded to 512 bytes.
	for (let at = 0; at + 512 <= tar.length;) {
		const name = text.decode(tar.subarray(at, at + 100)).replace(/\0.*/, '');
		const size = parseInt(text.decode(tar.subarray(at + 124, at + 135)), 8) || 0;
		if (installer.paks.test(name)) {
			write(name, tar.subarray(at + 512, at + 512 + size));
		}
		at += 512 + Math.ceil(size / 512) * 512;
	}
}

// What this browser needs to play on the server now: its game, the listing,
// the installers or paks to get.
async function plan() {
	status.textContent = 'Contacting the game server…';
	const info = await serverInfo();

	// The server names its mod (fs_game), if it runs one.
	const game = /^[\w-]+$/.test(info.game || '') && info.game !== 'baseq3' ? info.game : '';
	const listed = (await Promise.all(['', 'demoq3/', 'baseq3/', 'optional/', ...(game ? [game + '/'] : [])].map(list))).flat();
	const full = listed.some((file) => file.path === 'baseq3/pak0.pk3');
	const choices = graphicsChoices();
	const installers = full ? [] : INSTALLERS;
	// With the demo, paks named pakN hold the game itself and are needed up
	// front. The others each hold one map: fetch the one being played now, and
	// let the engine download any other from the game server if the map changes
	// to it. With the full game, the server is on the same network as its
	// players: fetch all of baseq3 and the mod, which may hold any map.
	// The optional paks the player ticked add to baseq3.
	const paks = listed.filter((file) => full
		? /\.pk3$/i.test(file.path) && (file.path.startsWith('baseq3/') || (game && file.path.startsWith(game + '/')) ||
			(file.path.startsWith('optional/') && choices[file.path]))
		: /\/(pak\d+|vm)\.pk3$/.test(file.path) || file.path.endsWith(`/${info.mapname}.pk3`) ||
			(game && file.path.startsWith(game + '/') && /\.pk3$/i.test(file.path)));
	const installerFiles = installers.map((installer) => listed.find((file) => file.path === installer.name));
	return { info, game, listed, full, choices, installers, paks, files: [...installerFiles, ...paks] };
}

// Gets the game data and keeps it in this browser, to play later without the wait.
async function prefetch() {
	play.disabled = prefetchButton.disabled = true;
	try {
		await download((await plan()).files, true);
		status.textContent = 'The game data is in this browser now. Playing starts at once.';
	} finally {
		play.disabled = prefetchButton.disabled = false;
		showKept();
	}
}

async function start() {
	play.disabled = prefetchButton.disabled = true;
	const { info, game, listed, full, choices, installers, paks, files: wanted } = await plan();
	const data = await download(wanted);

	status.textContent = 'Unpacking…';
	const files = paks.map((pak, i) => ({ path: pak.path.replace(/^optional\//, 'baseq3/'), bytes: data[installers.length + i] }));
	for (const [i, installer] of installers.entries()) {
		await unpack(installer, data[i], (path, bytes) => files.push({ path, bytes }));
	}
	const configDir = CONFIG_ROOT + (game || (full ? 'baseq3' : 'demoq3'));
	// Settings from the demo and from each game are kept apart.
	const configKey = game ? `q3config-${game}` : full ? 'q3config-baseq3' : 'q3config';
	// A new player starts with the settings the server suggests for this game.
	const defaults = listed.find((file) => file.path === `${game || 'baseq3'}/q3config-default.cfg`);
	if ((full || game) && defaults && !stored(configKey)) {
		const response = await fetch('assets/' + defaults.path);
		if (response.ok) {
			stored(configKey, await response.text());
		}
	}

	document.body.className = 'playing';
	await ioquake3({
		canvas: document.getElementById('canvas'),
		arguments: [
			// The demo's pak0 is only accepted from a demoq3 directory.
			...(full ? [] : ['+set', 'fs_basegame', 'demoq3']),
			...(game ? ['+set', 'fs_game', game] : []),
			// IPv4 only: the engine's UDP socket is carried over the WebSocket below.
			'+set', 'net_enabled', '1', '+set', 'cl_allowDownload', '1',
			// Draw at the window's size, and follow it when it changes.
			'+set', 'r_fullscreen', '0', '+set', 'r_allowResize', '1', '+set', 'r_mode', '-1',
			'+set', 'r_customwidth', window.innerWidth, '+set', 'r_customheight', window.innerHeight,
			...graphicsArgs(choices),
			'+set', 'name', playerName(),
			'+connect', location.host,
		].map(String),
		// Every address the engine sends to is this one WebSocket endpoint.
		websocket: { url: SOCKET_URL },
		preRun: [(module) => {
			engine = module;
			for (const file of files) {
				module.FS.mkdirTree('/' + file.path.replace(/\/[^/]*$/, ''));
				module.FS.writeFile('/' + file.path, file.bytes);
			}
			// The engine has its own copy now: let go of the downloads.
			files.length = data.length = 0;
			// The engine's files live in memory. Keep the settings between visits.
			module.FS.mkdirTree(configDir);
			module.FS.writeFile(configDir + '/q3config.cfg', stored(configKey) || '');
			window.addEventListener('pagehide', () => {
				const config = module.FS.readFile(configDir + '/q3config.cfg', { encoding: 'utf8' });
				stored(configKey, config);
				// A name changed in the game is the one to offer next time.
				const name = /^seta name "([^"]*)"/m.exec(config)?.[1];
				if (name && clean(name)) stored('name', clean(name));
			});
		}],
		// The engine reports through stderr; none of it is an error to the browser.
		// It has no way to tell the page that it is exiting, but it always prints
		// this line first. "quit" in the game returns to this page's first screen.
		printErr: (line) => {
			console.log(line);
			const reason = /^----- Client Shutdown \((.*)\) -----$/.exec(line)?.[1];
			if (reason && reason !== 'Game directory changed') {
				setTimeout(() => (reason.startsWith('Client fatal') ? stopped(reason) : location.reload()));
			}
		},
		onAbort: () => stopped('The engine aborted'),
	});
}

// Reads or writes this browser's storage, which may be unavailable (private windows).
function stored(key, value) {
	try {
		return value === undefined ? localStorage.getItem(key) : localStorage.setItem(key, value);
	} catch {
		return null;
	}
}

function stopped(reason) {
	engine?.pauseMainLoop();
	document.body.className = '';
	status.textContent = `${reason}. The browser console has the details; reload the page to play again.`;
}

// The player's name, as Quake writes it: ^1 to ^7 colour what follows. Quotes,
// semicolons and backslashes would end the command line's setting early.
const nameField = document.getElementById('name');
const COLOURS = ['#000', '#f33', '#3f3', '#ff3', '#36f', '#3ff', '#f3f', '#fff'];
const visible = (name) => name.replace(/\^./g, '');
function clean(name) {
	const kept = name.replace(/["\\;\x00-\x1f]/g, '').trim().slice(0, 32);
	return visible(kept).trim() ? kept : '';
}
const playerName = () => clean(nameField.value);

function preview() {
	const out = document.getElementById('name-preview');
	out.replaceChildren();
	let colour = COLOURS[7];
	for (const part of clean(nameField.value).split(/(\^.)/)) {
		if (/^\^.$/.test(part)) {
			colour = COLOURS[(part.charCodeAt(1) - 48) & 7];
		} else if (part) {
			const span = document.createElement('span');
			span.style.color = colour;
			span.textContent = part;
			out.append(span);
		}
	}
}
nameField.value = stored('name') || '';
nameField.addEventListener('input', () => {
	if (visible(nameField.value).length > 15) nameField.setCustomValidity('At most 15 letters, colour codes not counted.');
	else nameField.setCustomValidity('');
	if (status.dataset.about === 'name') status.textContent = status.dataset.about = '';
	preview();
});
preview();

play.onclick = () => {
	if (!playerName() || !nameField.checkValidity()) {
		status.textContent = nameField.validationMessage || 'Choose a name first: the others see it in the game.';
		status.dataset.about = 'name';
		nameField.focus();
		return;
	}
	stored('name', playerName());
	start().catch(failed);
};
const failed = (error) => {
	document.body.className = '';
	status.textContent = `Could not start: ${error.message}`;
	// Trying again is safe as long as the engine has not started.
	play.disabled = prefetchButton.disabled = Boolean(engine);
	console.error(error);
};

const prefetchButton = document.getElementById('prefetch');
prefetchButton.onclick = () => prefetch().catch((error) => {
	status.textContent = `Could not download: ${error.message}`;
	console.error(error);
});

const keptLine = document.getElementById('kept');
async function showKept() {
	const size = await keptSize();
	keptLine.hidden = !size;
	keptLine.firstChild.textContent = `This browser keeps ${Math.round(size / 2 ** 20)} MB of game data for next time. `;
}
document.getElementById('forget').onclick = async () => {
	await storeRequest('readwrite', (store) => store.clear());
	showKept();
};
showKept();

// The player's graphics choices, by option id or optional pak path.
function graphicsChoices() {
	const choices = {};
	for (const box of graphics.querySelectorAll('input')) {
		choices[box.name] = box.checked;
	}
	return choices;
}

function graphicsArgs(choices) {
	return GRAPHICS.flatMap((option) => Object.entries((choices[option.id] ? option.on : option.off) || {})
		.flatMap(([cvar, value]) => ['+set', cvar, value]));
}

// Adds a checkbox to the graphics options, remembered in this browser.
function addChoice(name, label, ticked) {
	const saved = JSON.parse(stored('graphics') || '{}');
	const box = document.createElement('input');
	box.type = 'checkbox';
	box.name = name;
	box.checked = name in saved ? saved[name] : ticked;
	box.onchange = () => stored('graphics', JSON.stringify({ ...JSON.parse(stored('graphics') || '{}'), [name]: box.checked }));
	const text = document.createElement('label');
	text.append(box, ' ' + label);
	graphics.append(text);
}

for (const option of GRAPHICS) {
	addChoice(option.id, option.label, option.ticked);
}
// Optional paks the server offers, such as high-resolution textures.
list('optional/').then((files) => {
	for (const file of files) {
		addChoice(file.path, `${file.path.slice('optional/'.length)} (${Math.round(file.size / 2 ** 20)} MB more to download)`, false);
	}
}).catch(() => {});

// Say which game this server plays and show the licence players agree to:
// the demo's, or with the owner's own copy the one that came with it, if the
// owner put it next to the game data as eula.txt. id's licence for the full
// game is between id and the owner, so without it there is nothing to agree to.
(async () => {
	const full = (await list('baseq3/').catch(() => [])).some((file) => file.path === 'baseq3/pak0.pk3');
	const eula = document.getElementById('eula');
	const response = await fetch(full ? 'assets/eula.txt' : 'eula.txt');
	let licence = response.ok && await response.text();
	// A mod with a licence of its own, such as Team Arena, comes below the game's.
	if (full && licence) {
		const game = (await serverInfo().catch(() => ({}))).game || '';
		const own = /^[\w-]+$/.test(game) && game !== 'baseq3' && await fetch(`assets/${game}/eula.txt`).catch(() => null);
		if (own && own.ok) licence += `\n\n――――――――  ${game}  ――――――――\n\n` + await own.text();
	}
	if (full) {
		document.getElementById('about').textContent = licence
			? "This server plays Quake III Arena from its owner's own copy. The game data is id Software's, under the licence that came with it:"
			: "This server plays Quake III Arena from its owner's own copy. The game data is id Software's, under the licence that came with that copy.";
		if (!licence) {
			eula.hidden = true;
			play.textContent = 'Play';
			prefetchButton.textContent = 'Only download, play later';
		}
	}
	eula.textContent = licence || `Could not load the licence (HTTP ${response.status}).`;
	// Without the demo's licence there is nothing to agree to, so no playing.
	play.disabled = prefetchButton.disabled = !(licence || full);
})().catch((error) => {
	status.textContent = `Could not load the page: ${error.message}`;
});
