// A small QR code encoder: byte mode, error correction level M, versions 1 to
// 9 (up to 180 bytes, plenty for an address). It follows ISO/IEC 18004 the way
// Project Nayuki's QR Code generator explains it.
// Returns the modules as rows of booleans, true for dark.

// Error correction codewords per block, and number of blocks, for level M.
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5];

function rawModules(version) {
	let result = (16 * version + 128) * version + 64;
	if (version >= 2) {
		const align = Math.floor(version / 7) + 2;
		result -= (25 * align - 10) * align - 55;
		if (version >= 7) result -= 36;
	}
	return result;
}

const dataCodewords = (version) => Math.floor(rawModules(version) / 8) - ECC_PER_BLOCK[version] * BLOCKS[version];

// Multiplication in GF(2^8) modulo x^8 + x^4 + x^3 + x^2 + 1.
function multiply(x, y) {
	let z = 0;
	for (let i = 7; i >= 0; i--) {
		z = (z << 1) ^ ((z >>> 7) * 0x11d);
		z ^= ((y >>> i) & 1) * x;
	}
	return z;
}

function divisor(degree) {
	const result = new Array(degree).fill(0);
	result[degree - 1] = 1;
	let root = 1;
	for (let i = 0; i < degree; i++) {
		for (let j = 0; j < degree; j++) {
			result[j] = multiply(result[j], root);
			if (j + 1 < degree) result[j] ^= result[j + 1];
		}
		root = multiply(root, 0x02);
	}
	return result;
}

function remainder(data, div) {
	const result = div.map(() => 0);
	for (const b of data) {
		const factor = b ^ result.shift();
		result.push(0);
		div.forEach((coefficient, i) => { result[i] ^= multiply(coefficient, factor); });
	}
	return result;
}

function alignmentPositions(version, size) {
	if (version === 1) return [];
	const count = Math.floor(version / 7) + 2;
	const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
	const result = [6];
	for (let pos = size - 7; result.length < count; pos -= step) result.splice(1, 0, pos);
	return result;
}

