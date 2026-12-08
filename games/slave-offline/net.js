/* SLAVE ห้องทาท — serverless transport.
 *
 * host:  ntfy.sh topic  slv7-<token>-h   (receives join / answer / ice from guests)
 *        per-guest topic slv7-<token>-g<guestId> (sends offer / ice)
 * guest: subscribes to its own topic, publishes join to the host topic.
 *
 * WebRTC data channel carries the game protocol (JSON strings).
 * The Godot side only sees abstract events: status / peer_open / peer_closed / message / join.
 */
(function (global) {
	'use strict';

	const NTFY = 'https://ntfy.sh';
	const SERVERS = [
		'https://ntfy.sh',
		'https://ntfy.envs.net',
		'https://ntfy.adminforge.de',
	];
	const PREFIX = 'slv7';
	const CHUNK_CHARS = 2600;
	const ALPHA = 'abcdefghijkmnpqrstuvwxyz23456789';

	const S = {
		cb: null,
		mode: null,
		token: '',
		guestId: '',
		server: NTFY,
		serverIndex: 0,
		peers: new Map(),
		guest: null,
		streams: [],
		seen: new Set(),
		chunks: new Map(),
		stopped: false,
		ready: false,
	};

	function rand(n, alphabet) {
		const A = alphabet || ALPHA;
		let out = '';
		const buf = new Uint32Array(n);
		if (global.crypto && global.crypto.getRandomValues) {
			global.crypto.getRandomValues(buf);
			for (let i = 0; i < n; i++) out += A[buf[i] % A.length];
		} else {
			for (let i = 0; i < n; i++) out += A[Math.floor(Math.random() * A.length)];
		}
		return out;
	}

	function emit(type, obj) {
		try {
			if (S.cb) S.cb(type, JSON.stringify(obj || {}));
		} catch (e) {
			console.error('[slave-net] emit failed', e);
		}
	}

	function log() {
		try {
			console.log.apply(console, ['[slave-net]'].concat(Array.from(arguments)));
		} catch (e) { /* ignore */ }
	}

	function sleep(ms) {
		return new Promise((r) => setTimeout(r, ms));
	}

	function iceServers() {
		const local = /(?:\?|&)ice=local(?:&|$)/.test(global.location.search);
		if (local) return [];
		return [
			{ urls: 'stun:stun.l.google.com:19302' },
			{ urls: 'stun:stun1.l.google.com:19302' },
			{ urls: 'stun:stun.cloudflare.com:3478' },
		];
	}

	// ------------------------------------------------------------- signalling

	function topicHost() {
		return PREFIX + '-' + S.token.toLowerCase() + '-h';
	}

	function topicGuest(id) {
		return PREFIX + '-' + S.token.toLowerCase() + '-g' + id;
	}

	async function probeServer(server) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), 7000);
		try {
			const res = await fetch(server + '/slv-probe-' + rand(10), {
				method: 'POST',
				body: 'probe',
				signal: ctrl.signal,
			});
			return res.ok;
		} catch (e) {
			return false;
		} finally {
			clearTimeout(timer);
		}
	}

	async function pickServer() {
		return new Promise((resolve) => {
			let done = false;
			const finish = (idx) => {
				if (done) return;
				done = true;
				resolve(idx);
			};
			let pending = SERVERS.length;
			SERVERS.forEach((server, i) => {
				probeServer(server).then((ok) => {
					if (ok) {
						finish(i);
						return;
					}
					pending -= 1;
					if (pending === 0) finish(0);
				});
			});
			setTimeout(() => finish(0), 6500);
		});
	}

	function handleRaw(topic, text, handler) {
		let obj;
		try {
			obj = JSON.parse(text);
		} catch (e) {
			return;
		}
		if (obj && obj.__c) {
			const key = topic + ':' + obj.id;
			let ent = S.chunks.get(key);
			if (!ent) {
				ent = { n: obj.n, parts: new Array(obj.n) };
				S.chunks.set(key, ent);
			}
			ent.parts[obj.i] = obj.d;
			let got = 0;
			for (let i = 0; i < ent.parts.length; i++) if (typeof ent.parts[i] === 'string') got++;
			if (got === ent.n) {
				S.chunks.delete(key);
				handleRaw(topic, ent.parts.join(''), handler);
			}
			return;
		}
		try {
			handler(obj, topic);
		} catch (e) {
			console.error('[slave-net] handler error', e);
		}
	}

	function subscribe(topic, handler) {
		const ctrl = new AbortController();
		S.streams.push(ctrl);
		const state = { stop: false };
		(async () => {
			while (!state.stop) {
				try {
					const res = await fetch(S.server + '/' + topic + '/json?since=all&poll=0', { signal: ctrl.signal });
					if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
					const reader = res.body.getReader();
					const dec = new TextDecoder();
					let buf = '';
					for (;;) {
						const r = await reader.read();
						if (r.done) break;
						buf += dec.decode(r.value, { stream: true });
						let idx;
						while ((idx = buf.indexOf('\n')) >= 0) {
							const line = buf.slice(0, idx).trim();
							buf = buf.slice(idx + 1);
							if (!line) continue;
							let m;
							try { m = JSON.parse(line); } catch (e) { continue; }
							if (m.event !== 'message' || !m.message) continue;
							if (m.id && S.seen.has(m.id)) continue;
							if (m.id) {
								S.seen.add(m.id);
								if (S.seen.size > 800) S.seen.clear();
							}
							handleRaw(topic, m.message, handler);
						}
					}
				} catch (e) {
					if (state.stop) break;
					log('stream error', topic, e && e.message);
				}
				if (state.stop) break;
				await sleep(1500);
			}
		})();
		return () => {
			state.stop = true;
			try { ctrl.abort(); } catch (e) { /* ignore */ }
		};
	}

	async function publish(topic, obj) {
		const text = JSON.stringify(obj);
		const chars = Array.from(text);
		const parts = [];
		for (let i = 0; i < chars.length; i += CHUNK_CHARS) {
			parts.push(chars.slice(i, i + CHUNK_CHARS).join(''));
		}
		if (parts.length <= 1) {
			await postRaw(topic, text);
			return;
		}
		const id = rand(10);
		for (let i = 0; i < parts.length; i++) {
			await postRaw(topic, JSON.stringify({ __c: 1, id: id, i: i, n: parts.length, d: parts[i] }));
		}
	}

	async function postRaw(topic, body) {
		try {
			const res = await fetch(S.server + '/' + topic, { method: 'POST', body: body });
			if (!res.ok) throw new Error('HTTP ' + res.status);
		} catch (e) {
			log('publish failed', topic, e && e.message);
			emit('error', { text: 'ส่งสัญญาณผ่าน ntfy.sh ไม่สำเร็จ — ตรวจอินเทอร์เน็ต' });
		}
	}

	// ------------------------------------------------------------------ peers

	function peerLabel(peer) {
		return peer.id;
	}

	function wireDC(peer, dc) {
		peer.dc = dc;
		dc.onopen = () => {
			peer.ready = true;
			peer.openedAt = Date.now();
			emit('peer_open', { peer: peerLabel(peer) });
		};
		dc.onclose = () => {
			peer.ready = false;
			emit('peer_closed', { peer: peerLabel(peer) });
		};
		dc.onerror = (e) => {
			log('dc error', peerLabel(peer), e && e.message);
		};
		dc.onmessage = (ev) => {
			let data;
			try {
				data = JSON.parse(ev.data);
			} catch (e) {
				return;
			}
			emit('message', { peer: peerLabel(peer), data: data });
		};
	}

	function queueIce(peer, cand) {
		if (!cand) return;
		if (!peer.remoteSet) {
			peer.queue.push(cand);
			return;
		}
		addIce(peer, cand);
	}

	function flushIce(peer) {
		const q = peer.queue.splice(0);
		for (const c of q) addIce(peer, c);
	}

	function addIce(peer, cand) {
		try {
			peer.pc.addIceCandidate(new RTCIceCandidate(cand));
		} catch (e) {
			log('addIce failed', e && e.message);
		}
	}

	function connectHostPeer(guestId) {
		if (S.peers.has(guestId)) return;
		const pc = new RTCPeerConnection({ iceServers: iceServers() });
		const peer = { id: guestId, pc: pc, dc: null, queue: [], remoteSet: false, ready: false };
		S.peers.set(guestId, peer);

		pc.onicecandidate = (e) => {
			if (e.candidate) {
				publish(topicGuest(guestId), { t: 'ice', id: guestId, c: e.candidate.toJSON(), from: 'host' });
			}
		};
		pc.onconnectionstatechange = () => {
			if (pc.connectionState === 'failed') {
				emit('error', { text: 'การเชื่อมต่อ WebRTC ล้มเหลว (NAT/ไฟร์วอลล์)' });
			}
		};
		const dc = pc.createDataChannel('game', { ordered: true });
		wireDC(peer, dc);

		(async () => {
			try {
				const offer = await pc.createOffer();
				await pc.setLocalDescription(offer);
				await publish(topicGuest(guestId), { t: 'offer', id: guestId, sdp: pc.localDescription });
				log('offer sent to', guestId);
			} catch (e) {
				emit('error', { text: 'สร้าง offer ไม่สำเร็จ' });
			}
		})();

		setTimeout(() => {
			if (!peer.ready && S.peers.has(guestId)) {
				emit('peer_timeout', { peer: guestId });
			}
		}, 30000);
	}

	function hostInbox(msg) {
		if (!msg || !msg.t) return;
		if (msg.t === 'join' && msg.id) {
			emit('join', { peer: msg.id, name: msg.name || '', avatar: msg.avatar || '' });
			connectHostPeer(msg.id);
			return;
		}
		if (msg.t === 'answer' && msg.id && S.peers.has(msg.id)) {
			const peer = S.peers.get(msg.id);
			peer.pc
				.setRemoteDescription(new RTCSessionDescription(msg.sdp))
				.then(() => {
					peer.remoteSet = true;
					flushIce(peer);
				})
				.catch((e) => log('setRemote(answer) failed', e && e.message));
			return;
		}
		if (msg.t === 'ice' && msg.id && S.peers.has(msg.id)) {
			queueIce(S.peers.get(msg.id), msg.c);
			return;
		}
		if (msg.t === 'bye' && msg.id && S.peers.has(msg.id)) {
			closePeer(msg.id);
		}
	}

	function startHost() {
		stop();
		S.mode = 'host';
		S.token = rand(8).toUpperCase();
		global.__slaveRoom = S.token;
		emit('status', { state: 'waiting', text: 'กำลังเลือกเซิร์ฟเวอร์…', token: S.token });
		(async () => {
			const idx = await pickServer();
			if (S.mode !== 'host') return;
			S.serverIndex = idx;
			S.server = SERVERS[idx];
			subscribe(topicHost(), hostInbox);
			S.ready = true;
			emit('status', { state: 'waiting', text: 'รอผู้เล่นเข้าห้อง', token: S.token, server: S.server });
			emit('ready', { server: S.server, index: idx });
			log('hosting', S.token, 'on', S.server);
		})();
		return S.token;
	}

	function guestInbox(msg) {
		if (!msg || !msg.t) return;
		if (msg.t === 'offer' && msg.sdp) {
			acceptOffer(msg);
			return;
		}
		if (msg.t === 'ice' && S.guest) {
			queueIce(S.guest, msg.c);
			return;
		}
		if (msg.t === 'bye') {
			emit('status', { state: 'closed', text: 'host ปิดห้องแล้ว' });
		}
	}

	async function acceptOffer(msg) {
		if (S.guest) {
			try { S.guest.pc.close(); } catch (e) { /* ignore */ }
		}
		const pc = new RTCPeerConnection({ iceServers: iceServers() });
		const peer = { id: 'host', pc: pc, dc: null, queue: [], remoteSet: false, ready: false };
		S.guest = peer;
		pc.onicecandidate = (e) => {
			if (e.candidate) {
				publish(topicHost(), { t: 'ice', id: S.guestId, c: e.candidate.toJSON() });
			}
		};
		pc.ondatachannel = (ev) => wireDC(peer, ev.channel);
		pc.onconnectionstatechange = () => {
			if (pc.connectionState === 'failed') {
				emit('error', { text: 'การเชื่อมต่อ WebRTC ล้มเหลว (NAT/ไฟร์วอลล์)' });
			}
		};
		try {
			await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
			peer.remoteSet = true;
			flushIce(peer);
			const answer = await pc.createAnswer();
			await pc.setLocalDescription(answer);
			await publish(topicHost(), { t: 'answer', id: S.guestId, sdp: pc.localDescription });
			emit('status', { state: 'connecting', text: 'เจอ host แล้ว กำลังต่อ…' });
		} catch (e) {
			log('accept offer failed', e && e.message);
			emit('error', { text: 'เชื่อมต่อกับ host ไม่สำเร็จ' });
		}
		setTimeout(() => {
			if (S.guest && !S.guest.ready) {
				emit('peer_timeout', { peer: 'host' });
			}
		}, 30000);
	}

	function startGuest(token, name, avatar, serverIndex) {
		stop();
		S.mode = 'guest';
		S.token = String(token || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
		if (S.token.length < 4) {
			emit('status', { state: 'error', text: 'รหัสห้องไม่ถูกต้อง' });
			return '';
		}
		S.guestId = rand(10);
		emit('status', { state: 'connecting', text: 'กำลังเลือกเซิร์ฟเวอร์…' });
		(async () => {
			let idx = -1;
			if (typeof serverIndex === 'number' && serverIndex >= 0 && serverIndex < SERVERS.length) {
				idx = serverIndex;
			} else {
				idx = await pickServer();
			}
			if (S.mode !== 'guest') return;
			S.serverIndex = idx;
			S.server = SERVERS[idx];
			subscribe(topicGuest(S.guestId), guestInbox);
			publish(topicHost(), { t: 'join', id: S.guestId, name: name || '', avatar: avatar || '' });
			emit('status', { state: 'connecting', text: 'กำลังตามหา host…', server: S.server });
			log('joining', S.token, 'as', S.guestId, 'on', S.server);
		})();
		return S.guestId;
	}

	function closePeer(id) {
		const peer = S.peers.get(id);
		if (!peer) return;
		try { peer.pc.close(); } catch (e) { /* ignore */ }
		S.peers.delete(id);
	}

	function stop() {
		S.stopped = true;
		try {
			for (const ctrl of S.streams) ctrl.abort();
		} catch (e) { /* ignore */ }
		S.streams = [];
		for (const peer of S.peers.values()) {
			try { peer.pc.close(); } catch (e) { /* ignore */ }
		}
		S.peers.clear();
		if (S.guest) {
			try { S.guest.pc.close(); } catch (e) { /* ignore */ }
			S.guest = null;
		}
		S.mode = null;
		S.ready = false;
		S.serverIndex = 0;
		S.server = NTFY;
		S.seen.clear();
		S.chunks.clear();
		S.stopped = false;
	}

	// -------------------------------------------------------------- data channel

	function send(peerId, json) {
		if (S.mode === 'guest') {
			const dc = S.guest && S.guest.dc;
			if (dc && dc.readyState === 'open') dc.send(json);
			return;
		}
		const peer = S.peers.get(String(peerId));
		if (peer && peer.dc && peer.dc.readyState === 'open') peer.dc.send(json);
	}

	function broadcast(json) {
		if (S.mode === 'guest') {
			send('host', json);
			return;
		}
		for (const peer of S.peers.values()) {
			if (peer.dc && peer.dc.readyState === 'open') {
				try { peer.dc.send(json); } catch (e) { /* ignore */ }
			}
		}
	}

	// --------------------------------------------------------------------- misc

	function makeQR(url) {
		try {
			const qr = qrcode(0, 'M');
			qr.addData(url);
			qr.make();
			const n = qr.getModuleCount();
			const cell = Math.max(3, Math.floor(620 / (n + 8)));
			const margin = 4;
			const size = (n + margin * 2) * cell;
			const canvas = document.createElement('canvas');
			canvas.width = size;
			canvas.height = size;
			const ctx = canvas.getContext('2d');
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, size, size);
			ctx.fillStyle = '#0a101c';
			for (let r = 0; r < n; r++) {
				for (let c = 0; c < n; c++) {
					if (qr.isDark(r, c)) {
						ctx.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
					}
				}
			}
			emit('qr', { data: canvas.toDataURL('image/png').split(',')[1] });
			return '1';
		} catch (e) {
			log('qr failed', e && e.message);
			emit('error', { text: 'สร้าง QR ไม่สำเร็จ' });
			return '0';
		}
	}

	function shareUrl(token) {
		const u = new URL(global.location.href);
		u.search = '';
		u.hash = '';
		return u.toString() + '?room=' + encodeURIComponent(token || S.token) + '&s=' + S.serverIndex;
	}

	function launchRoom() {
		try {
			const p = new URLSearchParams(global.location.search);
			return (p.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
		} catch (e) {
			return '';
		}
	}

	function launchServer() {
		try {
			const p = new URLSearchParams(global.location.search);
			const raw = p.get('s');
			if (raw === null) return -1;
			const n = parseInt(raw, 10);
			return Number.isFinite(n) ? n : -1;
		} catch (e) {
			return -1;
		}
	}

	function param(name) {
		try {
			const p = new URLSearchParams(global.location.search);
			return p.get(name) || '';
		} catch (e) {
			return '';
		}
	}

	function copyText(text) {
		try {
			if (navigator.clipboard && navigator.clipboard.writeText) {
				navigator.clipboard.writeText(text);
				return '1';
			}
		} catch (e) { /* ignore */ }
		try {
			const ta = document.createElement('textarea');
			ta.value = text;
			ta.style.position = 'fixed';
			ta.style.opacity = '0';
			document.body.appendChild(ta);
			ta.select();
			document.execCommand('copy');
			document.body.removeChild(ta);
			return '1';
		} catch (e) {
			return '0';
		}
	}

	function shareLink(token) {
		const url = shareUrl(token);
		try {
			if (navigator.share) {
				navigator.share({ title: 'SLAVE ห้องทาส', text: 'เข้าห้อง ' + token, url: url });
				return url;
			}
		} catch (e) { /* ignore */ }
		return url;
	}

	function setCallback(cb) {
		S.cb = cb;
	}

	function version() {
		return '1';
	}

	global.SlaveNet = {
		setCallback: setCallback,
		startHost: startHost,
		startGuest: startGuest,
		send: send,
		broadcast: broadcast,
		makeQR: makeQR,
		shareUrl: shareUrl,
		shareLink: shareLink,
		launchRoom: launchRoom,
		launchServer: launchServer,
		param: param,
		copyText: copyText,
		stop: stop,
		version: version,
		state: function () {
			return JSON.stringify({ mode: S.mode, token: S.token, server: S.server, peers: S.peers.size, ready: !!S.ready });
		},
	};
})(window);
