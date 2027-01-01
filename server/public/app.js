import { createAskForm } from "./ask-form.js";
import { groupCollapsedHistory, openTurnStart } from "./history-grouping.js";
import { quoteSources, renderMarkdown, sanitizeForm } from "./markdown.js";
import { createModelPicker } from "./model-picker.js";

const MOBILE_MEDIA = window.matchMedia("(max-width: 900px)");

let ws = null;
let reconnectTimer = null;
let noticeTimer = null;
let hosts = [];
let currentView = "sessions";
let currentSessionGuid = null;
let currentSession = createEmptySession(null);
let selectedProjectContext = null;
let stickToBottom = true;
let isAuthenticated = false;
let authEpoch = 0;
let authRefreshSeq = 0;
let machineConnectToken = null;
let isMintingMachineConnectToken = false;
const SIGNED_IN_KEY = "toilet-pi-signed-in";
const OUTBOX_PREFIX = "toilet-pi-outbox:";
const DRAFT_PREFIX = "toilet-pi-draft:";
const HEARTBEAT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
const MIN_REPLY_TIMEOUT_MS = 8_000;
const MAX_REPLY_TIMEOUT_MS = 60_000;
let replyTimer = null;
let replyExpectedSince = 0;
let replyTimeoutMs = MIN_REPLY_TIMEOUT_MS;
let connectedServerId = null;
// Sent messages stay here (and in localStorage) until the agent confirms them.
let outbox = loadOutbox();
const LAUNCH_REQUEST_TIMEOUT_MS = 65_000;
const MAX_THINKING_STATE_ENTRIES = 500;
const MAX_EXPANDED_TOOL_KEYS = 500;
const pendingLaunchRequests = new Map();
const pendingControlActions = new Map();
const thinkingOpenStateByKey = new Map();
const collapsedThinkingSessions = new Set();
const expandedToolKeys = new Set();
let lastHistoryRenderKey = null;
let toolToggleVersion = 0;
// Cache only completed messages; discarded history can be garbage-collected.
const markdownByMessage = new WeakMap();
let scheduledSessionUiFrame = null;
let scheduledSessionUiTimer = null;
let scheduledSessionUiForceScroll = false;
let scheduledSessionUiHeader = false;
let scheduledSessionUiControls = false;
let lastSessionUiRefreshAt = 0;
const SESSION_UI_REFRESH_MIN_INTERVAL_MS = 50;
const HISTORY_RENDER_CHUNK = 200;
let historyRenderLimit = HISTORY_RENDER_CHUNK;
/** The one running request for messages the server no longer has. */
let earlierRequest = null;
/** Sessions whose subagents are listed. */
const openSubagentLists = new Set();
/** Questions by session and tool call, with what was filled in. */
const askForms = new Map();
let collapseLiveTurnDetails = loadStoredBoolean("toilet-pi-collapse-live-turn-details", false);

const bodyEl = document.body;
const sidebarSummaryEl = document.getElementById("sidebar-summary");
const sidebarScrimEl = document.getElementById("sidebar-scrim");
const connectionStatusEl = document.getElementById("connection-status");
const browserListEl = document.getElementById("browser-list");
const installationPanelEl = document.getElementById("installation-panel");
const installationBtnEl = document.getElementById("installation-btn");
const authModalScrimEl = document.getElementById("auth-modal-scrim");
const authFormEl = document.getElementById("auth-form");
const authFieldEl = authFormEl?.querySelector(".auth-field");
const authSubmitBtnEl = authFormEl?.querySelector('button[type="submit"]');
const authTokenInputEl = document.getElementById("auth-token-input");
const authCloseBtnEl = document.getElementById("auth-close-btn");
const authCancelBtnEl = document.getElementById("auth-cancel-btn");
const authForgetBtnEl = document.getElementById("auth-forget-btn");
const authConnectionStatusEl = document.getElementById("auth-connection-status");
const authConnectionDetailEl = document.getElementById("auth-connection-detail");
const installationModalScrimEl = document.getElementById("installation-modal-scrim");
const installationCloseBtnEl = document.getElementById("installation-close-btn");
const confirmModalScrimEl = document.getElementById("confirm-modal-scrim");
const confirmCloseBtnEl = document.getElementById("confirm-close-btn");
const confirmCancelBtnEl = document.getElementById("confirm-cancel-btn");
const confirmSubmitBtnEl = document.getElementById("confirm-submit-btn");
const confirmModalCopyEl = document.getElementById("confirm-modal-copy");
const viewSessionsBtnEl = document.getElementById("view-sessions-btn");
const viewProjectsBtnEl = document.getElementById("view-projects-btn");
const menuBtnEl = document.getElementById("menu-btn");
const sidebarCloseBtnEl = document.getElementById("sidebar-close");
const sessionTitleEl = document.getElementById("session-title");
const sessionSubtitleEl = document.getElementById("session-subtitle");
const sessionWorkingIndicatorEl = document.getElementById("session-working-indicator");
const headerMenuEl = document.getElementById("header-menu");
const toggleLiveTurnDetailsBtnEl = document.getElementById("toggle-live-turn-details-btn");
const newSessionBtnEl = document.getElementById("new-session-btn");
const killSessionBtnEl = document.getElementById("kill-session-btn");
const noticeBarEl = document.getElementById("notice-bar");
const messagesEl = document.getElementById("messages");
const messagesContentEl = document.getElementById("messages-content");
let messagesHistoryEl = document.getElementById("messages-history");
let messagesLiveEl = document.getElementById("messages-live");
let messagesEmptyStateEl = document.getElementById("messages-empty-state");
const messagesAskEl = document.getElementById("messages-ask");
const workingPlaceholderRowEl = document.getElementById("working-placeholder-row");
const workingPlaceholderLabelEl = document.getElementById("working-placeholder-label");
const workingPlaceholderMetaEl = document.getElementById("working-placeholder-meta");
const messageInputEl = document.getElementById("message-input");
const sendBtnEl = document.getElementById("send-btn");
const abortBtnEl = document.getElementById("abort-btn");
const sidebarEl = document.getElementById("sidebar");
const mainEl = document.getElementById("main");
const emptyActionBtnEl = document.getElementById("empty-action-btn");
const scrollBottomBtnEl = document.getElementById("scroll-bottom-btn");
const composerDockEl = document.getElementById("composer-dock");
const composerEl = document.getElementById("composer");
const composerUsageEl = document.getElementById("composer-usage");
const composerCostEl = document.getElementById("composer-cost");
const modelControlsEl = document.getElementById("model-controls");
const modelPickerRoot = document.getElementById("model-picker");
const modelPicker = modelPickerRoot ? createModelPicker({ root: modelPickerRoot, send,
	getSession: () => currentSession, notify: showNotice, label: document.getElementById("model-picker-label") }) : { receive() {}, sync() {} };

registerPwa();
updateLiveTurnDetailsToggleUi();
renderInstallation();
renderBrowserList();
renderSession({ forceScroll: true });
updateHeader();
updateControls();
updateViewButtons();
setConnection(false, true);
void initializeAuth();

async function initializeAuth() {
	const hashParams = new URLSearchParams(location.hash.startsWith("#") ? location.hash.slice(1) : location.hash);
	const tokenFromHash = hashParams.get("token")?.trim() || null;
	if (tokenFromHash) {
		history.replaceState(null, "", `${location.pathname}${location.search}`);
		const success = await loginWithAdminToken(tokenFromHash, { showNoticeOnSuccess: false });
		if (!success) showNotice("Admin token rejected", "error");
		return;
	}
	// Offline, trust the last known sign-in: connecting retries by itself and the server still decides.
	isAuthenticated = loadStoredBoolean(SIGNED_IN_KEY);
	setConnection(false, true);
	await refreshAuthState({ connectWhenAuthenticated: true, suppressNotice: true, keepCurrentOnError: true });
}

function loadStoredBoolean(key, fallback = false) {
	try {
		const raw = localStorage.getItem(key);
		if (raw == null) return fallback;
		return raw === "1";
	} catch {
		return fallback;
	}
}

function storeBoolean(key, value) {
	try {
		localStorage.setItem(key, value ? "1" : "0");
	} catch {
		// Ignore storage errors.
	}
}

