import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const UNSAFE_ARG_RE = /[\r\n\0]/;

function isExistingFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getEnvCaseInsensitive(env, key) {
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env || {})) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function resolveWindowsCommand(command, env) {
  const pathextRaw = getEnvCaseInsensitive(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD";
  const pathexts = pathextRaw
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);
  const hasExt = Boolean(path.extname(command));
  const hasPathSep = /[\\/]/.test(command) || /^[A-Za-z]:/.test(command);

  const checkDir = (dir, name) => {
    const candidates = hasExt
      ? [path.join(dir, name)]
      : pathexts.map((ext) => path.join(dir, `${name}${ext}`));
    for (const candidate of candidates) {
      if (isExistingFile(candidate)) return path.resolve(candidate);
    }
    return null;
  };

  if (hasPathSep) {
    const candidates = hasExt
      ? [command]
      : pathexts.map((ext) => `${command}${ext}`);
    for (const candidate of candidates) {
      if (isExistingFile(candidate)) return path.resolve(candidate);
    }
    return null;
  }

  const pathValue = getEnvCaseInsensitive(env, "PATH") || "";
  for (const rawEntry of pathValue.split(";")) {
    const entry = rawEntry.trim().replace(/^"|"$/g, "");
    if (!entry || entry === "." || entry === ".\\" || entry === "./") continue;
    const found = checkDir(entry, command);
    if (found) return found;
  }
  return null;
}

function resolveNodeCmdShim(shimPath) {
  let content;
  try {
    const info = statSync(shimPath);
    if (!info.isFile() || info.size > 32 * 1024) return null;
    content = readFileSync(shimPath, "utf8");
  } catch {
    return null;
  }

  const shimDir = path.dirname(shimPath);
  const siblingNode = path.join(shimDir, "node.exe");
  const defaultNode = isExistingFile(siblingNode)
    ? siblingNode
    : !process.versions.bun
      ? process.execPath
      : "node";

  // 1. Standard npm cmd-shim (v3+): endLocal & ... & "%_prog%"  "%dp0%\...\cli.js" %*
  const npmV3Match = content.match(
    /endLocal\s*&\s*goto\s+#_undefined_#.*?"%_prog%"\s+"%dp0%[\\/]([^"]+\.(?:[cm]?js))"\s+%\*\s*$/im,
  );
  if (npmV3Match) {
    const scriptPath = path.resolve(shimDir, npmV3Match[1]);
    if (isExistingFile(scriptPath)) {
      return { execPath: defaultNode, args: [scriptPath] };
    }
  }

  // 2. Older npm cmd-shim: "%~dp0\node.exe"  "%~dp0\...\cli.js" %*
  const npmV2Match = content.match(
    /@IF\s+EXIST\s+"%~dp0\\node\.exe"[\s\S]*?"%~dp0[\\/]([^"]+\.(?:[cm]?js))"\s+%\*/i,
  );
  if (npmV2Match) {
    const scriptPath = path.resolve(shimDir, npmV2Match[1]);
    if (isExistingFile(scriptPath)) {
      return { execPath: defaultNode, args: [scriptPath] };
    }
  }

  // 3. Simple direct node shim: @ECHO off \n "<node.exe>" "%~dp0\script.js" %*
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^@?echo\s+off$/i.test(line));
  if (lines.length === 1) {
    const simpleMatch = lines[0].match(
      /^"([^"]+)"\s+"%~dp0[\\/]?([^"]+\.(?:[cm]?js))"\s+%\*$/i,
    );
    if (simpleMatch) {
      const explicitNode = simpleMatch[1];
      const scriptPath = path.resolve(shimDir, simpleMatch[2]);
      if (isExistingFile(scriptPath)) {
        const execPath = isExistingFile(explicitNode) ? explicitNode : defaultNode;
        return { execPath, args: [scriptPath] };
      }
    }
  }

  return null;
}

/**
 * Spawn a configured agent runtime.
 *
 * Rejects CR/LF/NUL in command/arguments and safely handles Windows .cmd/.bat
 * shims without exposing arguments to cmd.exe %VAR% expansion or metacharacter
 * injection.
 */
export function spawnRuntimeCommand(command, args = [], options = {}) {
  if (typeof command !== "string" || !command || UNSAFE_ARG_RE.test(command)) {
    throw new Error("Invalid runtime command");
  }
  const safeArgs = args === undefined ? [] : args;
  if (
    !Array.isArray(safeArgs) ||
    safeArgs.some((arg) => typeof arg !== "string" || UNSAFE_ARG_RE.test(arg))
  ) {
    throw new Error("Invalid runtime arguments");
  }

  const spawnOptions = { ...options, shell: false };
  if (process.platform !== "win32") {
    return spawn(command, safeArgs, spawnOptions);
  }

  const env = spawnOptions.env || process.env;
  const resolved = resolveWindowsCommand(command, env);
  if (!resolved) {
    return spawn(command, safeArgs, spawnOptions);
  }

  const ext = path.extname(resolved).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") {
    return spawn(resolved, safeArgs, spawnOptions);
  }

  const nodeShim = resolveNodeCmdShim(resolved);
  if (nodeShim) {
    return spawn(nodeShim.execPath, [...nodeShim.args, ...safeArgs], spawnOptions);
  }

  // Fallback for custom non-node .cmd/.bat shims: invoke cmd.exe with /d /v:off /s /c
  // and pass command + arguments via environment variables so %, !, &, |, <, >, ^, spaces
  // are never interpreted as shell metacharacters.
  if (resolved.includes('"') || safeArgs.some((arg) => arg.includes('"'))) {
    throw new Error("Unsafe double quote argument for Windows batch shim");
  }
  const systemRoot =
    getEnvCaseInsensitive(env, "SystemRoot") ||
    getEnvCaseInsensitive(env, "WINDIR") ||
    process.env.SystemRoot ||
    "C:\\Windows";
  const cmdExe = path.join(systemRoot, "System32", "cmd.exe");
  const cmdEnv = { ...env, _TOILET_PI_CMD: resolved };
  const argRefs = safeArgs.map((arg, index) => {
    const key = `_TOILET_PI_ARG_${index}`;
    cmdEnv[key] = arg;
    return `"%${key}%"`;
  });
  const inner = [`"%_TOILET_PI_CMD%"`, ...argRefs].join(" ");
  return spawn(cmdExe, ["/d", "/v:off", "/s", "/c", `"${inner}"`], {
    ...spawnOptions,
    env: cmdEnv,
    windowsVerbatimArguments: true,
  });
}
