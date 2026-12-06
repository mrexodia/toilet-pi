import { lookup as systemLookup } from "node:dns";
import { performance } from "node:perf_hooks";
import WebSocket from "ws";

const CONNECT_TIMEOUT_MS = 15_000;
const PEER_MAX_AGE_MS = 5 * 60_000;

/** @typedef {{ protocol: string, port: string, hostname: string, address: string, family: number, verifiedAt: number }} Peer */

/**
 * One factory per runner (extension or optchat). No resources are opened until it is called.
 * Keep normal DNS/TLS behavior, with a bounded fallback to a recently live peer.
 * @param {{ log: (text: string) => void, lookup?: import('node:net').LookupFunction,
 *   now?: () => number, connectTimeoutMs?: number }} options Dependency overrides support offline tests.
 * @returns {(url: string) => WebSocket}
 */
export function createRunnerSocketFactory(options) {
	const resolve = options.lookup ?? systemLookup;
	const now = options.now ?? (() => performance.now());
	/** @type {Peer | undefined} */
	let lastPeer;

	/** @returns {import('node:net').LookupFunction} */
	const lookupFor = (protocol, port) => (hostname, lookupOptions, callback) => {
		resolve(hostname, lookupOptions, (error, address, family) => {
			if (!error) {
				callback(null, address, family);
				return;
			}
			const peer = lastPeer;
			const requestedFamily = lookupOptions.family === "IPv4" ? 4 : lookupOptions.family === "IPv6" ? 6 : lookupOptions.family;
			const sameTarget = Boolean(
				peer &&
				peer.hostname === hostname &&
				peer.protocol === protocol &&
				peer.port === port,
			);
			// Never mask NXDOMAIN, borrow another host/protocol/port's address, or retain an offline peer indefinitely.
			if (error.code === "ENOTFOUND" && sameTarget) lastPeer = undefined;
			if (error.code !== "EAI_AGAIN" || !sameTarget ||
				now() - peer.verifiedAt >= PEER_MAX_AGE_MS ||
				(requestedFamily && requestedFamily !== peer.family)) {
				callback(error, address, family);
				return;
			}
			options.log(`temporary DNS failure for ${hostname}; trying recently connected address (last live ${Math.round((now() - peer.verifiedAt) / 1000)}s ago)`);
			if (lookupOptions.all) callback(null, [{ address: peer.address, family: peer.family }]);
			else callback(null, peer.address, peer.family);
		});
	};

	return (url) => {
		const parsedUrl = new URL(url);
		const hostname = parsedUrl.hostname;
		const protocol = parsedUrl.protocol;
		const port = parsedUrl.port || (protocol === "wss:" ? "443" : "80");
		// Only replace DNS lookup: the URL hostname, Host header, SNI and certificate verification stay intact.
		const ws = new WebSocket(url, { lookup: lookupFor(protocol, port) });
		/** @type {Peer | undefined} */
		let peer;
		ws.once("upgrade", (response) => {
			const socket = response.socket;
			if (socket.remoteAddress && socket.remoteFamily) {
				peer = {
					protocol,
					port,
					hostname,
					address: socket.remoteAddress,
					family: socket.remoteFamily === "IPv6" ? 6 : 4,
					verifiedAt: now(),
				};
			}
		});
		const rememberLivePeer = () => {
			if (peer) lastPeer = { ...peer, verifiedAt: now() };
		};
		// A healthy long-lived connection keeps the fallback useful even hours after its original DNS lookup.
		ws.once("open", rememberLivePeer);
		ws.on("pong", rememberLivePeer);

		// An absolute deadline also covers stuck DNS/TCP/TLS, not just inactivity after TCP connects.
		const timeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
		const deadline = setTimeout(() => {
			if (ws.readyState !== WebSocket.CONNECTING) return;
			options.log(`connection attempt timed out after ${timeoutMs}ms; reconnecting`);
			ws.terminate();
		}, timeoutMs);
		ws.once("open", () => clearTimeout(deadline));
		ws.once("close", () => clearTimeout(deadline));
		return ws;
	};
}

/**
 * Shared runner WebSocket lifecycle: generation-guarded async connect,
 * 25s/10s ping-pong heartbeat, jittered exponential reconnect backoff, and safe JSON send.
 */