function readStored(key) {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function writeStored(key, value) {
	try {
		if (value) localStorage.setItem(key, value);
		else localStorage.removeItem(key);
	} catch {
		// Storage can be full or blocked; the in-memory copy still works.
	}
}

function storedKeys(prefix) {
	try {
		return Object.keys(localStorage).filter((key) => key.startsWith(prefix));
	} catch {
		return [];
	}
}

function loadOutbox() {
	const items = [];
	for (const key of storedKeys(OUTBOX_PREFIX)) {
		try {
			const item = JSON.parse(readStored(key));
			if (item?.inputId && item.sessionGuid && item.text) items.push(item);
		} catch {
			// Ignore a damaged entry.
		}
	}
	return items.sort((a, b) => a.timestamp - b.timestamp);
}

function saveOutboxItem(item) {
	if (!outbox.includes(item)) outbox.push(item);
	writeStored(OUTBOX_PREFIX + item.inputId, JSON.stringify(item));
}

function removeOutboxItem(item) {
	outbox = outbox.filter((entry) => entry !== item);
	writeStored(OUTBOX_PREFIX + item.inputId, null);
}

function clearUnsentText() {
	for (const key of [...storedKeys(OUTBOX_PREFIX), ...storedKeys(DRAFT_PREFIX)]) writeStored(key, null);
	outbox = [];
}

function isOutboxProblem(item) {
	return ["lost", "failed", "unconfirmed"].includes(item.state);
}

function refreshOutboxUi() {
	renderBrowserList();
	scheduleSessionUiRefresh({ header: false, controls: false });
}

function transmit(item) {
	item.state = "sending";
	item.message = "";
	item.timestamp = Date.now();
	item.serverId = connectedServerId;
	// Store first: the page can be closed at any moment after this.
	saveOutboxItem(item);
	if (send({ type: "input", sessionGuid: item.sessionGuid, text: item.text, inputId: item.inputId })) {
		expectReply();
		return true;
	}
	return false;
}

function retryOutboxItem(item) {
	if (ws?.readyState !== WebSocket.OPEN) {
		showNotice("Not connected yet. Try again in a moment.", "error");
		return;
	}
	// The server never saw a lost message, so keeping its ID guarantees it cannot run twice.
	// Anything else was already recorded under the old ID and needs a new one to run again.
	if (item.state !== "lost") {
		removeOutboxItem(item);
		item = { ...item, inputId: createId() };
	}
	transmit(item);
	refreshOutboxUi();
}

function applyReceipt(receipt) {
	const item = outbox.find((entry) => entry.inputId === receipt?.inputId);
	if (!item) return;
	if (receipt.state === "delivered") {
		removeOutboxItem(item);
	} else {
		const hadProblem = isOutboxProblem(item);
		item.state = receipt.state;
		item.message = receipt.message || "";
		saveOutboxItem(item);
		if (!hadProblem && isOutboxProblem(item) && item.sessionGuid !== currentSessionGuid) {
			const session = findSessionSummary(item.sessionGuid);
			showNotice(`Message not confirmed: ${(session && getSessionDetailLabel(session)) || "another session"}`, "error");
		}
	}
	refreshOutboxUi();
}

function applyInputCheck({ serverId, receipts }) {
	connectedServerId = serverId;
	for (const receipt of Array.isArray(receipts) ? receipts : []) {
		if (receipt.state !== "unknown") {
			applyReceipt(receipt);
			continue;
		}
		const item = outbox.find((entry) => entry.inputId === receipt.inputId);
		if (!item || isOutboxProblem(item)) continue;
		const neverReceived = item.state === "sending" && item.serverId === serverId;
		applyReceipt({
			inputId: item.inputId,
			state: neverReceived ? "lost" : "unconfirmed",
			message: neverReceived
				? "The connection dropped before this message was sent."
				: "The server restarted before this message was confirmed. It may have arrived.",
		});
	}
}

function loadDraft(previousSessionGuid) {
	const draft = currentSessionGuid ? readStored(DRAFT_PREFIX + currentSessionGuid) : "";
	// Text typed before any session was open belongs to the first one opened.
	if (!draft && !previousSessionGuid && currentSessionGuid && messageInputEl.value) saveDraft();
	else messageInputEl.value = draft || "";
	updateComposerHeight();
}

function saveDraft() {
	if (currentSessionGuid) writeStored(DRAFT_PREFIX + currentSessionGuid, messageInputEl.value);
}

function updateLiveTurnDetailsToggleUi() {
	if (!toggleLiveTurnDetailsBtnEl) return;
	toggleLiveTurnDetailsBtnEl.textContent = collapseLiveTurnDetails
		? "Show live turn details"
		: "Collapse live turn details";
}

function getWebSocketUrl(token = null) {
	const url = new URL(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${getWebSocketPathname()}`);
	if (token) url.searchParams.set("token", token);
	return url.toString();
}

function getWebSocketPathname() {
	const publicPathname = normalizePublicPathname(location.pathname || "/");
	if (publicPathname === "/") return "/ws";
	return `${publicPathname.replace(/\/+$/, "")}/ws`;
}

function normalizePublicPathname(pathname) {
	if (!pathname || pathname === "/") return "/";
	if (pathname.endsWith("/ws")) return pathname.slice(0, -"/ws".length) || "/";
	if (pathname.endsWith("/index.html")) return pathname.slice(0, -"/index.html".length) || "/";
	return pathname;
}

function getConnectUrl() {
	return machineConnectToken ? getWebSocketUrl(machineConnectToken) : null;
}

function getAuthPath(pathname) {
	const publicPathname = normalizePublicPathname(location.pathname || "/");
	const suffix = pathname.startsWith("/") ? pathname : `/${pathname}`;
	if (publicPathname === "/") return suffix;
	return `${publicPathname.replace(/\/+$/, "")}${suffix}`;
}

function getServiceWorkerPath() {
	const publicPathname = normalizePublicPathname(location.pathname || "/");
	if (publicPathname === "/") return "/sw.js";
	return `${publicPathname.replace(/\/+$/, "")}/sw.js`;
}

async function requestJson(path, options = {}) {
	const response = await fetch(path, {
		signal: globalThis.AbortSignal?.timeout?.(CONNECT_TIMEOUT_MS),
		...options,
		credentials: "same-origin",
		headers: {
			Accept: "application/json",
			...(options.headers || {}),
		},
	});
	const text = await response.text();
	let payload = null;
	if (text) {
		try {
			payload = JSON.parse(text);
		} catch {
			payload = null;
		}
	}
	if (!response.ok) {
		throw new Error(payload?.message || `Request failed (${response.status})`);
	}
	return payload;
}

async function refreshAuthState({ connectWhenAuthenticated = false, suppressNotice = false, keepCurrentOnError = false } = {}) {
	const epoch = authEpoch;
	const seq = ++authRefreshSeq;
	let nextAuthenticated = isAuthenticated;
	try {
		const status = await requestJson(getAuthPath("/auth/status"), { method: "GET" });
		nextAuthenticated = !!status?.authenticated;
	} catch {
		if (!keepCurrentOnError) nextAuthenticated = false;
	}

	if (epoch !== authEpoch || seq !== authRefreshSeq) return isAuthenticated;
	isAuthenticated = nextAuthenticated;
	storeBoolean(SIGNED_IN_KEY, isAuthenticated);

	if (!isAuthenticated) {
		machineConnectToken = null;
		resetConnection("unauthenticated");
	}

	setConnection(ws?.readyState === WebSocket.OPEN, suppressNotice);
	if (isAuthenticated && connectWhenAuthenticated) connect();
	return isAuthenticated;
}

async function loginWithAdminToken(token, { showNoticeOnSuccess = true } = {}) {
	const normalized = String(token || "").trim();
	if (!normalized) return false;
	const epoch = ++authEpoch;

	try {
		await requestJson(getAuthPath("/auth/login"), {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ token: normalized }),
		});
		if (epoch !== authEpoch) return false;
		isAuthenticated = true;
		storeBoolean(SIGNED_IN_KEY, true);
		resetAuthState();
		setConnection(false, true);
		connect();
		if (showNoticeOnSuccess) showNotice("Logged in", "info");
		return true;
	} catch (error) {
		if (epoch !== authEpoch) return false;
		isAuthenticated = false;
		resetAuthState();
		showNotice(error instanceof Error ? error.message : "Login failed", "error");
		return false;
	}
}

async function logoutOfServer() {
	const epoch = ++authEpoch;
	let succeeded = false;
	try {
		await requestJson(getAuthPath("/auth/logout"), { method: "POST" });
		succeeded = true;
	} catch (error) {
		showNotice(error instanceof Error ? error.message : "Logout failed", "error");
	}
	if (epoch !== authEpoch) return false;
	isAuthenticated = false;
	storeBoolean(SIGNED_IN_KEY, false);
	clearUnsentText();
	machineConnectToken = null;
	resetAuthState();
	setConnection(false, true);
	return succeeded;
}

async function generateMachineConnectToken({ copyAfter = false } = {}) {
	if (!isAuthenticated) {
		showNotice("Sign in to mint a machine connect URL", "error");
		return null;
	}
	if (isMintingMachineConnectToken) return null;

	isMintingMachineConnectToken = true;
	renderInstallation();
	try {
		const response = await requestJson(getAuthPath("/auth/machine-token"), { method: "POST" });
		machineConnectToken = typeof response?.token === "string" ? response.token : null;
		if (!machineConnectToken) {
			showNotice("Server did not return a machine connect token", "error");
			return null;
		}
		if (copyAfter) {
			await copyText(`/toilet-pi setup ${getConnectUrl()}`);
		}
		return machineConnectToken;
	} catch (error) {
		showNotice(error instanceof Error ? error.message : "Failed to mint machine connect URL", "error");
		return null;
	} finally {
		isMintingMachineConnectToken = false;
		renderInstallation();
	}
}

function registerPwa() {
	if (!("serviceWorker" in navigator)) return;
	window.addEventListener("load", () => {
		navigator.serviceWorker.register(getServiceWorkerPath()).catch(() => {
			// Ignore PWA registration errors.
		});
	});
}

function resetConnection(reason = "reset") {
	if (reconnectTimer) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
	}
	stopExpectingReply();
	if (!ws) return;
	const socket = ws;
	ws = null;
	socket.onopen = null;
	socket.onclose = null;
	socket.onerror = null;
	socket.onmessage = null;
	try {
		socket.close(1000, reason);
	} catch {
		// Ignore.
	}
}

function connect() {
	if (!isAuthenticated) {
		setConnection(false, true);
		return;
	}
	const wsUrl = getWebSocketUrl();
	if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
		return;
	}

	let opened = false;
	const socket = new WebSocket(wsUrl);
	ws = socket;
	setTimeout(() => {
		if (ws === socket && socket.readyState === WebSocket.CONNECTING) dropConnection();
	}, CONNECT_TIMEOUT_MS);

	ws.onopen = () => {
		opened = true;
		setConnection(true);
		send({ type: "hello", role: "web" });
		send({ type: "input_check", inputIds: outbox.slice(-200).map((item) => item.inputId) });
		if (currentSessionGuid) {
			setTimeout(() => send({ type: "attach", sessionGuid: currentSessionGuid }), 50);
		}
	};

	ws.onclose = async (event) => {
		const closeEpoch = authEpoch;
		console.warn(`toilet-pi WebSocket closed: code=${event.code} reason=${event.reason || "none"}`);
		ws = null;
		stopExpectingReply();
		clearPendingLaunchRequests();
		earlierRequest = null;
		setConnection(false);
		if (!opened) {
			await refreshAuthState({
				connectWhenAuthenticated: false,
				suppressNotice: true,
				keepCurrentOnError: true,
			});
		}
		if (closeEpoch !== authEpoch) return;
		scheduleReconnect();
	};

	ws.onerror = (event) => {
		console.warn("toilet-pi WebSocket error", event);
	};

	ws.onmessage = (event) => {
		receivedReply();
		let message;
		try {
			message = JSON.parse(event.data);
		} catch {
			return;
		}
		handleMessage(message);
	};
}

// A frozen connection still reports itself as open, so ask for a reply and give up on it without one.
function expectReply() {
	if (replyTimer) return;
	replyExpectedSince = performance.now();
	replyTimer = setTimeout(() => {
		// On a slow link the reply may just be stuck behind a large transcript: wait longer next time.
		replyTimeoutMs = Math.min(MAX_REPLY_TIMEOUT_MS, replyTimeoutMs * 2);
		dropConnection();
	}, replyTimeoutMs);
}

function receivedReply() {
	if (!replyTimer) return;
	const elapsed = performance.now() - replyExpectedSince;
	replyTimeoutMs = Math.min(MAX_REPLY_TIMEOUT_MS, Math.max(MIN_REPLY_TIMEOUT_MS, elapsed * 2));
	stopExpectingReply();
}

function stopExpectingReply() {
	clearTimeout(replyTimer);
	replyTimer = null;
}

function dropConnection() {
	console.warn("toilet-pi connection is unresponsive; reconnecting");
	resetConnection("unresponsive");
	clearPendingLaunchRequests();
	setConnection(false);
	scheduleReconnect();
}

function checkConnection() {
	if (!isAuthenticated || document.hidden) return;
	if (ws?.readyState === WebSocket.OPEN) {
		send({ type: "ping" });
		expectReply();
	} else if (!ws) {
		clearTimeout(reconnectTimer);
		reconnectTimer = null;
		connect();
	}
}

function scheduleReconnect() {
	if (!isAuthenticated || reconnectTimer) return;
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		connect();
	}, 2000);
}

function send(message) {
	if (ws?.readyState !== WebSocket.OPEN) return false;
	ws.send(JSON.stringify(message));
	return true;
}

function flushScheduledSessionUiRefresh() {
	scheduledSessionUiFrame = null;
	lastSessionUiRefreshAt = performance.now();
	const nextForceScroll = scheduledSessionUiForceScroll;
	const nextHeader = scheduledSessionUiHeader;
	const nextControls = scheduledSessionUiControls;
	scheduledSessionUiForceScroll = false;
	scheduledSessionUiHeader = false;
	scheduledSessionUiControls = false;
	renderSession({ forceScroll: nextForceScroll });
	if (nextHeader) updateHeader();
	if (nextControls) updateControls();
}

function scheduleSessionUiRefresh({ forceScroll = false, header = true, controls = true } = {}) {
	scheduledSessionUiForceScroll = scheduledSessionUiForceScroll || !!forceScroll;
	scheduledSessionUiHeader = scheduledSessionUiHeader || !!header;
	scheduledSessionUiControls = scheduledSessionUiControls || !!controls;
	if (scheduledSessionUiFrame || scheduledSessionUiTimer) return;
	const elapsed = performance.now() - lastSessionUiRefreshAt;
	const delay = Math.max(0, SESSION_UI_REFRESH_MIN_INTERVAL_MS - elapsed);
	scheduledSessionUiTimer = setTimeout(() => {
		scheduledSessionUiTimer = null;
		scheduledSessionUiFrame = requestAnimationFrame(flushScheduledSessionUiRefresh);
	}, delay);
}

function handleMessage(message) {
	modelPicker.receive(message);
	switch (message.type) {
		case "session_response":
			updateHeader();
			updateControls();
			break;
		case "overview":
			hosts = Array.isArray(message.hosts) ? message.hosts : [];
			hydrateCurrentSessionFromOverview({ authoritative: true });
			syncSelectedProjectContext();
			updateSidebarSummary();
			renderBrowserList();
			renderSession();
			updateHeader();
			updateControls();
			break;

		case "session_snapshot": {
			if ((message.session?.sessionGuid || null) !== currentSessionGuid) break;
			const shouldScroll = currentSession.history.length === 0
				&& currentSession.queuedInputs.length === 0
				&& !currentSession.streamingText
				&& !currentSession.streamingThinkingText
				&& currentSession.activeTools.length === 0;
			currentSession = keepEarlierMessages(currentSession, normalizeSession(message.session));
			if (isSessionWorking()) findLiveTurn(currentSession);
			hydrateCurrentSessionFromOverview({ authoritative: false });
			renderSession({ forceScroll: shouldScroll, forceHistory: true });
			updateHeader();
			updateControls();
			break;
		}

		case "session_event":
			if (message.sessionGuid !== currentSessionGuid) return;
			applySessionEvent(currentSession, message.event);
			scheduleSessionUiRefresh();
			break;

		case "session_meta":
			if (message.sessionGuid !== currentSessionGuid) return;
			currentSession.owner = message.owner ?? null;
			currentSession.hostId = message.hostId ?? null;
			currentSession.hostname = message.hostname ?? currentSession.hostname ?? null;
			currentSession.sessionFile = message.sessionFile ?? null;
			currentSession.sessionName = message.sessionName ?? null;
			currentSession.cwd = message.cwd ?? null;
			currentSession.model = message.model ?? null;
			currentSession.contextWindowTokens = Number.isFinite(message.contextWindowTokens)
				? message.contextWindowTokens
				: currentSession.contextWindowTokens ?? null;
			currentSession.contextTokens = Number.isFinite(message.contextTokens)
				? message.contextTokens
				: currentSession.contextTokens ?? null;
			currentSession.costUsd = Number.isFinite(message.costUsd)
				? message.costUsd
				: currentSession.costUsd ?? null;
			currentSession.busy = !!message.busy;
			hydrateCurrentSessionFromOverview({ authoritative: false });
			renderSession();
			updateHeader();
			updateControls();
			break;

		case "control_response": {
			if (earlierRequest?.requestId === message.requestId) {
				receiveEarlierMessages(message);
				break;
			}
			const pendingLaunch = deletePendingLaunchRequest(message.requestId);
			if (pendingLaunch) {
				if (!message.success || !message.data?.sessionGuid) {
					showNotice(message.error?.message || "Launch outcome is unknown; inspect sessions before retrying", "error");
					break;
				}
				showNotice(`Background session started on ${pendingLaunch.hostname || "target computer"}`, "info");
				attachSession(message.data.sessionGuid, { ...pendingLaunch, closeSidebar: true });
				break;
			}
			const pendingAction = pendingControlActions.get(message.requestId);
			if (!pendingAction) return;
			pendingControlActions.delete(message.requestId);
			if (!message.success) {
				showNotice(message.error?.message || `Could not ${pendingAction.operation} session`, "error");
			} else if (pendingAction.operation === "terminate") {
				showNotice(`Closing ${pendingAction.label}…`, "info");
			}
			break;
		}

		case "input_receipt":
			applyReceipt(message.receipt);
			break;

		case "input_check_result":
			applyInputCheck(message);
			break;

		case "notice":
			showNotice(message.message || "Notice", message.level || "info");
			break;

		case "error":
			showNotice(message.message || "Unknown error", "error");
			break;
	}
}

function setConnection(connected, suppressNotice = false) {
	const connectionLabel = connected ? "Connected" : isAuthenticated ? "Disconnected" : "Unauthenticated";
	connectionStatusEl.textContent = connectionLabel;
	connectionStatusEl.className = `status-pill clickable ${connected ? "connected" : "disconnected"}`;
	connectionStatusEl.tabIndex = 0;
	connectionStatusEl.setAttribute("role", "button");
	connectionStatusEl.title = isAuthenticated
		? connected
			? "Connected. Click to manage your admin session."
			: "Disconnected. Click to manage your admin session."
		: "Unauthenticated. Click to sign in with your admin token.";
	if (outbox.length) scheduleSessionUiRefresh({ header: false, controls: false });
	updateSidebarSummary();
	updateAuthConnectionState();
	renderInstallation();
	updateControls();
	if (connected && noticeBarEl.textContent === "Disconnected from server. Reconnecting…") {
		clearNotice();
	}
	if (!connected && isAuthenticated && !suppressNotice) showNotice("Disconnected from server. Reconnecting…", "error", false);
}

function updateSidebarSummary() {
	if (!isAuthenticated) {
		sidebarSummaryEl.textContent = "";
		return;
	}
	const connectedHosts = hosts.filter((host) => host.connected).length;
	const sessionCount = groupSubagents().length;
	if (ws?.readyState === WebSocket.OPEN) {
		const hostLabel = connectedHosts ? `${connectedHosts} host${connectedHosts === 1 ? "" : "s"} • ` : "";
		sidebarSummaryEl.textContent = `${hostLabel}${sessionCount} session${sessionCount === 1 ? "" : "s"}`;
	} else {
		sidebarSummaryEl.textContent = "Waiting for server…";
	}
}

function renderInstallation() {
	if (!installationPanelEl) return;
	const connectUrl = getConnectUrl();
	installationPanelEl.innerHTML = "";

	const installSection = document.createElement("section");
	installSection.className = "install-section";
	const installTitle = document.createElement("div");
	installTitle.className = "install-copy";
	installTitle.textContent = "Install package";
	const installActions = document.createElement("div");
	installActions.className = "install-actions";
	const installCopyBtn = document.createElement("button");
	installCopyBtn.type = "button";
	installCopyBtn.textContent = "Copy";
	installCopyBtn.onclick = () => copyText(`pi install git:https://github.com/mrexodia/toilet-pi`);
	installActions.appendChild(installCopyBtn);
	const installCode = document.createElement("pre");
	installCode.className = "install-code";
	installCode.textContent = "pi install git:https://github.com/mrexodia/toilet-pi";
	installSection.appendChild(installTitle);
	installSection.appendChild(installActions);
	installSection.appendChild(installCode);
	installationPanelEl.appendChild(installSection);

	const connectSection = document.createElement("section");
	connectSection.className = "install-section";
	const connectTitle = document.createElement("div");
	connectTitle.className = "install-copy";
	connectTitle.textContent = "Configure a machine";
	const connectHint = document.createElement("div");
	connectHint.className = "install-hint";
	connectHint.textContent = isMintingMachineConnectToken
		? "Minting a machine-scoped connect URL…"
		: connectUrl
			? "This machine-scoped connect URL is meant for one computer. Generate a fresh one for each new machine you set up."
			: isAuthenticated
				? "Generate a machine-scoped connect URL for the computer you are setting up."
				: "Sign in first, then mint a machine-scoped connect URL.";
	const connectActions = document.createElement("div");
	connectActions.className = "install-actions";
	if (isAuthenticated) {
		const generateBtn = document.createElement("button");
		generateBtn.type = "button";
		generateBtn.textContent = isMintingMachineConnectToken
			? "Generating…"
			: connectUrl
				? "Generate new machine URL"
				: "Generate machine URL";
		generateBtn.disabled = isMintingMachineConnectToken;
		generateBtn.onclick = async () => {
			await generateMachineConnectToken();
		};
		connectActions.appendChild(generateBtn);

		const copyBtn = document.createElement("button");
		copyBtn.type = "button";
		copyBtn.textContent = "Copy";
		copyBtn.disabled = !connectUrl || isMintingMachineConnectToken;
		copyBtn.onclick = async () => {
			if (!getConnectUrl()) {
				const token = await generateMachineConnectToken();
				if (!token) return;
			}
			await copyText(`/toilet-pi setup ${getConnectUrl()}`);
		};
		connectActions.appendChild(copyBtn);
	} else {
		const signInBtn = document.createElement("button");
		signInBtn.type = "button";
		signInBtn.textContent = "Sign in";
		signInBtn.onclick = () => openAuthModal();
		connectActions.appendChild(signInBtn);
	}
	const connectCode = document.createElement("pre");
	connectCode.className = "install-code";
	connectCode.textContent = isMintingMachineConnectToken
		? "Minting machine connect URL…"
		: connectUrl
			? `/toilet-pi setup ${connectUrl}`
			: isAuthenticated
				? "Generate a machine connect URL, then run `/toilet-pi setup` on that computer."
				: "Sign in to generate a machine connect URL.";
	connectSection.appendChild(connectTitle);
	connectSection.appendChild(connectHint);
	connectSection.appendChild(connectActions);
	connectSection.appendChild(connectCode);
	installationPanelEl.appendChild(connectSection);

	const pwaSection = document.createElement("section");
	pwaSection.className = "install-section";
	const pwaTitle = document.createElement("div");
	pwaTitle.className = "install-copy";
	pwaTitle.textContent = "Install on mobile";
	const pwaHint = document.createElement("div");
	pwaHint.className = "install-hint";
	pwaHint.textContent = "Install toilet-pi to hide most browser navigation chrome. On iPhone/iPad use Share → Add to Home Screen. On Android use Install app / Add to Home screen from the browser menu.";
	pwaSection.appendChild(pwaTitle);
	pwaSection.appendChild(pwaHint);
	installationPanelEl.appendChild(pwaSection);
}

async function copyText(text) {
	const value = String(text || "");
	if (!value) return;
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(value);
		} else {
			const input = document.createElement("textarea");
			input.value = value;
			input.setAttribute("readonly", "true");
			input.style.position = "fixed";
			input.style.opacity = "0";
			document.body.appendChild(input);
			input.select();
			document.execCommand("copy");
			input.remove();
		}
		showNotice("Copied", "info");
	} catch {
		showNotice("Copy failed", "error");
	}
}

