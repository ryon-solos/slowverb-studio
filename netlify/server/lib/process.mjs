/* Child-process helpers. No shell is ever used. */
import { spawn } from "node:child_process";

export class CommandError extends Error {
  constructor(command, code, stderr, signal = null) {
    super(`${command} exited with code ${code ?? "unknown"}${signal ? ` (${signal})` : ""}`);
    this.name = "CommandError";
    this.command = command;
    this.exitCode = code;
    this.stderr = stderr || "";
    this.signal = signal;
  }
}

export class TimeoutError extends Error {
  constructor(command, timeoutMs) {
    super(`${command} timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = "TimeoutError";
    this.command = command;
    this.code = "TIMEOUT";
    this.status = 504;
  }
}

const MAX_CAPTURE = 1024 * 1024;

function append(current, chunk) {
  const next = current + chunk;
  return next.length > MAX_CAPTURE ? next.slice(-MAX_CAPTURE) : next;
}

export function runCommand(command, args, { timeoutMs = 600000, cwd = null, env = null, allowFailure = false } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(command, args, {
      cwd: cwd || undefined,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout = append(stdout, chunk.toString());
    });
    child.stderr.on("data", (chunk) => {
      stderr = append(stderr, chunk.toString());
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new TimeoutError(command, timeoutMs));
        return;
      }
      if (code === 0 || allowFailure) {
        resolve({ code, stdout, stderr });
        return;
      }
      reject(new CommandError(command, code, stderr, signal));
    });
  });
}

export async function probeDuration(ffmpeg, file) {
  const result = await runCommand(ffmpeg, ["-hide_banner", "-nostdin", "-i", file], {
    timeoutMs: 30000,
    allowFailure: true,
  });
  const text = `${result.stdout}\n${result.stderr}`;
  const match = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) {
    // Some builds prefix the whole input section; fail clearly instead of guessing.
    throw new Error("Could not read media duration from FFmpeg output.");
  }
  const [, hours, minutes, seconds] = match;
  const total = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error("Media duration is zero or invalid.");
  }
  return total;
}

export function tail(text, max = 1500) {
  const value = String(text || "").trim();
  return value.length > max ? `…${value.slice(-max)}` : value;
}
