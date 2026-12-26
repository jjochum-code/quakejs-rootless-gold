// The party page, for a big screen: how to join, the scores, the latest
// frags, and how long the map has left. It asks the server every two seconds
// and counts the clock down in between.
import { qrSvg } from './qr.js';

const $ = (id) => document.getElementById(id);
// Players join on the game page of the address this page was opened at.
const address = location.origin + '/';
$('address').textContent = address.replace(/^https?:\/\//, '').replace(/\/$/, '');
$('qr').append(qrSvg(address));

let timeLeft = null;
let fetchedAt = 0;
let lastKill = '';

function clock() {
	if (timeLeft === null) return;
	const left = Math.max(0, timeLeft - Math.round((Date.now() - fetchedAt) / 1000));
	$('clock').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
	$('clock').classList.toggle('soon', left <= 60);
}

function item(parts, className) {
	const li = document.createElement('li');
	if (className) li.className = className;
	for (const [text, cls] of parts) {
		const span = document.createElement('span');
		span.className = cls;
		span.textContent = text;
		li.append(span);
	}
	return li;
}

function render(state) {
	$('hostname').textContent = state.hostname || 'Quake III Arena';
	document.title = `${state.hostname || 'Party'} – ${state.map}`;
	$('map').textContent = state.map || '–';
	$('gametype').textContent = state.gametype ? `Map · ${state.gametype}` : 'Map';
	$('said').hidden = !state.said;
	$('said').textContent = state.said || '';
	$('next').textContent = state.next || '–';
	$('limit').textContent = state.fraglimit ? `· first to ${state.fraglimit}` : '';
	timeLeft = state.timeLeft;
	fetchedAt = Date.now();
	if (state.ended) {
		$('clock-label').textContent = 'Map over';
		$('clock').textContent = 'Next up';
		$('clock').classList.remove('soon');
		timeLeft = null;
	} else if (timeLeft === null) {
		$('clock-label').textContent = 'Time left';
		$('clock').textContent = '–';
	} else {
		$('clock-label').textContent = 'Time left';
		clock();
	}
	const scores = state.players.slice(0, 12).map((p) => item([[p.name, 'name'], [String(p.score), 'score']]));
	if (!scores.length) scores.push(item([['Nobody is playing yet. Scan the code to join!', 'name']]));
	$('scores').replaceChildren(...scores);
	const newest = state.kills[0] ? String(state.kills[0].id) : '';
	$('kills').replaceChildren(...state.kills.map((k, i) => item(k.killer && k.killer !== k.victim
		? [[k.killer, 'killer name'], [`  ${k.weapon}  `, 'weapon'], [k.victim, 'victim name']]
		: [[k.victim, 'victim name'], [`  ${k.weapon}`, 'weapon'], [k.killer ? '  (self)' : '', 'victim']],
	i === 0 && newest !== lastKill && lastKill !== '' ? 'new' : '')));
	lastKill = newest || lastKill;
}

async function refresh() {
	try {
		const response = await fetch('api/state', { cache: 'no-store' });
		const state = await response.json();
		if (!response.ok) throw new Error(state.error || `HTTP ${response.status}`);
		render(state);
		$('message').textContent = '';
	} catch (e) {
		$('message').textContent = `The game server is not answering (${e.message}).`;
	}
	setTimeout(refresh, 2000);
}

setInterval(clock, 1000);
refresh();