function updateAuthConnectionState() {
	if (!authConnectionStatusEl || !authConnectionDetailEl) return;
	const connected = ws?.readyState === WebSocket.OPEN;
	authConnectionStatusEl.textContent = connected ? "Connected" : isAuthenticated ? "Disconnected" : "Unauthenticated";
	authConnectionStatusEl.className = `status-pill ${connected ? "connected" : "disconnected"}`;
	authConnectionDetailEl.textContent = connected
		? "You are signed in. Open Machine setup to mint machine connect URLs or log out here."
		: isAuthenticated
			? "You are signed in, but the live server connection is currently down."
			: "Enter your admin token to sign in.";
}

function closeHeaderMenu() {
	if (headerMenuEl) headerMenuEl.open = false;
}

function setCollapseLiveTurnDetails(value) {
	collapseLiveTurnDetails = !!value;
	storeBoolean("toilet-pi-collapse-live-turn-details", collapseLiveTurnDetails);
	updateLiveTurnDetailsToggleUi();
	renderSession();
}

function openAuthModal() {
	closeInstallationModal();
	closeHeaderMenu();
	updateAuthConnectionState();
	if (authTokenInputEl) authTokenInputEl.value = "";
	if (authForgetBtnEl) {
		authForgetBtnEl.disabled = !isAuthenticated;
		authForgetBtnEl.textContent = "Log out";
	}
	if (authFieldEl) authFieldEl.hidden = !!isAuthenticated;
	if (authSubmitBtnEl) authSubmitBtnEl.hidden = !!isAuthenticated;
	if (authCancelBtnEl) authCancelBtnEl.textContent = isAuthenticated ? "Close" : "Cancel";
	bodyEl.classList.add("auth-open");
	requestAnimationFrame(() => {
		if (isAuthenticated) installationBtnEl?.focus();
		else authTokenInputEl?.focus();
	});
}

function closeAuthModal() {
	bodyEl.classList.remove("auth-open");
}

function resetAuthState() {
	hosts = [];
	currentSessionGuid = null;
	loadDraft(null);
	currentSession = createEmptySession(null);
	selectedProjectContext = null;
	clearPendingLaunchRequests();
	thinkingOpenStateByKey.clear();
	collapsedThinkingSessions.clear();
	expandedToolKeys.clear();
	lastHistoryRenderKey = null;
	machineConnectToken = null;
	resetConnection("reauth");
	setConnection(false, true);
	renderBrowserList();
	updateHeader();
	updateControls();
	renderSession({ forceScroll: true, forceHistory: true });
}

async function applyAuthToken(token) {
	return loginWithAdminToken(token);
}

async function forgetAuthToken() {
	return logoutOfServer();
}

function openInstallationModal() {
	closeAuthModal();
	closeHeaderMenu();
	renderInstallation();
	bodyEl.classList.add("installation-open");
}

function closeInstallationModal() {
	renderInstallation();
	bodyEl.classList.remove("installation-open");
}

function openConfirmModal(message) {
	if (confirmModalCopyEl) confirmModalCopyEl.textContent = message;
	closeHeaderMenu();
	bodyEl.classList.add("confirm-open");
	requestAnimationFrame(() => confirmCancelBtnEl?.focus());
}

function closeConfirmModal() {
	bodyEl.classList.remove("confirm-open");
}

function flattenSessions() {
	const list = [];
	for (const host of hosts) {
		for (const session of host.sessions || []) {
			list.push({
				...session,
				hostId: host.hostId,
				hostname: host.hostname,
				hostConnected: !!host.connected,
				platform: host.platform,
			});
		}
	}
	list.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0) || a.sessionGuid.localeCompare(b.sessionGuid));
	return list;
}

/** OMP keeps the sessions of subagents in a folder named after the file of the session that started them. */
function sessionFolder(session) {
	return session.sessionFile ? `${session.hostId}::${session.sessionFile.replace(/\\/g, "/").replace(/\.jsonl$/i, "").toLowerCase()}` : null;
}

/** The sessions people started, newest first, each with all subagents below it. Work of a subagent counts as activity of its session. */
function groupSubagents() {
	const sessions = flattenSessions().map((session) => ({ ...session, subagents: [] }));
	const byFolder = new Map(sessions.map((session) => [sessionFolder(session), session]));
	byFolder.delete(null);
	const roots = [];
	for (const session of sessions) {
		let root = null;
		for (let folder = sessionFolder(session) || ""; folder.includes("/");) {
			folder = folder.slice(0, folder.lastIndexOf("/"));
			root = byFolder.get(folder) || root;
		}
		if (!root) {
			roots.push(session);
			continue;
		}
		session.isSubagent = true;
		root.subagents.push(session);
		root.lastMessageAt = Math.max(root.lastMessageAt || 0, session.lastMessageAt || 0);
	}
	// A fixed order, so that they stay in place while they work. Finished ones go last.
	for (const root of roots) root.subagents.sort((a, b) => !a.owner - !b.owner || subagentName(a).localeCompare(subagentName(b), undefined, { numeric: true }));
	return roots.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0) || a.sessionGuid.localeCompare(b.sessionGuid));
}

function subagentName(session) {
	return session.sessionName || session.sessionFile.split(/[\\/]/).at(-1).replace(/\.jsonl$/i, "");
}

function buildProjects() {
	const groups = new Map();
	for (const session of groupSubagents()) {
		const cwd = session.cwd || "(unknown project)";
		const key = `${session.hostId}::${cwd}`;
		let group = groups.get(key);
		if (!group) {
			group = {
				key,
				hostId: session.hostId,
				hostname: session.hostname,
				hostConnected: session.hostConnected,
				cwd,
				sessions: [],
			};
			groups.set(key, group);
		}
		group.sessions.push(session);
	}

	// The globally sorted list encounters each project at its newest chat first.
	return Array.from(groups.values());
}

function renderBrowserList() {
	browserListEl.innerHTML = "";
	if (currentView === "projects") {
		renderProjectBrowser();
	} else {
		renderSessionBrowser();
	}
}

function renderSessionBrowser() {
	const sessions = groupSubagents();
	if (sessions.length === 0) {
		browserListEl.appendChild(renderEmpty("No sessions visible yet. Start pi with the websocket extension, or run the host supervisor to discover inactive local sessions."));
		return;
	}

	for (const session of sessions) {
		const meta = [getProjectLabel(session.cwd), session.hostname].filter(Boolean).join(" • ");
		browserListEl.append(buildSessionRow(session, meta), ...buildSubagentRows(session));
	}
}

function renderProjectBrowser() {
	const projects = buildProjects();
	if (projects.length === 0) {
		browserListEl.appendChild(renderEmpty("No project folders are visible yet. Live sessions and supervisor-discovered sessions will appear here grouped by project."));
		return;
	}

	for (const project of projects) {
		const card = document.createElement("section");
		card.className = "project-card";

		const selectBtn = document.createElement("button");
		selectBtn.type = "button";
		selectBtn.className = `project-select ${isSelectedProject(project) ? "active" : ""}`;
		selectBtn.onclick = () => {
			selectedProjectContext = { hostId: project.hostId, hostname: project.hostname, cwd: project.cwd, hostConnected: project.hostConnected };
			detachSession();
			closeSidebar();
		};
		selectBtn.title = project.cwd;
		selectBtn.append(
			buildRowLine("row-title", basenamePath(project.cwd), canLaunchOnHost(project.hostId) ? "" : "Offline"),
			buildRowLine("row-meta", [project.hostname, project.cwd].filter(Boolean).join(" • ")),
		);
		card.appendChild(selectBtn);
		for (const session of project.sessions) card.append(buildSessionRow(session, session.model || "No model"), ...buildSubagentRows(session));
		browserListEl.appendChild(card);
	}
}

function renderEmpty(text) {
	const empty = document.createElement("div");
	empty.className = "browser-empty";
	empty.textContent = text;
	return empty;
}

/** A line that shows or hides the subagents. The one that is open, and any with a message that did not arrive, always show. */
function buildSubagentRows({ sessionGuid, subagents }) {
	if (subagents.length === 0) return [];
	const open = openSubagentLists.has(sessionGuid);
	const working = subagents.filter((session) => session.busy).length;
	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = "subagents-toggle";
	toggle.setAttribute("aria-expanded", String(open));
	toggle.append(buildRowLine("", `${subagents.length} subagent${subagents.length === 1 ? "" : "s"}`, working ? `${working} working` : "", "busy"));
	toggle.onclick = () => {
		if (!openSubagentLists.delete(sessionGuid)) openSubagentLists.add(sessionGuid);
		renderBrowserList();
		[...browserListEl.querySelectorAll(".subagents-toggle")].find((el) => el.dataset.session === sessionGuid)?.focus();
	};
	toggle.dataset.session = sessionGuid;
	const shown = subagents.filter((session) => open || session.sessionGuid === currentSessionGuid
		|| outbox.some((item) => item.sessionGuid === session.sessionGuid && isOutboxProblem(item)));
	return [toggle, ...shown.map((session) => buildSessionRow(session, session.model || "No model"))];
}

function buildSessionRow(session, meta) {
	const row = document.createElement("button");
	row.type = "button";
	row.className = `list-item ${session.sessionGuid === currentSessionGuid ? "active" : ""} ${session.owner ? "" : "inactive"} ${session.isSubagent ? "subagent" : ""}`;
	if (session.sessionGuid === currentSessionGuid) row.setAttribute("aria-current", "true");
	const label = (session.isSubagent ? subagentName(session) : getSessionDetailLabel(session)) || getProjectLabel(session.cwd) || shortId(session.sessionGuid);
	row.title = [label, session.cwd, session.model, formatSessionUsage(session), session.owner].filter(Boolean).join("\n");
	const state = getSessionStateLabel(session);
	row.append(
		buildRowLine("row-title", label, formatRelativeTime(session.lastMessageAt)),
		buildRowLine("row-meta", meta, state, session.busy ? "busy" : ""),
	);
	row.onclick = () => attachSession(session.sessionGuid, {
		hostId: session.hostId,
		hostname: session.hostname,
		cwd: session.cwd,
		hostConnected: session.hostConnected,
		closeSidebar: true,
	});
	return row;
}

function buildRowLine(className, text, aside = "", asideClass = "") {
	const line = document.createElement("span");
	line.className = "row-line";
	const textEl = document.createElement("span");
	textEl.className = className;
	textEl.textContent = text;
	line.appendChild(textEl);
	if (aside) {
		const asideEl = document.createElement("span");
		asideEl.className = `row-state ${asideClass}`;
		asideEl.textContent = aside;
		line.appendChild(asideEl);
	}
	return line;
}

