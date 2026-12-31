// The plain JavaScript modules of toilet-pi that the agent reuses.

declare module "*/runner-socket.js" {
	export function createRunnerSocketFactory(options: {
		log: (text: string) => void;
		lookup?: import("node:net").LookupFunction;
		now?: () => number;
		connectTimeoutMs?: number;
	}): (url: string) => import("ws").default;
	export interface RunnerConnection {
		connect(force?: boolean, forceReason?: string): Promise<void>;
		disconnect(reason?: string): void;
		scheduleReconnect(explicitDelayMs?: number | null): void;
		send(payload: unknown): boolean;
		isOpen(): boolean;
		getSocket(): import("ws").default | null;
		getAttempt(): number;
		resetAttempt(): void;
	}
	export function createRunnerConnection(options: {
		createSocket?: (url: string) => import("ws").default;
		getUrl: () => string | null | undefined | Promise<string | null | undefined>;
		canConnect?: () => boolean;
		onBeforeConnect?: (info: { attempt: number; url: string }) => void;
		onOpen?: (socket: import("ws").default) => void | Promise<void>;
		onMessage?: (message: Record<string, unknown>, socket: import("ws").default) => void | Promise<void>;
		onClose?: (info: { code: number; reason: string; lifetimeMs: number; lastPongAgeMs: number | null }) => number | false | void | Promise<number | false | void>;
		onMissingUrl?: () => number | boolean | void | Promise<number | boolean | void>;
		onError?: (error: unknown, phase: string) => void;
		onSendError?: (error: unknown) => void;
		onReconnectScheduled?: (delayMs: number) => void;
		log?: (text: string) => void;
		pingMs?: number;
		pongMs?: number;
		maxReconnectMs?: number;
		uptimeResetMs?: number;
		unrefTimers?: boolean;
	}): RunnerConnection;
}

declare module "*/background-launcher.js" {
	export function createBackgroundLauncher(options: {
		getConnectUrl: () => string | undefined | null;
		hostId: string;
		extensionPath: string;
		env?: NodeJS.ProcessEnv;
		runtime?: "pi" | "omp";
		getDefaultRuntime?: () => "pi" | "omp";
	}): { start(message: Record<string, unknown>): Promise<{ pid: number }> };
}

declare module "*/toilet-pi-config.js" {
	export function readToiletPiConfig(agentDir?: string): Promise<{ serverUrl: string; token: string } | null>;
	export function parseToiletPiInput(input: string): { serverUrl: string; token: string };
	export function buildConnectUrl(config: { serverUrl: string; token: string }): string;
	export function redactUrlTokens(value: string): string;
	export function getAgentDir(): string;
	export function writeToiletPiConfig(config: { serverUrl: string; token: string }, agentDir?: string): Promise<{ serverUrl: string; token: string }>;
	export function toBrowserBaseUrl(serverUrl: string): string;
}

declare module "*/history-page.js" {
	export function buildEarlierPage(
		messages: Record<string, unknown>[],
		options: { source?: string; complete?: boolean; leafId?: string | null; before: string; last?: number },
	): ReturnType<typeof buildHistoryPage>;
	export function buildHistoryPage(
		entries: unknown[],
		options?: { source?: string; complete?: boolean; leafId?: string | null; since?: string; last?: number },
	): {
		source: string;
		sanitized: true;
		complete: boolean;
		truncated: boolean;
		leafId: string | null;
		nextCursor: string | null;
		hasMore: boolean;
		messages: Record<string, unknown>[];
	};
}

declare module "*/model-control.js" {
	export function createModelController(deps: {
		pi: unknown;
		getContext: () => unknown;
		loadThinkingLevels: () => Promise<unknown>;
		hasPendingInput?: () => boolean;
	}): {
		run(request: Record<string, unknown>): Promise<Record<string, unknown>>;
		configuration(): { provider: string | null; modelId: string | null; thinkingLevel: string | null };
		isConfiguring(): boolean;
	};
}

declare module "*/cli/client.js" {
	export class ControlError extends Error {
		constructor(code: string, message: string);
		readonly code: string;
	}
	export function authenticateAdmin(options: { serverUrl: string; token: string; timeoutMs?: number }): Promise<{ serverUrl: string; cookie: string; expiresAt?: number }>;
	export class ToiletPiClient {
		constructor(options: {
			serverUrl: string;
			token?: string;
			orchestratorToken?: string;
			sessionCookie?: string;
			timeoutMs?: number;
		});
		overview: { hosts: HubHost[]; capabilities?: string[] } | null;
		connect(): Promise<this>;
		request(sessionGuid: string, operation: string, selection?: Record<string, unknown>): Promise<Record<string, unknown>>;
		control(operation: string, fields?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
		waitInput(sessionGuid: string, inputId: string): Promise<HubInput>;
		snapshot(sessionGuid: string): Promise<Record<string, unknown>>;
		close(): void;
	}
	export type HubInput = { inputId: string; sessionGuid: string; state: string; updatedAt: number };
	export type HubSession = {
		sessionGuid: string;
		sessionName: string | null;
		cwd: string | null;
		busy: boolean;
		owner: string | null;
		runnerStatus: string | null;
		model: string | null;
		queuedInputCount: number;
		updatedAt: number;
	};
	export type HubHost = { hostId: string; hostname: string; connected: boolean; canLaunch?: boolean; sessions: HubSession[] };
}

declare module "*/cli/auth.js" {
	export function createAuthStore(file?: string): {
		path: string;
		read(): Promise<{ serverUrl: string; cookie: string; expiresAt?: number } | null>;
		write(value: { serverUrl: string; cookie: string; expiresAt?: number }): Promise<void>;
	};
	export function promptLogin(label: string, options?: { secret?: boolean }): Promise<string>;
	export function resolveCredentials(
		input: { serverUrl?: string; token?: string; orchestratorToken?: string },
		store: ReturnType<typeof createAuthStore>,
	): Promise<{ serverUrl: string; token?: string; orchestratorToken?: string; sessionCookie?: string }>;
}
