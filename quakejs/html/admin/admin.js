// The admin page: logs in, then shows the server's state every few seconds
// and sends the owner's commands to /admin/api/.
const $ = (id) => document.getElementById(id);
const message = $('message');

function say(text, error = false) {
	message.textContent = text;
	message.className = error ? 'error' : '';
}

async function api(path, body) {
	const response = await fetch('api/' + path, body === undefined ? {} : {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	});
	const data = await response.json().catch(() => ({ error: `The server answered ${response.status}.` }));
	if (response.status === 401 && path !== 'login') showLogin();
	if (!response.ok) throw new Error(data.error || `The server answered ${response.status}.`);
	return data;
}

let timer;

function showLogin() {
	clearTimeout(timer);
	$('panel').hidden = true;
	$('login').hidden = false;
	$('password').focus();
}

function fill(select, values, current) {
	// Keep what the owner is choosing while the list refreshes.
	const chosen = select.dataset.touched ? select.value : current;
	if (select.dataset.values !== values.join(' ')) {
		select.replaceChildren(...values.map((v) => new Option(v, v)));
		select.dataset.values = values.join(' ');
	}
	if (values.includes(chosen)) select.value = chosen;
}

function warn(state) {
	const w = $('warning');
	w.hidden = !state.weakPassword && state.passwordKept;
	if (state.weakPassword) {
		w.replaceChildren('This server still uses its first password, and it is easy to guess. Anyone on the network could take over this page: ');
		const a = document.createElement('a');
		a.href = '#change';
		a.textContent = 'change it now';
		a.addEventListener('click', () => setTimeout(() => $('current').focus()));
		w.append(a, '.');
	} else if (!state.passwordKept) {
		w.textContent = 'The new password could not be saved: it works until the container stops, then the first password is back. Give the container a writable /var/lib/quakejs to keep it.';
	}
}

function render(state) {
	warn(state);
	if (!rules || rules.game !== state.game) loadRules().catch((e) => say(e.message, true));
	$('summary').textContent = `Playing ${state.map || '–'} with ${state.game}. ` +
		`${state.players.filter((p) => !p.bot).length} players, ${state.players.filter((p) => p.bot).length} bots.`;
	const rows = state.players.map((p) => {
		const tr = document.createElement('tr');
		const name = document.createElement('td');
		name.textContent = p.name;
		if (p.bot) {
			const tag = document.createElement('span');
			tag.className = 'bot';
			tag.textContent = 'bot';
			name.append(tag);
		}
		const kick = document.createElement('button');
		kick.textContent = 'Kick';
		kick.addEventListener('click', () => act('kick', { num: p.num }, `${p.name} kicked.`));
		const cells = [String(p.num), null, String(p.score), p.bot ? '–' : p.ping].map((text) => {
			if (text === null) return name;
			const td = document.createElement('td');
			td.textContent = text;
			return td;
		});
		const last = document.createElement('td');
		last.append(kick);
		tr.append(...cells, last);
		return tr;
	});
	if (!rows.length) {
		const tr = document.createElement('tr');
		const td = document.createElement('td');
		td.colSpan = 5;
		td.textContent = 'Nobody is playing.';
		tr.append(td);
		rows.push(tr);
	}
	$('players').replaceChildren(...rows);
	fill($('maps'), state.maps, state.map);
	fill($('games'), state.games, state.game);
	if ($('bots').childElementCount !== state.bots.length) {
		$('bots').replaceChildren(...state.bots.map((b) => new Option(b)));
	}
}

// Rules and rotation: loaded when the page opens and when the mod changes,
// not while the owner edits them.
let rules = null;
let loading = null;

function gametypeOf(id) {
	return rules.gametypes.find((t) => t.id === id) || rules.gametypes[0];
}

function fits(map, type) {
	const types = rules.types[map];
	if (!types) return true;
	return type.fits.some((f) => types.includes(f));
}

function drawRotation() {
	const type = gametypeOf(+$('gametype').value);
	$('capture').hidden = !type.needs;
	const items = rules.rotation.map((map, i) => {
		const li = document.createElement('li');
		li.append(map);
		if (!fits(map, type)) {
			li.className = 'unfit';
			const note = document.createElement('span');
			note.className = 'note';
			note.textContent = type.needs ? `not made for ${type.name}` : `made for other game types`;
			li.append(note);
		}
		for (const [label, title, move] of [['↑', 'Earlier', -1], ['↓', 'Later', 1], ['✕', 'Remove', 0]]) {
			const b = document.createElement('button');
			b.type = 'button';
			b.textContent = label;
			b.title = title;
			b.addEventListener('click', () => {
				const list = rules.rotation;
				if (move === 0) list.splice(i, 1);
				else if (list[i + move]) [list[i], list[i + move]] = [list[i + move], list[i]];
				drawRotation();
			});
			li.append(b);
		}
		return li;
	});
	$('rotation').replaceChildren(...items);
	// Maps made for the game type first; for flag games only those.
	const made = rules.maps.filter((m) => rules.types[m] && fits(m, type));
	const other = rules.maps.filter((m) => !made.includes(m) && (!type.needs || !rules.types[m]));
	const group = (label, list) => {
		const g = document.createElement('optgroup');
		g.label = label;
		g.append(...list.map((m) => new Option(m, m)));
		return g;
	};
	const chosen = $('addmap').value;
	$('addmap').replaceChildren(group(`Made for ${type.name}`, made), ...(other.length ? [group('Other maps', other)] : []));
	if (chosen) $('addmap').value = chosen;
}