// Only states worth noticing get a label; an open, idle session is the normal case.
function getSessionStateLabel(session) {
	const problems = outbox.filter((item) => item.sessionGuid === session.sessionGuid && isOutboxProblem(item));
	if (problems.length) return problems.some((item) => item.state !== "unconfirmed") ? "Not delivered" : "Unconfirmed";
	if (session.queuedInputCount > 0) return `${session.queuedInputCount} queued`;
	if (session.busy) return "Working";
	if (!session.owner) return session.hostConnected ? "Inactive" : "Offline";
	return session.owner === "background" ? "Background" : "";
}

function formatRelativeTime(timestamp) {
	if (!timestamp) return "";
	const minutes = Math.floor((Date.now() - timestamp) / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
	if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
	return new Date(timestamp).toLocaleDateString([], { day: "numeric", month: "short" });
}

function detachSession() {
	currentSessionGuid = null;
	loadDraft(null);
	currentSession = createEmptySession(null);
	send({ type: "attach", sessionGuid: null });
	renderBrowserList();
	renderSession({ forceScroll: true });
	updateHeader();
	updateControls();
}

function attachSession(sessionGuid, context = {}) {
	const previousSessionGuid = currentSessionGuid;
	currentSessionGuid = sessionGuid;
	loadDraft(previousSessionGuid);
	historyRenderLimit = HISTORY_RENDER_CHUNK;
	earlierRequest = null;
	lastHistoryRenderKey = null;
	selectedProjectContext = context.hostId && context.cwd
		? {
			hostId: context.hostId,
			hostname: context.hostname || context.hostId,
			cwd: context.cwd,
			hostConnected: !!context.hostConnected,
		}
		: selectedProjectContext;
	currentSession = createEmptySession(sessionGuid);
	hydrateCurrentSessionFromOverview({ authoritative: true });
	renderBrowserList();
	renderSession({ forceScroll: true, forceHistory: true });
	updateHeader();
	updateControls();
	send({ type: "attach", sessionGuid });
	if (context.closeSidebar) closeSidebar();
}

function hydrateCurrentSessionFromOverview({ authoritative = false } = {}) {
	if (!currentSessionGuid) return;
	const summary = findSessionSummary(currentSessionGuid);
	if (!summary) return;
	currentSession.hostId = currentSession.hostId || summary.hostId;
	currentSession.hostname = currentSession.hostname || summary.hostname || null;
	currentSession.sessionFile = currentSession.sessionFile || summary.sessionFile || null;
	currentSession.sessionName = summary.sessionName ?? currentSession.sessionName;
	currentSession.cwd = summary.cwd ?? currentSession.cwd;
	currentSession.model = summary.model ?? currentSession.model;
	currentSession.contextWindowTokens = summary.contextWindowTokens ?? currentSession.contextWindowTokens;
	currentSession.contextTokens = summary.contextTokens ?? currentSession.contextTokens;
	currentSession.costUsd = summary.costUsd ?? currentSession.costUsd;
	if (authoritative) {
		currentSession.owner = summary.owner ?? null;
		if (!currentSession.owner) {
			currentSession.busy = false;
			currentSession.streamingText = null;
			currentSession.streamingThinkingText = null;
			currentSession.activeTools = [];
		} else {
			const hasLiveActivity = !!(
				currentSession.streamingText
				|| currentSession.streamingThinkingText
				|| currentSession.activeTools.length
			);
			currentSession.busy = !!summary.busy || hasLiveActivity;
		}
	}
	selectedProjectContext = summary.cwd
		? { hostId: summary.hostId, hostname: summary.hostname, cwd: summary.cwd, hostConnected: summary.hostConnected }
		: selectedProjectContext;
}

function ensureMessageContainers() {
	if (!messagesContentEl) return false;
	if (!messagesHistoryEl || !messagesContentEl.contains(messagesHistoryEl)) {
		messagesHistoryEl = document.createElement("div");
		messagesHistoryEl.id = "messages-history";
		messagesHistoryEl.className = "messages-history";
		messagesContentEl.appendChild(messagesHistoryEl);
	}
	if (!messagesLiveEl || !messagesContentEl.contains(messagesLiveEl)) {
		messagesLiveEl = document.createElement("div");
		messagesLiveEl.id = "messages-live";
		messagesLiveEl.className = "messages-live";
		messagesContentEl.appendChild(messagesLiveEl);
	}
	if (!messagesEmptyStateEl || !messagesContentEl.contains(messagesEmptyStateEl)) {
		messagesEmptyStateEl = document.createElement("div");
		messagesEmptyStateEl.id = "messages-empty-state";
		messagesEmptyStateEl.className = "messages-empty";
		messagesContentEl.appendChild(messagesEmptyStateEl);
	}
	return true;
}

function renderSession({ forceScroll = false, forceHistory = false } = {}) {
	if (!ensureMessageContainers()) return;
	const shouldStick = forceScroll || stickToBottom;

	if (!currentSessionGuid) {
		messagesHistoryEl.replaceChildren();
		messagesLiveEl.replaceChildren();
		messagesAskEl.replaceChildren();
		lastHistoryRenderKey = null;
		messagesEmptyStateEl.hidden = false;
		workingPlaceholderRowEl.hidden = true;
		stickToBottom = true;
		scrollBottomBtnEl.hidden = true;
		updateEmptyState();
		return;
	}

	const summary = findSessionSummary(currentSessionGuid);
	const working = isSessionWorking(summary);
	const showCollapsedLiveTurnBubble = collapseLiveTurnDetails && working;
	const nextHistoryKey = {
		sessionGuid: currentSessionGuid,
		historyRef: currentSession.history,
		historyLength: currentSession.history.length,
		limit: historyRenderLimit,
		earlier: earlierRequest ? "loading" : canLoadEarlierMessages(),
		collapseLiveTurnDetails,
		collapsedLiveWorking: showCollapsedLiveTurnBubble,
		liveTurnStart: showCollapsedLiveTurnBubble ? currentSession.liveTurnStartHistoryIndex : null,
		toolToggleVersion,
	};
	const historyChanged = forceHistory
		|| !lastHistoryRenderKey
		|| lastHistoryRenderKey.sessionGuid !== nextHistoryKey.sessionGuid
		|| lastHistoryRenderKey.historyRef !== nextHistoryKey.historyRef
		|| lastHistoryRenderKey.historyLength !== nextHistoryKey.historyLength
		|| lastHistoryRenderKey.limit !== nextHistoryKey.limit
		|| lastHistoryRenderKey.earlier !== nextHistoryKey.earlier
		|| lastHistoryRenderKey.collapseLiveTurnDetails !== nextHistoryKey.collapseLiveTurnDetails
		|| lastHistoryRenderKey.collapsedLiveWorking !== nextHistoryKey.collapsedLiveWorking
		|| lastHistoryRenderKey.liveTurnStart !== nextHistoryKey.liveTurnStart
		|| lastHistoryRenderKey.toolToggleVersion !== nextHistoryKey.toolToggleVersion;

	if (historyChanged) {
		messagesHistoryEl.replaceChildren();
		const { fragments: historyFragments, hiddenCount, totalCount } = renderHistoryFragments(currentSession, summary);
		if (hiddenCount > 0) messagesHistoryEl.appendChild(renderHistoryLoadMore(hiddenCount, totalCount));
		else if (canLoadEarlierMessages()) messagesHistoryEl.appendChild(renderLoadEarlier());
		else if (currentSession.historyTrimmed && totalCount > 0) messagesHistoryEl.appendChild(renderHistoryTrimmedNote());
		for (const fragment of historyFragments) {
			messagesHistoryEl.appendChild(fragment);
		}
		lastHistoryRenderKey = nextHistoryKey;
	}

	const askTool = renderAskForm();
	const liveFragments = [];
	if (showCollapsedLiveTurnBubble) {
		liveFragments.push(renderCollapsedLiveTurnBubble());
	} else {
		for (const tool of currentSession.activeTools) {
			if (tool !== askTool) liveFragments.push(renderActiveTool(tool));
		}
		if (currentSession.streamingText || currentSession.streamingThinkingText) {
			liveFragments.push(renderAssistantStream(currentSession.streamingText, currentSession.streamingThinkingText));
		}
	}

	for (const queuedInput of currentSession.queuedInputs) {
		liveFragments.push(renderQueuedInput(queuedInput));
	}
	for (const item of outbox) {
		const shownAsQueued = currentSession.queuedInputs.some((entry) => entry.inputId === item.inputId);
		if (item.sessionGuid === currentSessionGuid && !shownAsQueued) liveFragments.push(renderOutboxItem(item));
	}

	messagesLiveEl.replaceChildren(...liveFragments);

	const showWorkingPlaceholder = !showCollapsedLiveTurnBubble && shouldRenderWorkingPlaceholder(summary);
	updateWorkingPlaceholder(summary, showWorkingPlaceholder);
	workingPlaceholderRowEl.hidden = !showWorkingPlaceholder;

	const isEmpty = messagesHistoryEl.childElementCount === 0 && messagesLiveEl.childElementCount === 0 && !askTool;
	messagesEmptyStateEl.textContent = "No messages in this session yet. Send a message to start working.";
	messagesEmptyStateEl.hidden = !isEmpty;
	emptyActionBtnEl.hidden = true;

	if (isEmpty) return;

	requestAnimationFrame(() => {
		if (shouldStick) {
			scrollMessagesToBottom();
		}
	});
}

/** Shows the question that is open, apart from what is drawn again with every event: people are filling it in. */
function renderAskForm() {
	const tool = currentSession.activeTools.find((each) => each.toolName === "ask" && typeof each.args?.html === "string");
	let form = null;
	if (tool) {
		const key = `${currentSessionGuid}:${tool.toolCallId}`;
		if (!askForms.has(key)) {
			askForms.set(key, createAskForm(sanitizeForm(tool.args.html), sendMessage));
			if (askForms.size > 20) askForms.delete(askForms.keys().next().value);
		}
		form = askForms.get(key);
	}
	if (messagesAskEl.firstElementChild !== form) messagesAskEl.replaceChildren(...(form ? [form] : []));
	return form ? tool : null;
}

function updateEmptyState() {
	if (currentSessionGuid) return;
	if (isAuthenticated && !hosts.length && ws?.readyState !== WebSocket.OPEN) {
		emptyActionBtnEl.hidden = true;
		messagesEmptyStateEl.textContent = "Connecting to your server…";
		return;
	}
	const project = isAuthenticated ? selectedProjectContext : null;
	emptyActionBtnEl.hidden = isAuthenticated && !project && !MOBILE_MEDIA.matches;
	emptyActionBtnEl.disabled = !!project && newSessionBtnEl.disabled;
	emptyActionBtnEl.textContent = !isAuthenticated ? "Sign in" : project ? "New session" : "Browse sessions";
	messagesEmptyStateEl.textContent = !isAuthenticated
		? "Sign in with your admin token to see your sessions."
		: project
			? `Start a new session in ${basenamePath(project.cwd)}, or open an existing one.`
			: "Select a session to watch it live, or a project to start a new one.";
}

function getVisibleHistoryMessages(session, summary) {
	const history = Array.isArray(session?.history) ? session.history : [];
	if (!collapseLiveTurnDetails || !isSessionWorking(summary)) return history;
	const startIndex = Number.isInteger(session?.liveTurnStartHistoryIndex)
		? session.liveTurnStartHistoryIndex
		: null;
	if (startIndex == null || startIndex < 0) return history;
	return history.filter((message, index) => index < startIndex || message.role === "user" || message.isNotification);
}

function getRenderedHistoryWindow(session, summary) {
	const history = getVisibleHistoryMessages(session, summary);
	const totalCount = history.length;
	const limit = Math.max(HISTORY_RENDER_CHUNK, historyRenderLimit || HISTORY_RENDER_CHUNK);
	if (totalCount <= limit) return { history, hiddenCount: 0, totalCount };
	return {
		history: history.slice(totalCount - limit),
		hiddenCount: totalCount - limit,
		totalCount,
	};
}

function renderHistoryTrimmedNote() {
	const row = document.createElement("div");
	row.className = "message-row system history-trimmed";
	row.textContent = "Earlier messages may be missing here: this session reached the size limit.";
	return row;
}

/** The oldest message the running session can be asked about: runners do not store their own `toilet-pi-` notices. */
function oldestEntryId(session) {
	return session.history.find((message) => message.entryId && !message.entryId.startsWith("toilet-pi-"))?.entryId || null;
}

function canLoadEarlierMessages() {
	return !!(currentSession.historyTrimmed && currentSession.earlierHistory && !currentSession.earliestLoaded && currentSession.owner && oldestEntryId(currentSession));
}

function renderLoadEarlier() {
	const row = document.createElement("div");
	row.className = "message-row system";
	const button = document.createElement("button");
	button.type = "button";
	button.className = "load-older";
	button.disabled = !!earlierRequest;
	button.textContent = earlierRequest ? "Loading…" : "Load earlier messages";
	button.onclick = () => {
		if (earlierRequest) return;
		const request = { requestId: createId(), sessionGuid: currentSessionGuid, before: oldestEntryId(currentSession) };
		if (!send({ type: "control_request", operation: "history", ...request, last: HISTORY_RENDER_CHUNK })) {
			showNotice("Not connected to server", "error");
			return;
		}
		earlierRequest = request;
		renderSession();
	};
	row.appendChild(button);
	return row;
}

function receiveEarlierMessages(message) {
	const { before } = earlierRequest;
	earlierRequest = null;
	const page = message.data?.history;
	if (!message.success || !page) {
		showNotice(message.error?.message || "Could not load earlier messages", "error");
	} else if (oldestEntryId(currentSession) === before) {
		// The page has everything before that message, including rows above it that came without an ID. A runner may
		// also store messages in another order than it sent them.
		const index = currentSession.history.findIndex((entry) => entry.entryId === before);
		const rest = currentSession.history.slice(index);
		const held = new Set(rest.map((entry) => entry.entryId).filter(Boolean));
		const earlier = page.messages.filter((entry) => !held.has(entry.entryId));
		const count = earlier.length - index;
		currentSession.history = [...earlier, ...rest];
		currentSession.earliestLoaded = !page.hasMore;
		currentSession.historyTrimmed = page.hasMore || (!page.complete && !page.truncated);
		if (Number.isInteger(currentSession.liveTurnStartHistoryIndex)) {
			// The turn may have started before the oldest message that was here.
			const end = currentSession.liveTurnStartHistoryIndex + count;
			const start = openTurnStart(currentSession.history, end);
			currentSession.liveTurnToolCount += countTools(currentSession.history.slice(start, end));
			currentSession.liveTurnStartHistoryIndex = start;
		}
		historyRenderLimit += Math.max(0, count);
	}
	const previousHeight = messagesEl.scrollHeight;
	renderSession();
	requestAnimationFrame(() => {
		messagesEl.scrollTop += messagesEl.scrollHeight - previousHeight;
	});
}

/** A new snapshot of the same session only has what the server kept. */
function keepEarlierMessages(previous, next) {
	const first = next.history[0]?.entryId;
	const index = first && previous.sessionGuid === next.sessionGuid ? previous.history.findIndex((message) => message.entryId === first) : -1;
	if (index > 0) {
		next.history = [...previous.history.slice(0, index), ...next.history];
		next.historyTrimmed = previous.historyTrimmed;
		next.earliestLoaded = previous.earliestLoaded;
	}
	return next;
}

function renderHistoryLoadMore(hiddenCount, totalCount) {
	const row = document.createElement("div");
	row.className = "message-row system";
	const button = document.createElement("button");
	button.type = "button";
	button.className = "load-older";
	button.textContent = `Load ${Math.min(HISTORY_RENDER_CHUNK, hiddenCount)} older messages (${hiddenCount} hidden of ${totalCount})`;
	button.onclick = () => {
		historyRenderLimit += HISTORY_RENDER_CHUNK;
		const previousHeight = messagesEl.scrollHeight;
		renderSession();
		requestAnimationFrame(() => {
			messagesEl.scrollTop += messagesEl.scrollHeight - previousHeight;
		});
	};
	row.appendChild(button);
	return row;
}

function renderHistoryFragments(session, summary) {
	const { history, hiddenCount, totalCount } = getRenderedHistoryWindow(session, summary);
	if (!collapseLiveTurnDetails) {
		return {
			fragments: history.map((message) => renderMessage(message)),
			hiddenCount,
			totalCount,
		};
	}

	const fragments = groupCollapsedHistory(history).map((group) => {
		if (group.type === "collapsedTurn") {
			return renderCollapsedHistoryTurnSummary(group.messages);
		}
		return renderMessage(group.message);
	});
	return { fragments, hiddenCount, totalCount };
}

function renderCollapsedHistoryTurnSummary(messages) {
	const toolMessages = Array.isArray(messages)
		? messages.filter((message) => message?.role === "toolResult")
		: [];
	const count = toolMessages.length;
	const errorCount = toolMessages.filter(isFailedTool).length;
	const detail = getCollapsedHistoryTurnDetail(messages);
	const row = document.createElement("div");
	row.className = "message-row tool";
	const el = document.createElement("div");
	el.className = `message tool ${errorCount > 0 ? "error" : "success"} compact`;
	const headerEl = document.createElement("div");
	headerEl.className = "tool-header";
	headerEl.textContent = formatCollapsedHistoryToolSummaryText(count, errorCount);
	el.appendChild(headerEl);
	if (detail) {
		const textEl = document.createElement("div");
		textEl.className = "message-text";
		textEl.textContent = detail;
		el.appendChild(textEl);
	}
	row.appendChild(el);
	return row;
}

function getCollapsedHistoryTurnDetail(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return "";
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (message?.role === "assistant" && message?.thinkingText) {
			return `Thinking: ${collapseThinkingPreview(message.thinkingText)}`;
		}
		if (message?.role === "toolResult") {
			const label = formatToolHeader(message);
			if (isFailedTool(message)) return `${label} • error`;
			return label;
		}
	}
	return "Working…";
}