export function createRunnerConnection(options) {
	const pingMs = options.pingMs ?? 25_000;
	const pongMs = options.pongMs ?? 10_000;
	const maxReconnectMs = options.maxReconnectMs ?? 30_000;
	const uptimeResetMs = options.uptimeResetMs ?? 30_000;
	const unrefTimers = options.unrefTimers === true;
	const log = options.log ?? (() => {});
	const makeSocket = options.createSocket ?? createRunnerSocketFactory({ log: (text) => log(`WebSocket ${text}`) });

	/** @type {WebSocket | null} */
	let ws = null;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let reconnectTimer = null;
	/** @type {ReturnType<typeof setInterval> | null} */
	let heartbeatTimer = null;
	/** @type {ReturnType<typeof setTimeout> | null} */
	let pongTimeout = null;
	let generation = 0;
	let reconnectAttempt = 0;
	let connectedAt = 0;
	let lastPongAt = 0;

	const maybeUnref = (timer) => {
		if (unrefTimers) timer?.unref?.();
		return timer;
	};

	function clearHeartbeat() {
		if (heartbeatTimer) {
			clearInterval(heartbeatTimer);
			heartbeatTimer = null;
		}
		if (pongTimeout) {
			clearTimeout(pongTimeout);
			pongTimeout = null;
		}
	}

	function clearReconnectTimer() {
		if (reconnectTimer) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
	}

	function startHeartbeat(socket) {
		clearHeartbeat();
		socket.on("pong", () => {
			if (ws !== socket) return;
			lastPongAt = Date.now();
			if (pongTimeout) {
				clearTimeout(pongTimeout);
				pongTimeout = null;
			}
		});
		heartbeatTimer = maybeUnref(setInterval(() => {
			if (ws !== socket || socket.readyState !== WebSocket.OPEN) {
				clearHeartbeat();
				return;
			}
			try {
				socket.ping();
				if (pongTimeout) clearTimeout(pongTimeout);
				pongTimeout = maybeUnref(setTimeout(() => {
					pongTimeout = null;
					if (ws !== socket) return;
					log("WebSocket heartbeat timed out; reconnecting");
					socket.terminate();
				}, pongMs));
			} catch (error) {
				log(`WebSocket ping failed; terminating socket: ${error instanceof Error ? error.message : String(error)}`);
				socket.terminate();
			}
		}, pingMs));
	}

	function scheduleReconnect(explicitDelayMs = null) {
		if (reconnectTimer || (options.canConnect && !options.canConnect())) return;
		const base =
			typeof explicitDelayMs === "number" && Number.isFinite(explicitDelayMs) && explicitDelayMs > 0
				? explicitDelayMs
				: Math.min(maxReconnectMs, 1000 * 2 ** Math.min(reconnectAttempt, 5));
		const delayMs = Math.round(base * (0.8 + Math.random() * 0.4));
		options.onReconnectScheduled?.(delayMs);
		reconnectTimer = maybeUnref(setTimeout(() => {
			reconnectTimer = null;
			reconnectAttempt += 1;
			void connect().catch((error) => {
				options.onError?.(error, "reconnect");
				scheduleReconnect();
			});
		}, delayMs));
	}

	function disconnect(reason = "reset") {
		generation += 1;
		clearReconnectTimer();
		clearHeartbeat();
		const socket = ws;
		ws = null;
		connectedAt = 0;
		lastPongAt = 0;
		if (!socket) return;
		try {
			// Keep transport cleanup listeners (including the connection deadline) alive.
			socket.removeAllListeners("message");
			// Closing during the opening handshake emits an asynchronous error in ws.
			socket.on("error", () => {});
			socket.close(1000, reason);
		} catch {
			// Ignore.
		}
	}

	async function connect(force = false, forceReason = "reset") {
		if (options.canConnect && !options.canConnect()) return;
		if (force) disconnect(forceReason);
		if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

		const myGen = ++generation;
		const url = await options.getUrl();
		if (myGen !== generation || (options.canConnect && !options.canConnect())) return;
		if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

		if (!url) {
			const next = await options.onMissingUrl?.();
			if (myGen !== generation || (options.canConnect && !options.canConnect())) return;
			if (typeof next === "number" && next > 0) scheduleReconnect(next);
			else if (next === true) scheduleReconnect();
			return;
		}

		clearReconnectTimer();
		connectedAt = 0;
		lastPongAt = 0;
		options.onBeforeConnect?.({ attempt: reconnectAttempt, url });

		let socket;
		try {
			socket = makeSocket(url);
		} catch (error) {
			options.onError?.(error, "create");
			scheduleReconnect();
			return;
		}
		ws = socket;

		socket.on("open", () => {
			if (ws !== socket || (options.canConnect && !options.canConnect())) return;
			connectedAt = Date.now();
			startHeartbeat(socket);
			void Promise.resolve(options.onOpen?.(socket)).catch((error) => {
				options.onError?.(error, "open");
				try {
					socket.terminate();
				} catch {
					// Ignore.
				}
			});
		});

		socket.on("message", (data) => {
			if (ws !== socket || (options.canConnect && !options.canConnect())) return;
			let message;
			try {
				message = JSON.parse(String(data));
			} catch {
				return;
			}
			void Promise.resolve(options.onMessage?.(message, socket)).catch((error) => {
				options.onError?.(error, "message");
			});
		});

		socket.on("close", (code, reasonBuffer) => {
			if (ws !== socket) return;
			ws = null;
			clearHeartbeat();
			const lifetimeMs = connectedAt ? Date.now() - connectedAt : 0;
			const lastPongAgeMs = lastPongAt ? Date.now() - lastPongAt : null;
			connectedAt = 0;
			lastPongAt = 0;
			if (lifetimeMs >= uptimeResetMs) reconnectAttempt = 0;
			const reason = reasonBuffer ? reasonBuffer.toString() : "";
			const handleDecision = (decision) => {
				if (ws !== null || (options.canConnect && !options.canConnect())) return;
				if (decision === false) return;
				if (typeof decision === "number" && decision > 0) scheduleReconnect(decision);
				else scheduleReconnect();
			};
			try {
				const decision = options.onClose?.({ code, reason, lifetimeMs, lastPongAgeMs });
				if (decision && typeof decision.then === "function") {
					decision.then(handleDecision, (error) => options.onError?.(error, "close"));
				} else {
					handleDecision(decision);
				}
			} catch (error) {
				options.onError?.(error, "close");
			}
		});

		socket.on("error", (error) => {
			if (ws === socket) options.onError?.(error, "socket");
		});
	}

	function isOpen() {
		return ws?.readyState === WebSocket.OPEN;
	}

	function send(payload) {
		if (!isOpen()) return false;
		try {
			ws.send(JSON.stringify(payload));
			return true;
		} catch (error) {
			options.onSendError?.(error);
			try {
				ws.terminate();
			} catch {
				// Ignore.
			}
			return false;
		}
	}

	return {
		connect,
		disconnect,
		scheduleReconnect,
		send,
		isOpen,
		getSocket: () => ws,
		getAttempt: () => reconnectAttempt,
		resetAttempt: () => { reconnectAttempt = 0; },
	};
}