export function qrcode(text) {
	const bytes = [...new TextEncoder().encode(text)];
	// Mode (4 bits) and length (8 bits) come before the data.
	const version = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((v) => 12 + bytes.length * 8 <= dataCodewords(v) * 8);
	if (!version) throw new Error('Too long for a QR code here.');
	const size = version * 4 + 17;
	const capacity = dataCodewords(version) * 8;

	// The data bits: byte mode, length, the bytes, a terminator, then padding.
	const bits = [];
	const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
	put(0b0100, 4);
	put(bytes.length, 8);
	for (const b of bytes) put(b, 8);
	put(0, Math.min(4, capacity - bits.length));
	put(0, (8 - bits.length % 8) % 8);
	for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
	const data = [];
	for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));

	// Split into blocks, add each block's error correction, and interleave.
	const blocks = BLOCKS[version];
	const eccLength = ECC_PER_BLOCK[version];
	const raw = Math.floor(rawModules(version) / 8);
	const shortBlocks = blocks - raw % blocks;
	const shortLength = Math.floor(raw / blocks);
	const div = divisor(eccLength);
	const parts = [];
	for (let i = 0, k = 0; i < blocks; i++) {
		const part = data.slice(k, k + shortLength - eccLength + (i < shortBlocks ? 0 : 1));
		k += part.length;
		const ecc = remainder(part, div);
		if (i < shortBlocks) part.push(0);
		parts.push(part.concat(ecc));
	}
	const codewords = [];
	for (let i = 0; i < parts[0].length; i++) {
		parts.forEach((part, j) => {
			if (i !== shortLength - eccLength || j >= shortBlocks) codewords.push(part[i]);
		});
	}

	// The fixed patterns.
	const modules = Array.from({ length: size }, () => new Array(size).fill(false));
	const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
	const set = (x, y, dark) => { modules[y][x] = dark; fixed[y][x] = true; };
	for (let i = 0; i < size; i++) {
		set(6, i, i % 2 === 0);
		set(i, 6, i % 2 === 0);
	}
	for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
		for (let dy = -4; dy <= 4; dy++) {
			for (let dx = -4; dx <= 4; dx++) {
				const x = cx + dx, y = cy + dy;
				const d = Math.max(Math.abs(dx), Math.abs(dy));
				if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
			}
		}
	}
	const align = alignmentPositions(version, size);
	align.forEach((ax, i) => align.forEach((ay, j) => {
		if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) return;
		for (let dy = -2; dy <= 2; dy++) {
			for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
		}
	}));
	const formatBits = (mask) => {
		const value = (0b00 << 3) | mask; // level M is 00
		let rem = value;
		for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
		const f = ((value << 10) | rem) ^ 0x5412;
		const bit = (i) => ((f >>> i) & 1) === 1;
		for (let i = 0; i <= 5; i++) set(8, i, bit(i));
		set(8, 7, bit(6));
		set(8, 8, bit(7));
		set(7, 8, bit(8));
		for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
		for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
		for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
		set(8, size - 8, true);
	};
	formatBits(0);
	if (version >= 7) {
		let rem = version;
		for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
		const v = (version << 12) | rem;
		for (let i = 0; i < 18; i++) {
			const dark = ((v >>> i) & 1) === 1;
			const a = size - 11 + i % 3, b = Math.floor(i / 3);
			set(a, b, dark);
			set(b, a, dark);
		}
	}

	// The codewords, in two-module columns zigzagging up and down from the right.
	let i = 0;
	for (let right = size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5;
		for (let vert = 0; vert < size; vert++) {
			for (let j = 0; j < 2; j++) {
				const x = right - j;
				const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
				if (!fixed[y][x] && i < codewords.length * 8) {
					modules[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
					i++;
				}
			}
		}
	}

	// Try the eight masks and keep the one that scores best.
	const MASKS = [
		(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
		(x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
		(x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0, (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
	];
	const applyMask = (mask) => {
		for (let y = 0; y < size; y++) {
			for (let x = 0; x < size; x++) {
				if (!fixed[y][x] && MASKS[mask](x, y)) modules[y][x] = !modules[y][x];
			}
		}
	};
	let best = 0, lowest = Infinity;
	for (let mask = 0; mask < 8; mask++) {
		applyMask(mask);
		formatBits(mask);
		const p = penalty(modules);
		if (p < lowest) { lowest = p; best = mask; }
		applyMask(mask);
	}
	applyMask(best);
	formatBits(best);
	return modules;
}

// The standard's penalty score: long runs, 2x2 blocks, finder-like patterns,
// and an unbalanced share of dark modules.
function penalty(modules) {
	const size = modules.length;
	let score = 0;
	const lines = [];
	for (let i = 0; i < size; i++) {
		lines.push(modules[i]);
		lines.push(modules.map((row) => row[i]));
	}
	const finder = [true, false, true, true, true, false, true];
	for (const line of lines) {
		for (let x = 0, run = 1; x < size; x++) {
			if (x + 1 < size && line[x + 1] === line[x]) {
				run++;
			} else {
				if (run >= 5) score += run - 2;
				run = 1;
			}
		}
		for (let x = 0; x + 7 <= size; x++) {
			if (!finder.every((dark, k) => line[x + k] === dark)) continue;
			const lightBefore = [1, 2, 3, 4].every((k) => x - k < 0 || !line[x - k]);
			const lightAfter = [0, 1, 2, 3].every((k) => x + 7 + k >= size || !line[x + 7 + k]);
			if (lightBefore || lightAfter) score += 40;
		}
	}
	let dark = 0;
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			if (modules[y][x]) dark++;
			if (x + 1 < size && y + 1 < size && modules[y][x] === modules[y][x + 1] &&
				modules[y][x] === modules[y + 1][x] && modules[y][x] === modules[y + 1][x + 1]) score += 3;
		}
	}
	const total = size * size;
	score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
	return score;
}

// Draws the code as an SVG element, with the quiet zone the standard asks for.
export function qrSvg(text) {
	const modules = qrcode(text);
	const size = modules.length + 8;
	const ns = 'http://www.w3.org/2000/svg';
	const svg = document.createElementNS(ns, 'svg');
	svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
	svg.setAttribute('shape-rendering', 'crispEdges');
	const background = document.createElementNS(ns, 'rect');
	background.setAttribute('width', size);
	background.setAttribute('height', size);
	background.setAttribute('fill', '#fff');
	const path = document.createElementNS(ns, 'path');
	let d = '';
	modules.forEach((row, y) => row.forEach((dark, x) => { if (dark) d += `M${x + 4} ${y + 4}h1v1h-1z`; }));
	path.setAttribute('d', d);
	path.setAttribute('fill', '#000');
	svg.append(background, path);
	return svg;
}