function formatCollapsedHistoryToolSummaryText(count, errorCount) {
	const safeCount = Math.max(0, Number(count || 0));
	const safeErrors = Math.max(0, Number(errorCount || 0));
	const toolLabel = safeCount <= 0
		? "Working"
		: safeCount === 1
			? "1 tool called"
			: `${safeCount} tools called`;
		if (!safeErrors) return toolLabel;
	return `${toolLabel} • ${safeErrors} error${safeErrors === 1 ? "" : "s"}`;
}

function renderMessage(message) {
	if (message.role === "user") {
		return buildMessageElement("user", message.text || "", message.timestamp);
	}
	if (message.role === "assistant") {
		return buildMessageElement(
			"assistant",
			getAssistantMessageText(message),
			message.timestamp,
			getAssistantMessageStatus(message),
			message.thinkingText || "",
			getThinkingKey(message),
			getThinkingScope(),
			message,
		);
	}
	if (message.role === "toolResult") {
		return renderToolMessage(message);
	}
	return renderSystemMessage(message.text || "");
}

function renderQueuedInput(queuedInput) {
	const isLocalTuiPlaceholder = queuedInput?.inputId === "__local_pending__";
	return buildMessageElement(
		"user queued",
		isLocalTuiPlaceholder ? "Queued in local pi TUI" : (queuedInput?.text || ""),
		queuedInput?.timestamp || null,
		isLocalTuiPlaceholder ? "local queue" : "queued",
	);
}

function renderOutboxItem(item) {
	const problem = isOutboxProblem(item);
	const status = problem
		? item.state === "unconfirmed" ? "not confirmed" : "not delivered"
		: ws?.readyState !== WebSocket.OPEN ? "waiting for connection…"
			: item.state === "accepted" ? "waiting for the agent…" : "sending…";
	const row = buildMessageElement(`user ${problem ? "undelivered" : "queued"}`, item.text, item.timestamp, status);
	if (!problem) return row;
	const actions = document.createElement("div");
	actions.className = "delivery-problem";
	const reason = document.createElement("span");
	reason.textContent = item.message || "This message was not delivered.";
	const retry = document.createElement("button");
	retry.type = "button";
	retry.textContent = item.state === "unconfirmed" ? "Send again" : "Retry";
	retry.onclick = () => retryOutboxItem(item);
	const discard = document.createElement("button");
	discard.type = "button";
	discard.textContent = "Discard";
	discard.onclick = () => {
		removeOutboxItem(item);
		refreshOutboxUi();
	};
	actions.append(reason, retry, discard);
	row.appendChild(actions);
	return row;
}

function shouldRenderWorkingPlaceholder(summary) {
	return !!(
		isSessionWorking(summary)
		&& !currentSession.activeTools.length
		&& !currentSession.streamingText
		&& !currentSession.streamingThinkingText
	);
}

function updateWorkingPlaceholder(summary, visible) {
	if (!workingPlaceholderLabelEl || !workingPlaceholderMetaEl) return;
	workingPlaceholderLabelEl.textContent = visible ? "Working…" : "Working...";
	const meta = visible ? getWorkingPlaceholderMeta(summary) : null;
	workingPlaceholderMetaEl.textContent = meta?.label || "";
	workingPlaceholderMetaEl.title = meta?.title || "";
	workingPlaceholderMetaEl.hidden = !meta?.label;
}

function getWorkingPlaceholderMeta(summary) {
	const exactUsage = formatSessionUsage(currentSession);
	if (exactUsage) {
		return {
			label: exactUsage,
			title: buildUsageTitle(currentSession, summary),
		};
	}
	const stats = estimateApproxContextUsage(currentSession);
	if (!stats) return null;
	if (stats.contextWindowTokens) {
		return {
			label: `${stats.percentLabel}/${formatPiTokenCount(stats.approxTokens)}`,
			title: `Approx context usage: ~${formatCompactNumber(stats.approxTokens)} / ${formatCompactNumber(stats.contextWindowTokens)} tokens`,
		};
	}
	return {
		label: `~${formatCompactNumber(stats.approxChars)} chars`,
		title: `Approx visible context size: ~${formatCompactNumber(stats.approxChars)} characters${summary?.model ? ` • ${summary.model}` : ""}`,
	};
}

function estimateApproxContextUsage(session) {
	if (!session) return null;
	let approxChars = 0;
	for (const message of Array.isArray(session.history) ? session.history : []) {
		approxChars += estimateMessageContextChars(message);
	}
	if (session.streamingText) approxChars += String(session.streamingText).length;
	if (!approxChars) return null;
	const approxTokens = Math.max(1, Math.round(approxChars / 4));
	const contextWindowTokens = Number.isFinite(session.contextWindowTokens) && session.contextWindowTokens > 0
		? session.contextWindowTokens
		: null;
	const percent = contextWindowTokens
		? Math.max(1, Math.round((approxTokens / contextWindowTokens) * 100))
		: null;
	return {
		approxChars,
		approxTokens,
		contextWindowTokens,
		percent,
		percentLabel: percent == null ? "" : percent >= 100 ? "100%+" : `~${percent}%`,
	};
}

function estimateMessageContextChars(message) {
	if (!message || typeof message !== "object") return 0;
	if (message.role === "toolResult") {
		if (isToolExcludedFromContext(message)) return 0;
		return [
			String(message.toolName || "").length,
			measureStructuredValue(message.args),
			String(message.text || "").length,
		].reduce((sum, value) => sum + value, 0);
	}
	return [
		String(message.text || "").length,
		String(message.thinkingText || "").length,
	].reduce((sum, value) => sum + value, 0);
}

function measureStructuredValue(value) {
	if (value == null) return 0;
	if (typeof value === "string") return value.length;
	try {
		return JSON.stringify(value).length;
	} catch {
		return String(value).length;
	}
}

function formatCompactNumber(value) {
	const number = Number(value || 0);
	if (!Number.isFinite(number) || number <= 0) return "0";
	if (number >= 1000000) return `${(number / 1000000).toFixed(number >= 10000000 ? 0 : 1)}M`;
	if (number >= 1000) return `${(number / 1000).toFixed(number >= 10000 ? 0 : 1)}k`;
	return String(Math.round(number));
}

function formatPiTokenCount(value) {
	const number = Number(value || 0);
	if (!Number.isFinite(number) || number <= 0) return "0";
	if (number < 1000) return `${Math.round(number)}`;
	if (number < 10000) return `${(number / 1000).toFixed(1)}k`;
	if (number < 1000000) return `${Math.round(number / 1000)}k`;
	return `${(number / 1000000).toFixed(1)}M`;
}

function formatUsd(value) {
	const number = Number(value);
	if (!Number.isFinite(number) || number <= 0) return "";
	return `$${number.toFixed(3)}`;
}

function formatUsagePercent(contextTokens, contextWindowTokens) {
	const used = Number(contextTokens || 0);
	const total = Number(contextWindowTokens || 0);
	if (!Number.isFinite(used) || !Number.isFinite(total) || used <= 0 || total <= 0) return "";
	const percent = Math.max(1, Math.round((used / total) * 100));
	return percent >= 100 ? "100%+" : `${percent}%`;
}

function formatSessionUsage(session) {
	if (!session || typeof session !== "object") return "";
	const contextTokens = Number.isFinite(session.contextTokens) && session.contextTokens > 0
		? session.contextTokens
		: null;
	const contextWindowTokens = Number.isFinite(session.contextWindowTokens) && session.contextWindowTokens > 0
		? session.contextWindowTokens
		: null;
	const costUsd = Number.isFinite(session.costUsd) && session.costUsd > 0
		? session.costUsd
		: null;
	const parts = [];
	if (contextTokens) {
		const tokenLabel = formatPiTokenCount(contextTokens);
		const percentLabel = contextWindowTokens ? formatUsagePercent(contextTokens, contextWindowTokens) : "";
		parts.push(percentLabel ? `${percentLabel}/${tokenLabel}` : tokenLabel);
	}
	if (costUsd) parts.push(formatUsd(costUsd));
	return parts.filter(Boolean).join(", ");
}

function buildUsageTitle(session, summary) {
	const parts = [];
	if (Number.isFinite(session?.contextTokens) && session.contextTokens > 0) {
		const percentLabel = Number.isFinite(session?.contextWindowTokens) && session.contextWindowTokens > 0
			? formatUsagePercent(session.contextTokens, session.contextWindowTokens)
			: "";
		const tokenLabel = formatPiTokenCount(session.contextTokens);
		parts.push(percentLabel ? `Context: ${percentLabel}/${tokenLabel}` : `Context: ${tokenLabel}`);
	}
	if (Number.isFinite(session?.costUsd) && session.costUsd > 0) {
		parts.push(`Cost: ${formatUsd(session.costUsd)}`);
	}
	if (summary?.model || session?.model) parts.push(`Model: ${summary?.model || session?.model}`);
	return parts.join(" • ");
}

/** OMP reports a question that was answered with a message as an error. */
function isFailedTool(message) {
	return !!message?.isError && !(message.toolName === "ask" && String(message.text || "").startsWith("Ask interrupted by message"));
}

function renderToolMessage(message) {
	// Extension names can collide with built-in tools that have special output formatting.
	const tool = message.isNotification ? { ...message, toolName: `Extension: ${message.toolName}` } : message;
	return buildToolElement(tool, {
		timestamp: message?.timestamp || null,
		isError: isFailedTool(message),
		isActive: false,
	});
}

function renderActiveTool(tool) {
	return buildToolElement(tool, {
		timestamp: null,
		status: "running",
		isError: false,
		isActive: true,
		compact: collapseLiveTurnDetails,
	});
}

function renderCollapsedLiveTurnBubble() {
	const totalCount = Math.max(currentSession.liveTurnToolCount || 0, currentSession.activeTools.length || 0);
	const activeCount = currentSession.activeTools.length || 0;
	const detail = getCollapsedLiveTurnDetail();
	const row = document.createElement("div");
	row.className = "message-row tool";
	const el = document.createElement("div");
	el.className = `message tool ${currentSession.liveTurnLastActivity?.isError ? "error" : "running"} compact`;
	const headerEl = document.createElement("div");
	headerEl.className = "tool-header";
	headerEl.textContent = formatCollapsedLiveToolSummary(totalCount, activeCount);
	el.appendChild(headerEl);
	if (detail) {
		const textEl = document.createElement("div");
		textEl.className = "message-text";
		textEl.textContent = detail;
		el.appendChild(textEl);
	}
	row.appendChild(el);
	return row;
}

function getCollapsedLiveTurnDetail() {
	if (currentSession.streamingThinkingText) {
		return `Thinking: ${collapseThinkingPreview(currentSession.streamingThinkingText)}`;
	}
	if (currentSession.activeTools.length > 0) {
		return formatToolHeader(currentSession.activeTools[currentSession.activeTools.length - 1]);
	}
	if (currentSession.liveTurnLastActivity?.text) {
		return currentSession.liveTurnLastActivity.text;
	}
	if (currentSession.streamingText) {
		return clampText(currentSession.streamingText, 160);
	}
	return "Working…";
}

function formatCollapsedLiveToolSummary(totalCount, activeCount) {
	const total = Math.max(0, Number(totalCount || 0));
	const active = Math.max(0, Number(activeCount || 0));
	if (active > 0 && total > active) return `${total} tools called • ${active} running`;
	if (active > 1) return `${active} tools running`;
	if (active === 1 && total <= 1) return "1 tool running";
	if (total === 1) return "1 tool called";
	if (total <= 0) return "Working…";
	return `${total} tools called`;
}