function loadRules() {
	loading ??= fetchRules().finally(() => { loading = null; });
	return loading;
}

async function fetchRules() {
	rules = await api('rules');
	const r = rules.rules;
	$('gametype').replaceChildren(...rules.gametypes.map((t) => new Option(t.name, t.id)));
	$('gametype').value = gametypeOf(r.gametype).id;
	for (const id of ['fraglimit', 'timelimit', 'capturelimit', 'minplayers']) $(id).value = r[id];
	$('fillskill').value = r.skill;
	$('forget').hidden = !r.saved;
	rules.rotation = [...r.rotation];
	drawRotation();
}

async function refresh() {
	clearTimeout(timer);
	try {
		render(await api('state'));
		if (message.className === 'error') say('');
	} catch (e) {
		if ($('panel').hidden) return;
		say(e.message, true);
	}
	timer = setTimeout(refresh, 5000);
}

async function act(path, body, done) {
	for (const b of document.querySelectorAll('#panel button')) b.disabled = true;
	try {
		await api(path, body);
		say(done);
		return true;
	} catch (e) {
		say(e.message, true);
		return false;
	} finally {
		for (const b of document.querySelectorAll('#panel button')) b.disabled = false;
	}
	setTimeout(refresh, 500);
}

for (const id of ['maps', 'games']) {
	$(id).addEventListener('change', () => { $(id).dataset.touched = '1'; });
}

$('login').addEventListener('submit', async (event) => {
	event.preventDefault();
	try {
		await api('login', { password: $('password').value });
		$('password').value = '';
		$('login').hidden = true;
		$('panel').hidden = false;
		say('');
		refresh();
	} catch (e) {
		say(e.message, true);
	}
});

$('map').addEventListener('submit', (event) => {
	event.preventDefault();
	delete $('maps').dataset.touched;
	act('map', { map: $('maps').value }, `Changing to ${$('maps').value}…`);
});

$('addbot').addEventListener('submit', (event) => {
	event.preventDefault();
	act('addbot', { bot: $('bot').value, skill: +$('skill').value }, `${$('bot').value} joins.`);
});

$('game').addEventListener('submit', (event) => {
	event.preventDefault();
	const game = $('games').value;
	if (!confirm(`Switch to ${game}? Everybody playing is dropped.`)) return;
	delete $('games').dataset.touched;
	act('game', { game }, `Starting the game server with ${game}…`);
});

$('gametype').addEventListener('change', drawRotation);

$('add').addEventListener('click', () => {
	const map = $('addmap').value;
	if (map) rules.rotation.push(map);
	drawRotation();
});

$('rules').addEventListener('submit', async (event) => {
	event.preventDefault();
	const now = event.submitter?.name === 'now';
	if (!rules.rotation.length) return say('Put at least one map in the rotation.', true);
	if (now && !confirm(`Start ${rules.rotation[0]} now? The map being played ends.`)) return;
	const body = { now, gametype: +$('gametype').value, skill: +$('fillskill').value, rotation: rules.rotation };
	for (const id of ['fraglimit', 'timelimit', 'capturelimit', 'minplayers']) body[id] = +$(id).value;
	if (await act('rules', body, now ? `Starting ${rules.rotation[0]} with the new rules…` : 'Saved. A new game type and the rotation start with the next map.')) {
		loadRules().catch(() => {});
	}
});

$('forget').addEventListener('click', async () => {
	if (!confirm('Go back to the rules in server.cfg? The game server starts again; everybody playing is dropped.')) return;
	if (await act('forget', {}, 'Starting the game server again with server.cfg…')) rules = null;
});

$('say').addEventListener('submit', async (event) => {
	event.preventDefault();
	if (await act('say', { text: $('text').value }, 'Sent.')) $('text').value = '';
});

$('change').addEventListener('submit', async (event) => {
	event.preventDefault();
	if ($('new').value !== $('repeat').value) return say('The two new passwords differ.', true);
	try {
		const state = await api('password', { current: $('current').value, password: $('new').value });
		for (const id of ['current', 'new', 'repeat']) $(id).value = '';
		warn(state);
		say(state.passwordKept ? 'Password changed.' : 'Password changed, but only until the container stops.', !state.passwordKept);
	} catch (e) {
		say(e.message, true);
	}
});

$('logout').addEventListener('click', async () => {
	await api('logout', {}).catch(() => {});
	say('Logged out.');
	showLogin();
});

// Logged in already? The state answers 401 if not, which shows the login.
api('state').then((state) => {
	$('panel').hidden = false;
	render(state);
	timer = setTimeout(refresh, 5000);
}).catch((e) => {
	if ($('login').hidden) say(e.message, true);
});
