import { closeSync, constants, openSync, writeSync } from "node:fs";

const LOG_FILE = process.env.TOILET_PI_CLAUDE_LOG;
const LOG_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);

/** Append one line to a log file using O_NOFOLLOW (when supported) and 0o600 permissions. */
export function appendLogLine(filePath, line) {
	if (!filePath) return;
	let fd;
	try {
		fd = openSync(filePath, LOG_FLAGS, 0o600);
		writeSync(fd, line, undefined, "utf8");
	} catch {
		// logging must never break the bridge or hook
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error
			}
		}
	}
}

/** stderr (Claude Code's debug log keeps little of it), plus TOILET_PI_CLAUDE_LOG when set. */
export function log(text) {
	const line = `[toilet-pi] ${new Date().toISOString()} ${text}\n`;
	process.stderr.write(line);
	if (LOG_FILE) appendLogLine(LOG_FILE, line);
}

export const logToFile = LOG_FILE !== undefined && LOG_FILE !== "";