function buildToolElement(tool, options = {}) {
	const row = document.createElement("div");
	row.className = "message-row tool";

	const el = document.createElement("div");
	const toolStateClass = options.isActive ? "running" : options.isError ? "error" : "success";
	const isExcludedBash = isToolExcludedFromContext(tool);
	const compact = !!options.compact;
	el.className = `message tool ${toolStateClass}${isExcludedBash ? " excluded" : ""}${compact ? " compact" : ""}`.trim();

	const toolKey = getToolUiKey(tool, options);
	const expanded = isToolExpanded(tool, options, toolKey);

	const headerEl = document.createElement("div");
	headerEl.className = "tool-header";
	headerEl.textContent = formatToolHeader(tool);
	el.appendChild(headerEl);

	if (!compact) {
		const bodyEl = createToolBodyElement(tool, options.isActive, expanded);
		if (bodyEl) el.appendChild(bodyEl);

		const footerEl = createToolFooterElement(tool, options, toolKey, expanded);
		if (footerEl) el.appendChild(footerEl);
	}

	row.appendChild(el);
	return row;
}

function formatToolHeader(tool) {
	const toolName = String(tool?.toolName || "tool").toLowerCase();
	const args = tool?.args || {};
	const details = tool?.details || {};
	const path = shortenToolPath(args.file_path ?? args.path);

	switch (toolName) {
		case "shell":
			return args.command ? `$ ${args.command}` : "shell";
		case "bash": {
			const command = String(args.command || "...");
			const timeout = args.timeout ? ` (timeout ${args.timeout}s)` : "";
			return `$ ${command}${timeout}${args.background ? " [background]" : ""}`;
		}
		case "read": {
			let suffix = "";
			if (args.offset !== undefined || args.limit !== undefined) {
				const start = Number(args.offset ?? 1);
				const end = args.limit !== undefined ? start + Number(args.limit) - 1 : "";
				suffix = `:${start}${end ? `-${end}` : ""}`;
			}
			return `read ${path || "..."}${suffix}`;
		}
		case "write": {
			const lineCount = typeof args.content === "string" ? args.content.split("\n").length : 0;
			const lineInfo = lineCount > 0 ? ` (${lineCount} line${lineCount === 1 ? "" : "s"})` : "";
			return `write ${path || "..."}${lineInfo}`;
		}
		case "edit": {
			const firstChangedLine = details?.firstChangedLine ? `:${details.firstChangedLine}` : "";
			return `edit ${path || "..."}${firstChangedLine}`;
		}
		case "ls":
			return `ls ${shortenToolPath(args.path || ".")}${args.limit !== undefined ? ` (limit ${args.limit})` : ""}`;
		case "find":
			return `find ${args.pattern || ""} in ${shortenToolPath(args.path || ".")}${args.limit !== undefined ? ` (limit ${args.limit})` : ""}`;
		case "grep": {
			const glob = args.glob ? ` (${args.glob})` : "";
			const limit = args.limit !== undefined ? ` limit ${args.limit}` : "";
			return `grep /${args.pattern || ""}/ in ${shortenToolPath(args.path || ".")}${glob}${limit}`;
		}
		default:
			return String(tool?.toolName || "tool");
	}
}

function formatToolBody(tool, isActive = false, expanded = false) {
	const toolName = String(tool?.toolName || "tool").toLowerCase();
	if (toolName === "write") return formatWriteToolBody(tool, isActive, expanded);

	const text = extractToolText(tool);
	if (!text) return isActive ? "" : "(no output)";
	if (expanded) return text;
	return previewToolText(toolName, text);
}

function extractToolText(tool) {
	const toolName = String(tool?.toolName || "tool").toLowerCase();
	const details = tool?.details || {};
	const fallbackErrorText = [details?.errorMessage, details?.error, details?.message]
		.find((value) => typeof value === "string" && value.trim()) || "";
	if (toolName === "edit") {
		if (typeof details?.diff === "string" && details.diff) {
			return details.diff;
		}
		return String(tool?.text || fallbackErrorText || "");
	}
	return String(tool?.text || fallbackErrorText || "");
}

function formatWriteToolBody(tool, isActive = false, expanded = false) {
	const content = typeof tool?.args?.content === "string" ? tool.args.content : "";
	const rawText = String(tool?.text || "");
	if (!content) {
		if (isWriteSuccessMessage(rawText)) return "";
		return rawText || (isActive ? "" : "(no output)");
	}
	const preview = expanded ? content : previewToolText("write", content);
	if (!rawText || isWriteSuccessMessage(rawText)) return preview;
	return `${preview}\n\n${rawText}`;
}

function isWriteSuccessMessage(text) {
	return /^Successfully wrote \d+ bytes to /i.test(String(text || ""));
}

function previewToolText(toolName, text) {
	const lines = text.split("\n");
	const maxLines = getToolPreviewLines(toolName);
	if (lines.length <= maxLines) return text;

	if (toolName === "bash" || toolName === "shell") {
		const visibleLines = lines.slice(-maxLines);
		const earlierLines = Math.max(0, lines.length - visibleLines.length);
		return `... (${earlierLines} earlier lines)\n${visibleLines.join("\n")}`;
	}

	const visibleLines = lines.slice(0, maxLines);
	const remaining = lines.length - visibleLines.length;
	if (toolName === "write") {
		return `${visibleLines.join("\n")}\n... (${remaining} more lines, ${lines.length} total)`;
	}
	return `${visibleLines.join("\n")}\n... (${remaining} more lines)`;
}

function createToolBodyElement(tool, isActive = false, expanded = false) {
	const toolName = String(tool?.toolName || "tool").toLowerCase();
	const body = document.createElement("div");
	body.className = `tool-body${toolName === "edit" ? " diff" : ""}`;

	if (toolName === "edit") {
		const diff = String(tool?.details?.diff || "");
		if (diff) {
			renderDiffBody(body, diff);
			return body;
		}
		const text = String(tool?.text || "");
		if (!text) {
			body.textContent = isActive ? "" : "(no output)";
			return body.textContent ? body : null;
		}
		body.textContent = expanded ? text : previewToolText(toolName, text);
		return body;
	}

	const text = formatToolBody(tool, isActive, expanded);
	if (!text) return null;
	body.textContent = text;
	return body;
}

function renderDiffBody(bodyEl, diffText) {
	for (const line of String(diffText || "").split("\n")) {
		const lineEl = document.createElement("div");
		lineEl.className = `tool-diff-line ${getDiffLineClass(line)}`;
		lineEl.textContent = line;
		bodyEl.appendChild(lineEl);
	}
}

function getDiffLineClass(line) {
	if (/^\+/.test(line)) return "added";
	if (/^-/.test(line)) return "removed";
	return "context";
}

function formatToolFooter(tool, isActive = false) {
	const parts = [];
	if (!isActive) {
		const durationMs = Number(tool?.durationMs || 0);
		if (durationMs) parts.push(`Took ${(durationMs / 1000).toFixed(1)}s`);
	}
	const truncation = getToolTruncation(tool);
	if (truncation?.truncated) {
		if (Number.isFinite(truncation.outputLines) && Number.isFinite(truncation.totalLines)) {
			parts.push(`Showing ${truncation.outputLines} of ${truncation.totalLines} lines`);
		} else {
			parts.push("Truncated");
		}
	}
	const fullOutputPath = getToolFullOutputPath(tool);
	if (fullOutputPath) parts.push(`Full output: ${fullOutputPath}`);
	return parts.join(" • ");
}

function createToolFooterElement(tool, options = {}, toolKey = "", expanded = false) {
	const footerText = [options.isError && "Failed", formatToolFooter(tool, options.isActive)].filter(Boolean).join(" • ");
	const canToggle = canToggleToolBody(tool, options.isActive);
	if (!footerText && !canToggle) return null;

	const footerEl = document.createElement("div");
	footerEl.className = "tool-footer";

	if (footerText) {
		const metaEl = document.createElement("span");
		metaEl.className = "tool-footer-meta";
		metaEl.textContent = footerText;
		footerEl.appendChild(metaEl);
	}

	if (canToggle && toolKey) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "tool-toggle subtle";
		btn.textContent = expanded ? "Show less" : "Show all";
		btn.onclick = (event) => {
			event.preventDefault();
			event.stopPropagation();
			toggleToolExpanded(toolKey);
		};
		footerEl.appendChild(btn);
	}

	return footerEl;
}

function canToggleToolBody(tool, isActive = false) {
	if (isActive) return false;
	const toolName = String(tool?.toolName || "tool").toLowerCase();
	if (toolName === "edit") return false;
	const fullText = formatToolBody(tool, isActive, true);
	const collapsedText = formatToolBody(tool, isActive, false);
	return !!fullText && fullText !== collapsedText;
}

function getToolUiKey(tool, options = {}) {
	if (tool?.toolCallId) return `tool:${tool.toolCallId}`;
	return [
		options.timestamp || tool?.timestamp || "",
		tool?.toolName || "tool",
		formatToolHeader(tool),
	].join("|");
}

function isToolExpanded(tool, options = {}, toolKey = "") {
	const toolName = String(tool?.toolName || "tool").toLowerCase();
	if (toolName === "edit") return true;
	return !!(toolKey && expandedToolKeys.has(toolKey));
}

function toggleToolExpanded(toolKey) {
	if (!toolKey) return;
	if (expandedToolKeys.has(toolKey)) {
		expandedToolKeys.delete(toolKey);
	} else {
		expandedToolKeys.add(toolKey);
		while (expandedToolKeys.size > MAX_EXPANDED_TOOL_KEYS) {
			const oldest = expandedToolKeys.values().next().value;
			if (oldest === undefined) break;
			expandedToolKeys.delete(oldest);
		}
	}
	toolToggleVersion += 1;
	renderSession();
}

function getToolTruncation(tool) {
	const details = tool?.details || {};
	if (details?.truncation && typeof details.truncation === "object") return details.truncation;
	return null;
}

function getToolFullOutputPath(tool) {
	const details = tool?.details || {};
	if (typeof details?.fullOutputPath === "string" && details.fullOutputPath) return details.fullOutputPath;
	if (typeof tool?.fullOutputPath === "string" && tool.fullOutputPath) return tool.fullOutputPath;
	return "";
}

function isToolExcludedFromContext(tool) {
	const details = tool?.details || {};
	const args = tool?.args || {};
	return !!(details?.excludeFromContext || args?.excludeFromContext);
}

function getToolPreviewLines(toolName) {
	switch (String(toolName || "").toLowerCase()) {
		case "bash":
			return 5;
		case "grep":
			return 15;
		case "ls":
		case "find":
			return 20;
		case "edit":
			return 20;
		case "read":
		case "write":
		default:
			return 10;
	}
}

function shortenToolPath(value) {
	const path = String(value || "");
	return path || "";
}

function renderAssistantStream(text, thinkingText = "") {
	return buildMessageElement(
		"assistant streaming",
		text || "",
		null,
		"",
		thinkingText || "",
		`stream:${currentSessionGuid || "none"}`,
		getThinkingScope(),
	);
}

function getAssistantMessageStatus(message) {
	switch (message?.stopReason) {
		case "aborted":
			return "aborted";
		case "error":
			return "error";
		case "length":
			return "truncated";
		default:
			return "";
	}
}

function getAssistantMessageText(message) {
	const text = String(message?.text || "");
	if (text && text !== "[aborted]") return text;
	if (message?.stopReason === "aborted") return "Operation aborted";
	return text;
}

function renderSystemMessage(text) {
	const row = document.createElement("div");
	row.className = "message-row system";
	const el = document.createElement("div");
	el.className = "message system";
	el.textContent = text;
	row.appendChild(el);
	return row;
}

function buildMessageElement(className, text, timestamp, status = "", thinkingText = "", thinkingKey = "", thinkingScope = "", markdownCacheKey = null) {
	const row = document.createElement("div");
	row.className = `message-row ${className}`;
	const el = document.createElement("div");
	el.className = `message ${className}`;
	const compactLiveThinking = collapseLiveTurnDetails && String(className || "").includes("assistant");
	const displayText = text || (compactLiveThinking && thinkingText ? "Thinking…" : "");
	let copyBtn = null;
	if (thinkingText && !compactLiveThinking) {
		const thinkingEl = document.createElement("details");
		thinkingEl.className = "thinking-block";
		const defaultOpen = thinkingKey && thinkingOpenStateByKey.has(thinkingKey)
			? !!thinkingOpenStateByKey.get(thinkingKey)
			: false;
		thinkingEl.open = defaultOpen;
		if (thinkingKey) {
			thinkingEl.addEventListener("toggle", () => {
				setThinkingOpenState(thinkingKey, thinkingEl.open);
				if (thinkingScope) {
					if (thinkingEl.open) collapsedThinkingSessions.delete(thinkingScope);
					else collapsedThinkingSessions.add(thinkingScope);
				}
			});
		}
		const summaryEl = document.createElement("summary");
		summaryEl.className = "thinking-label";
		const labelTextEl = document.createElement("span");
		labelTextEl.className = "thinking-label-text";
		labelTextEl.textContent = "Thinking";
		summaryEl.appendChild(labelTextEl);
		const previewEl = document.createElement("span");
		previewEl.className = "thinking-inline-preview";
		previewEl.textContent = collapseThinkingPreview(thinkingText);
		summaryEl.appendChild(previewEl);
		const textEl = document.createElement("div");
		textEl.className = "thinking-text";
		textEl.textContent = thinkingText;
		thinkingEl.appendChild(summaryEl);
		thinkingEl.appendChild(textEl);
		el.appendChild(thinkingEl);
	}
	if (displayText) {
		const textEl = document.createElement("div");
		textEl.className = "message-text";
		if (el.classList.contains("assistant")) {
			textEl.classList.add("markdown");
			let cached = markdownCacheKey ? markdownByMessage.get(markdownCacheKey) : null;
			if (!cached || cached.text !== displayText) {
				cached = { text: displayText, html: renderMarkdown(displayText) };
				if (markdownCacheKey) markdownByMessage.set(markdownCacheKey, cached);
			}
			textEl.innerHTML = cached.html;
			addBlockCopyButtons(textEl, displayText);
		} else {
			textEl.textContent = displayText;
		}
		el.appendChild(textEl);
		if (text && el.classList.contains("assistant") && !el.classList.contains("streaming")) {
			copyBtn = buildCopyButton(text);
		}
	}
	row.appendChild(el);
	// Messages without text are intermediate steps; only their status is worth a line.
	const time = displayText ? timestamp : null;
	if (time || status || copyBtn) row.appendChild(buildMessageFooter(time, status, copyBtn));
	return row;
}

const COPY_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1.5 1.5 0 0 0-1.5-1.5H4a1.5 1.5 0 0 0-1.5 1.5V9A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>';
const CHECK_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>';

function buildMessageFooter(timestamp, status, copyBtn) {
	const footer = document.createElement("div");
	footer.className = `message-footer ${status ? "has-status" : ""}`;
	if (copyBtn) footer.appendChild(copyBtn);
	const ts = document.createElement("span");
	ts.className = "timestamp";
	const date = timestamp ? new Date(timestamp) : null;
	if (date) ts.title = date.toLocaleString();
	ts.textContent = [
		status && `${status[0].toUpperCase()}${status.slice(1)}`,
		date?.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
	].filter(Boolean).join(" • ");
	footer.appendChild(ts);
	return footer;
}

/** Quotes and code blocks can be copied on their own. One inside another is part of the outer one. */
function addBlockCopyButtons(textEl, markdown) {
	const quotes = [...textEl.querySelectorAll("blockquote")];
	const sources = quotes.length > 0 ? quoteSources(markdown) : [];
	for (const block of textEl.querySelectorAll("blockquote, pre")) {
		if (block.parentElement.closest("blockquote, pre")) continue;
		// HTML in the message can add quotes that have no Markdown.
		const isQuote = block.matches("blockquote");
		const text = isQuote ? block.textContent.trim() : block.textContent.trimEnd();
		const source = isQuote && sources.length === quotes.length ? sources[quotes.indexOf(block)] : text;
		if (!source) continue;
		const wrapper = document.createElement("div");
		wrapper.className = "copy-block";
		block.replaceWith(wrapper);
		wrapper.append(block, buildCopyButton(source, isQuote ? "Copy quote" : "Copy code"));
	}
}

function buildCopyButton(markdown, label = "Copy markdown") {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "message-copy";
	button.title = label;
	button.setAttribute("aria-label", label);
	button.innerHTML = COPY_ICON;
	button.addEventListener("click", async () => {
		await copyText(markdown);
		button.classList.add("copied");
		button.innerHTML = CHECK_ICON;
		setTimeout(() => {
			button.classList.remove("copied");
			button.innerHTML = COPY_ICON;
		}, 1200);
	});
	return button;
}

function collapseThinkingPreview(text) {
	const collapsed = String(text || "")
		.replace(/\s+/g, " ")
		.trim();
	const maxChars = 220;
	if (collapsed.length <= maxChars) return collapsed;
	return `…${collapsed.slice(-maxChars)}`;
}

function getThinkingScope() {
	return currentSessionGuid ? `session:${currentSessionGuid}` : "";
}

function setThinkingOpenState(key, open) {
	if (!key) return;
	thinkingOpenStateByKey.delete(key);
	thinkingOpenStateByKey.set(key, !!open);
	while (thinkingOpenStateByKey.size > MAX_THINKING_STATE_ENTRIES) {
		const oldest = thinkingOpenStateByKey.keys().next().value;
		if (oldest === undefined) break;
		thinkingOpenStateByKey.delete(oldest);
	}
}

function hashShort(value) {
	const str = String(value || "");
	let hash = 0x811c9dc5;
	for (let i = 0; i < str.length; i += 1) {
		hash ^= str.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(36);
}

function getThinkingKey(message) {
	if (!message || typeof message !== "object") return "";
	const scope = currentSessionGuid || "none";
	if (message.entryId) return `${scope}:${message.entryId}`;
	const text = String(message.text || "");
	const thinking = String(message.thinkingText || "");
	return [
		scope,
		message.role || "assistant",
		message.timestamp || "",
		text.length,
		thinking.length,
		hashShort(`${text.slice(0, 128)}\0${thinking.slice(0, 128)}`),
	].join("|");
}

function isNearBottom() {
	return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= 24;
}

function scrollMessagesToBottom() {
	messagesEl.scrollTop = messagesEl.scrollHeight;
	stickToBottom = true;
	scrollBottomBtnEl.hidden = true;
}

function updateHeader() {
	const summary = currentSessionGuid ? findSessionSummary(currentSessionGuid) : null;
	const project = currentSessionGuid ? null : selectedProjectContext;
	sessionWorkingIndicatorEl.hidden = !currentSessionGuid || !isSessionWorking(summary);
	composerUsageEl.textContent = formatContextUsage(currentSession);
	composerCostEl.textContent = formatUsd(currentSession.costUsd);
	composerUsageEl.title = buildUsageTitle(currentSession, summary);

	if (!currentSessionGuid) {
		sessionTitleEl.textContent = project?.cwd ? basenamePath(project.cwd) : "No session selected";
		sessionSubtitleEl.textContent = project?.cwd
			? [project.cwd, project.hostname, canLaunchOnHost(project.hostId) ? "" : "offline"].filter(Boolean).join(" • ")
			: "";
	} else {
		const cwd = currentSession.cwd || summary?.cwd || "";
		const parent = groupSubagents().find((session) => session.subagents.some((subagent) => subagent.sessionGuid === currentSessionGuid));
		const label = currentSession.sessionName || (parent && summary ? subagentName(summary) : summary?.sessionName || summary?.preview);
		const owner = currentSession.owner || summary?.owner;
		sessionTitleEl.textContent = clampText(label || getProjectLabel(cwd) || shortId(currentSessionGuid), 120);
		sessionSubtitleEl.textContent = [
			parent ? `Subagent of ${clampText(getSessionDetailLabel(parent) || shortId(parent.sessionGuid), 40)}` : "",
			cwd,
			summary?.hostname || currentSession.hostname,
			owner === "interactive" ? "" : owner || "inactive",
		].filter(Boolean).join(" • ");
	}
	sessionTitleEl.title = sessionTitleEl.textContent;
	sessionSubtitleEl.title = sessionSubtitleEl.textContent;
}

function formatContextUsage(session) {
	const percent = formatUsagePercent(session.contextTokens, session.contextWindowTokens);
	if (percent) return `${percent} of ${formatPiTokenCount(session.contextWindowTokens)}`;
	return session.contextTokens > 0 ? `${formatPiTokenCount(session.contextTokens)} tokens` : "";
}

function canLaunchOnHost(hostId) {
	const host = hosts.find((entry) => entry.hostId === hostId);
	return !!(host && (host.canLaunch ?? host.connected));
}

function updateControls() {
	const connected = ws?.readyState === WebSocket.OPEN;
	modelPicker.sync(connected);
	const summary = currentSessionGuid ? findSessionSummary(currentSessionGuid) : null;
	const hasOwner = !!(currentSession.owner || summary?.owner);
	const canAutoStart = !!(summary && summary.hostConnected && (summary.sessionFile || summary.sessionGuid));
	const launchContext = getCurrentLaunchContext();
	const canCreateNewSession = !!(connected && launchContext && canLaunchOnHost(launchContext.hostId) && launchContext.cwd && launchContext.cwd !== "(unknown project)");
	const canKillSession = !!(connected && currentSessionGuid && hasOwner);
	const showAbort = !!(connected && currentSessionGuid && hasOwner && isSessionWorking(summary));

	sendBtnEl.disabled = !(connected && currentSessionGuid && (hasOwner || canAutoStart));
	abortBtnEl.disabled = !showAbort;
	abortBtnEl.hidden = !showAbort;
	newSessionBtnEl.disabled = !canCreateNewSession;
	if (killSessionBtnEl) killSessionBtnEl.disabled = !canKillSession;
	updateEmptyState();

	messageInputEl.placeholder = hasOwner
		? "Send a message…"
		: currentSessionGuid && canAutoStart
			? (MOBILE_MEDIA.matches ? "Resume session…" : "Send a message to resume this session in the background…")
			: (MOBILE_MEDIA.matches ? "Select session…" : "Select a session to send a message…");
}

function getCurrentLaunchContext() {
	const summary = currentSessionGuid ? findSessionSummary(currentSessionGuid) : null;
	if (summary?.cwd) {
		return {
			hostId: summary.hostId,
			hostname: summary.hostname,
			cwd: summary.cwd,
			hostConnected: summary.hostConnected,
			launcherSessionGuid: summary.owner ? summary.sessionGuid : undefined,
		};
	}
	if (selectedProjectContext?.cwd) return selectedProjectContext;
	return null;
}

function isSessionWorking(summary = null) {
	return !!(
		currentSession.busy
		|| currentSession.streamingText
		|| currentSession.streamingThinkingText
		|| currentSession.activeTools.length
		|| summary?.runnerStatus === "starting"
	);
}

function syncSelectedProjectContext() {
	if (!selectedProjectContext?.hostId || !selectedProjectContext?.cwd) return;
	// Not from the projects: a subagent can work in a folder of its own.
	const match = flattenSessions().find(
		(session) => session.hostId === selectedProjectContext.hostId && (session.cwd || "(unknown project)") === selectedProjectContext.cwd,
	);
	if (!match) {
		selectedProjectContext = null;
		return;
	}
	selectedProjectContext = {
		hostId: match.hostId,
		hostname: match.hostname,
		cwd: selectedProjectContext.cwd,
		hostConnected: match.hostConnected,
	};
}

function countTools(messages) {
	return messages.filter((message) => message.role === "toolResult").length;
}

/** The running turn can be older than what we saw of it: the page was opened later, or the agent paused to compact its context. */
function findLiveTurn(session) {
	const start = openTurnStart(session.history);
	session.liveTurnStartHistoryIndex = start;
	session.liveTurnToolCount = countTools(session.history.slice(start)) + session.activeTools.length;
	session.liveTurnSeenToolIds = session.activeTools.map((tool) => tool.toolCallId);
}

function applySessionEvent(session, event) {
	if (!event || typeof event !== "object") return;

	switch (event.type) {
		case "message":
			if (event.message) session.history.push(event.message);
			// The prompt arrives just after the agent starts; what came before it is another turn.
			if (event.message?.role === "user" && session.busy && !session.liveTurnLastActivity) findLiveTurn(session);
			if (event.message?.role === "assistant") {
				session.streamingText = null;
				session.streamingThinkingText = null;
				session.abortRequested = false;
				if (event.message?.stopReason !== "toolUse") {
					session.liveTurnToolCount = 0;
					session.liveTurnSeenToolIds = [];
					session.liveTurnStartHistoryIndex = null;
					session.liveTurnLastActivity = null;
				}
			}
			break;

		case "assistant_stream_start":
			session.streamingText = "";
			session.streamingThinkingText = "";
			if (!Number.isInteger(session.liveTurnStartHistoryIndex)) findLiveTurn(session);
			session.liveTurnLastActivity = { text: "Thinking…", isError: false };
			break;

		case "assistant_stream_update":
			session.streamingText = event.text || "";
			session.streamingThinkingText = event.thinkingText || "";
			session.liveTurnLastActivity = {
				text: event.thinkingText
					? `Thinking: ${collapseThinkingPreview(event.thinkingText)}`
					: (event.text ? clampText(event.text, 160) : "Thinking…"),
				isError: false,
			};
			break;

		case "assistant_stream_end":
			break;

		case "tool_start":
			if (event.toolCallId) {
				if (!Number.isInteger(session.liveTurnStartHistoryIndex)) findLiveTurn(session);
				const liveTool = {
					toolCallId: event.toolCallId,
					toolName: event.toolName || "tool",
					args: event.args,
				};
				upsertTool(session, liveTool);
				if (!session.liveTurnSeenToolIds.includes(event.toolCallId)) {
					session.liveTurnSeenToolIds.push(event.toolCallId);
					session.liveTurnToolCount = (session.liveTurnToolCount || 0) + 1;
				}
				session.liveTurnLastActivity = {
					text: formatToolHeader(liveTool),
					isError: false,
				};
			}
			break;

		case "tool_update":
			if (event.toolCallId) {
				const liveTool = {
					toolCallId: event.toolCallId,
					toolName: event.toolName || "tool",
					args: event.args,
					text: event.text,
					details: event.details,
				};
				upsertTool(session, liveTool);
				session.liveTurnLastActivity = {
					text: formatToolHeader(liveTool),
					isError: false,
				};
			}
			break;

		case "tool_end":
			if (event.toolCallId) {
				const finishedTool = session.activeTools.find((tool) => tool.toolCallId === event.toolCallId) || null;
				session.activeTools = session.activeTools.filter((tool) => tool.toolCallId !== event.toolCallId);
				session.liveTurnLastActivity = {
					text: finishedTool
						? `${formatToolHeader(finishedTool)}${event.isError ? " • error" : " • done"}`
						: `${event.toolName || "tool"}${event.isError ? " error" : " done"}`,
					isError: !!event.isError,
				};
			}
			break;

		case "busy": {
			const hadLiveContent = !!(
				session.streamingText
				|| session.streamingThinkingText
				|| session.activeTools.length
			);
			session.busy = !!event.busy;
			if (session.busy) {
				if (!Number.isInteger(session.liveTurnStartHistoryIndex)) findLiveTurn(session);
			} else {
				if (session.abortRequested && hadLiveContent) {
					session.history.push({
						role: "system",
						text: "Operation aborted",
						timestamp: Date.now(),
					});
				}
				session.abortRequested = false;
				session.streamingText = null;
				session.streamingThinkingText = null;
				session.activeTools = [];
				session.liveTurnToolCount = 0;
				session.liveTurnSeenToolIds = [];
				session.liveTurnStartHistoryIndex = null;
				session.liveTurnLastActivity = null;
			}
			break;
		}

		case "queued_input_add":
			if (event.queuedInput?.inputId) {
				const existingIndex = session.queuedInputs.findIndex((entry) => entry.inputId === event.queuedInput.inputId);
				if (existingIndex >= 0) session.queuedInputs[existingIndex] = event.queuedInput;
				else session.queuedInputs.push(event.queuedInput);
			}
			break;

		case "queued_input_remove":
			if (event.inputId) {
				session.queuedInputs = session.queuedInputs.filter((entry) => entry.inputId !== event.inputId);
			} else {
				session.queuedInputs.shift();
			}
			break;

		case "configuration":
			session.configuration = event.configuration;
			session.model = event.configuration?.modelId || null;
			break;

		case "model":
			session.model = event.modelId || null;
			if (Number.isFinite(event.contextWindowTokens)) {
				session.contextWindowTokens = event.contextWindowTokens;
			}
			break;

		case "usage":
			if (Number.isFinite(event.contextTokens)) session.contextTokens = event.contextTokens;
			if (Number.isFinite(event.costUsd)) session.costUsd = event.costUsd;
			break;

		case "session_name":
			session.sessionName = event.sessionName || null;
			break;
	}
}

function upsertTool(session, tool) {
	const existingIndex = session.activeTools.findIndex((entry) => entry.toolCallId === tool.toolCallId);
	if (existingIndex >= 0) {
		session.activeTools[existingIndex] = {
			...session.activeTools[existingIndex],
			...tool,
		};
	} else session.activeTools.push(tool);
}

function createEmptySession(sessionGuid) {
	return {
		sessionGuid,
		owner: null,
		hostId: null,
		hostname: null,
		sessionFile: null,
		sessionName: null,
		cwd: null,
		model: null,
		configuration: null,
		contextWindowTokens: null,
		contextTokens: null,
		costUsd: null,
		liveTurnToolCount: 0,
		liveTurnSeenToolIds: [],
		liveTurnStartHistoryIndex: null,
		liveTurnLastActivity: null,
		busy: false,
		history: [],
		streamingText: null,
		streamingThinkingText: null,
		activeTools: [],
		queuedInputs: [],
		abortRequested: false,
	};
}

function normalizeSession(session) {
	return {
		sessionGuid: session?.sessionGuid || null,
		owner: session?.owner || null,
		hostId: session?.hostId || null,
		hostname: session?.hostname || null,
		sessionFile: session?.sessionFile || null,
		sessionName: session?.sessionName || null,
		cwd: session?.cwd || null,
		model: session?.model || null,
		configuration: session?.configuration || null,
		contextWindowTokens: Number.isFinite(session?.contextWindowTokens) ? session.contextWindowTokens : null,
		contextTokens: Number.isFinite(session?.contextTokens) ? session.contextTokens : null,
		costUsd: Number.isFinite(session?.costUsd) ? session.costUsd : null,
		liveTurnToolCount: Number.isFinite(session?.liveTurnToolCount) ? session.liveTurnToolCount : 0,
		liveTurnSeenToolIds: Array.isArray(session?.liveTurnSeenToolIds) ? session.liveTurnSeenToolIds : [],
		liveTurnStartHistoryIndex: Number.isInteger(session?.liveTurnStartHistoryIndex) ? session.liveTurnStartHistoryIndex : null,
		liveTurnLastActivity: session?.liveTurnLastActivity && typeof session.liveTurnLastActivity === "object"
			? {
				text: String(session.liveTurnLastActivity.text || ""),
				isError: !!session.liveTurnLastActivity.isError,
			}
			: null,
		busy: !!session?.busy,
		history: Array.isArray(session?.history) ? session.history : [],
		historyTrimmed: !!session?.historyTrimmed,
		earlierHistory: !!session?.earlierHistory,
		streamingText: typeof session?.streamingText === "string" ? session.streamingText : null,
		streamingThinkingText: typeof session?.streamingThinkingText === "string" ? session.streamingThinkingText : null,
		activeTools: Array.isArray(session?.activeTools) ? session.activeTools : [],
		queuedInputs: Array.isArray(session?.queuedInputs) ? session.queuedInputs : [],
		abortRequested: false,
	};
}

function findSessionSummary(sessionGuid) {
	return flattenSessions().find((session) => session.sessionGuid === sessionGuid) || null;
}

function getSessionDetailLabel(session) {
	const detail = session.sessionName || session.preview || "";
	const projectLabel = getProjectLabel(session.cwd);
	if (!detail || detail === projectLabel) return "";
	return clampText(detail, 140);
}

function isSelectedProject(project) {
	return !!(
		!currentSessionGuid
		&& selectedProjectContext?.hostId === project.hostId
		&& selectedProjectContext?.cwd === project.cwd
	);
}

function clampText(value, max = 120) {
	const text = String(value || "").trim();
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function clearNotice() {
	if (noticeTimer) {
		clearTimeout(noticeTimer);
		noticeTimer = null;
	}
	noticeBarEl.textContent = "";
	noticeBarEl.className = "notice-bar";
}

function showNotice(message, level = "info", autoHide = true) {
	if (noticeTimer) clearTimeout(noticeTimer);
	noticeTimer = null;
	noticeBarEl.textContent = message;
	noticeBarEl.className = `notice-bar ${level}`;
	if (autoHide) {
		noticeTimer = setTimeout(() => {
			clearNotice();
		}, 3600);
	}
}

function deletePendingLaunchRequest(requestId) {
	const pending = pendingLaunchRequests.get(requestId);
	if (!pending) return null;
	if (pending.timer) clearTimeout(pending.timer);
	pendingLaunchRequests.delete(requestId);
	return pending;
}

function clearPendingLaunchRequests() {
	for (const pending of pendingLaunchRequests.values()) {
		if (pending?.timer) clearTimeout(pending.timer);
	}
	pendingLaunchRequests.clear();
	pendingControlActions.clear();
}

function sendControlAction(operation, label = "") {
	if (!currentSessionGuid) return false;
	const requestId = createId();
	pendingControlActions.set(requestId, { operation, label });
	if (!send({ type: "control_request", requestId, operation, sessionGuid: currentSessionGuid })) {
		pendingControlActions.delete(requestId);
		return false;
	}
	return true;
}

function createNewBackgroundSession(context) {
	if (!context?.hostId || !context.cwd) return;
	const requestId = createId();
	const timer = setTimeout(() => {
		if (!deletePendingLaunchRequest(requestId)) return;
		showNotice("Launch request timed out; inspect sessions before retrying", "error");
	}, LAUNCH_REQUEST_TIMEOUT_MS);
	pendingLaunchRequests.set(requestId, {
		hostId: context.hostId,
		hostname: context.hostname,
		cwd: context.cwd,
		timer,
	});
	const sent = send({
		type: "control_request",
		operation: "new",
		requestId,
		...(context.launcherSessionGuid ? { launcherSessionGuid: context.launcherSessionGuid } : {}),
		hostId: context.hostId,
		cwd: context.cwd,
	});
	if (!sent) {
		deletePendingLaunchRequest(requestId);
		showNotice("Not connected to server", "error");
	}
}

function createId() {
	if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
	return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function basenamePath(value) {
	const trimmed = String(value || "").replace(/[\\/]+$/, "");
	if (!trimmed || trimmed === "(unknown project)") return "Unknown project";
	const parts = trimmed.split(/[\\/]/).filter(Boolean);
	return parts.at(-1) || trimmed;
}

function getProjectLabel(cwd) {
	if (!cwd || cwd === "(unknown project)") return "";
	return basenamePath(cwd);
}

function shortId(value) {
	return value ? value.slice(0, 8) : "unknown";
}

function openSidebar() {
	if (!MOBILE_MEDIA.matches) return;
	bodyEl.classList.add("sidebar-open");
	sidebarCloseBtnEl.focus();
}

function closeSidebar() {
	const hadFocus = sidebarEl.contains(document.activeElement);
	bodyEl.classList.remove("sidebar-open");
	if (hadFocus) menuBtnEl.focus();
}

function updateComposerHeight() {
	messageInputEl.style.height = "auto";
	if (messageInputEl.scrollHeight) messageInputEl.style.height = `${messageInputEl.scrollHeight}px`;
}

function updateViewButtons() {
	viewSessionsBtnEl.classList.toggle("active", currentView === "sessions");
	viewProjectsBtnEl.classList.toggle("active", currentView === "projects");
}

viewSessionsBtnEl.onclick = () => {
	currentView = "sessions";
	updateViewButtons();
	renderBrowserList();
	updateControls();
};

viewProjectsBtnEl.onclick = () => {
	currentView = "projects";
	updateViewButtons();
	renderBrowserList();
	updateControls();
};

menuBtnEl.onclick = () => openSidebar();
sidebarCloseBtnEl.onclick = () => closeSidebar();
sidebarScrimEl.onclick = () => closeSidebar();
emptyActionBtnEl.onclick = () => {
	if (!isAuthenticated) openAuthModal();
	else if (selectedProjectContext) triggerNewSession();
	else openSidebar();
};
scrollBottomBtnEl.onclick = () => scrollMessagesToBottom();
connectionStatusEl.onclick = () => openAuthModal();
connectionStatusEl.onkeydown = (event) => {
	if (event.key === "Enter" || event.key === " ") {
		event.preventDefault();
		openAuthModal();
	}
};
authCloseBtnEl.onclick = () => closeAuthModal();
authCancelBtnEl.onclick = () => closeAuthModal();
authForgetBtnEl.onclick = async () => {
	const ok = await forgetAuthToken();
	closeAuthModal();
	if (ok) showNotice("Logged out", "info");
};
authModalScrimEl.onclick = (event) => {
	if (event.target === authModalScrimEl) closeAuthModal();
};
authFormEl.onsubmit = async (event) => {
	event.preventDefault();
	const token = authTokenInputEl.value.trim();
	if (!token) {
		showNotice("Enter your admin token", "error");
		authTokenInputEl.focus();
		return;
	}
	const success = await applyAuthToken(token);
	if (success) closeAuthModal();
};
installationBtnEl.onclick = () => openInstallationModal();
installationCloseBtnEl.onclick = () => closeInstallationModal();
installationModalScrimEl.onclick = (event) => {
	if (event.target === installationModalScrimEl) closeInstallationModal();
};
confirmCloseBtnEl.onclick = () => closeConfirmModal();
confirmCancelBtnEl.onclick = () => closeConfirmModal();
confirmModalScrimEl.onclick = (event) => {
	if (event.target === confirmModalScrimEl) closeConfirmModal();
};
confirmSubmitBtnEl.onclick = () => {
	closeConfirmModal();
	if (!currentSessionGuid) return;
	sendControlAction("terminate", sessionTitleEl.textContent || "session");
};
if (toggleLiveTurnDetailsBtnEl) {
	toggleLiveTurnDetailsBtnEl.onclick = () => {
		setCollapseLiveTurnDetails(!collapseLiveTurnDetails);
		closeHeaderMenu();
	};
}
function triggerNewSession() {
	const context = getCurrentLaunchContext();
	if (!context) {
		showNotice("Select a project first", "error");
		return;
	}
	closeHeaderMenu();
	const cwd = window.prompt(`New agent session on ${context.hostname || context.hostId}: existing absolute folder path`, context.cwd);
	if (!cwd?.trim()) return;
	createNewBackgroundSession({ ...context, cwd: cwd.trim() });
}

newSessionBtnEl.onclick = () => triggerNewSession();
if (killSessionBtnEl) {
	killSessionBtnEl.onclick = () => {
		if (!currentSessionGuid) return;
		openConfirmModal(`This will close ${sessionTitleEl.textContent || "the selected session"}. Continue?`);
	};
}

function sendMessage(text) {
	if (!text || !currentSessionGuid) return false;
	closeHeaderMenu();
	if (ws?.readyState !== WebSocket.OPEN) {
		showNotice("Not connected yet. Try again in a moment.", "error");
		return false;
	}
	transmit({ inputId: createId(), sessionGuid: currentSessionGuid, text });
	refreshOutboxUi();
	stickToBottom = true;
	requestAnimationFrame(() => scrollMessagesToBottom());
	if (!(currentSession.owner || findSessionSummary(currentSessionGuid)?.owner)) {
		showNotice("Starting background runner and delivering your message…", "info");
	}
	return true;
}

sendBtnEl.onclick = () => {
	// If it cannot be sent, the text stays in the box, where it is saved as a draft.
	if (!sendMessage(messageInputEl.value.trim())) return;
	messageInputEl.value = "";
	saveDraft();
	updateComposerHeight();
};

abortBtnEl.onclick = () => {
	if (!currentSessionGuid) return;
	closeHeaderMenu();
	currentSession.abortRequested = true;
	sendControlAction("abort");
};

messageInputEl.onkeydown = (event) => {
	if (event.isComposing || event.keyCode === 229) return;
	if (event.key === "Enter" && !event.shiftKey) {
		event.preventDefault();
		if (sendBtnEl.disabled) return;
		sendBtnEl.onclick();
	}
};

messageInputEl.addEventListener("input", () => {
	saveDraft();
	updateComposerHeight();
});
setInterval(checkConnection, HEARTBEAT_MS);
document.addEventListener("visibilitychange", () => {
	if (document.hidden) stopExpectingReply();
	else checkConnection();
});
window.addEventListener("online", () => {
	if (isAuthenticated) checkConnection();
	else void refreshAuthState({ connectWhenAuthenticated: true, suppressNotice: true, keepCurrentOnError: true });
});
// Another tab confirmed, retried or discarded a message.
window.addEventListener("storage", (event) => {
	if (!event.key?.startsWith(OUTBOX_PREFIX)) return;
	outbox = loadOutbox();
	refreshOutboxUi();
});
composerEl.addEventListener("click", (event) => {
	if (event.target === composerEl) messageInputEl.focus();
});

messagesEl.addEventListener("scroll", () => {
	stickToBottom = isNearBottom();
	scrollBottomBtnEl.hidden = stickToBottom;
});

// The composer floats over the transcript, so reserve exactly the space it covers.
if (typeof ResizeObserver === "function") {
	new ResizeObserver(() => {
		mainEl.style.setProperty("--dock-height", `${composerDockEl.offsetHeight}px`);
		if (stickToBottom) scrollMessagesToBottom();
	}).observe(composerDockEl);
}

document.addEventListener("click", (event) => {
	if (headerMenuEl?.open && !headerMenuEl.contains(event.target)) {
		closeHeaderMenu();
	}
	if (modelControlsEl.open && !modelControlsEl.contains(event.target)) {
		modelControlsEl.open = false;
	}
});

window.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && bodyEl.classList.contains("auth-open")) {
		closeAuthModal();
		return;
	}
	if (event.key === "Escape" && bodyEl.classList.contains("installation-open")) {
		closeInstallationModal();
		return;
	}
	if (event.key === "Escape" && bodyEl.classList.contains("confirm-open")) {
		closeConfirmModal();
		return;
	}
	if (event.key === "Escape" && headerMenuEl?.open) {
		closeHeaderMenu();
		return;
	}
	if (event.key === "Escape" && modelControlsEl.open) {
		modelControlsEl.open = false;
		return;
	}
	if (event.key === "Escape" && bodyEl.classList.contains("sidebar-open")) {
		closeSidebar();
	}
});

modelControlsEl.addEventListener("toggle", () => {
	// Opening the picker is the request to see the choices; the button stays for reloading them.
	const [reloadBtn, modelSelect] = modelPickerRoot.children;
	if (modelControlsEl.open && !modelSelect.options.length) reloadBtn.click();
});

window.addEventListener("resize", () => {
	updateControls();
	updateComposerHeight();
	if (stickToBottom) {
		requestAnimationFrame(() => scrollMessagesToBottom());
	}
});

MOBILE_MEDIA.addEventListener?.("change", () => {
	if (!MOBILE_MEDIA.matches) closeSidebar();
	updateControls();
});
