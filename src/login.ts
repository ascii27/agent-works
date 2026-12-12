import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The board's username and password (ASC-165), so it opens on a phone or any browser without the web-key link.
 * Only a salted scrypt hash is kept, in <data folder>/web-login.json (0600). One user for now; Google sign-in later.
 */
export type Login = { user: string; salt: string; hash: string };

export const LOGIN_FILE = "web-login.json";
export const DEFAULT_USER = "michael";
export const MIN_PASSWORD = 8;
const KEYLEN = 32;

export function readLogin(home: string): Login | null {
  const file = join(home, LOGIN_FILE);
  if (!existsSync(file)) return null;
  try {
    const l = JSON.parse(readFileSync(file, "utf8"));
    return typeof l?.user === "string" && typeof l?.salt === "string" && typeof l?.hash === "string" ? l : null;
  } catch {
    return null;
  }
}

/** Why this username/password can't be used, or null when they're fine. */
export function loginProblem(user: string, password: string): string | null {
  if (!/^[a-z0-9._@-]{1,64}$/i.test(user)) return "Use letters, numbers, dots, dashes or @ for the username.";
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters for the password.`;
  if (password.length > 256) return "That password is too long.";
  return null;
}

export function setLogin(home: string, user: string, password: string): Login {
  const problem = loginProblem(user, password);
  if (problem) throw new Error(problem);
  const salt = randomBytes(16).toString("hex");
  const login = { user, salt, hash: scryptSync(password, salt, KEYLEN).toString("hex") };
  mkdirSync(home, { recursive: true });
  const file = join(home, LOGIN_FILE);
  writeFileSync(file + ".tmp", JSON.stringify(login) + "\n", { mode: 0o600 });
  renameSync(file + ".tmp", file);
  return login;
}

export function passwordMatches(login: Login, user: string, password: string): boolean {
  if (password.length > 256) return false;
  const got = scryptSync(password, login.salt, KEYLEN);
  const ok = timingSafeEqual(got, Buffer.from(login.hash, "hex"));
  return ok && user.trim().toLowerCase() === login.user.toLowerCase();
}

/**
 * A signed-in browser's cookie: the user and an HMAC (by the web key) over the user and password hash. Changing the
 * password or deleting the web key signs every browser out.
 */
export function sessionToken(key: string, login: Login): string {
  const mac = createHmac("sha256", key).update(`${login.user}\n${login.hash}`).digest("hex");
  return `${Buffer.from(login.user).toString("base64url")}.${mac}`;
}

export function tokenMatches(token: string | undefined, key: string, login: Login | null): boolean {
  if (!token || !login) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(sessionToken(key, login));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Slows password guessing: at most `max` failed sign-ins per window, across all browsers. */
export class LoginThrottle {
  private fails: number[] = [];
  private max: number;
  private windowMs: number;
  private now: () => number;
  constructor(max = 10, windowMs = 15 * 60_000, now = () => Date.now()) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }
  private prune() {
    const cutoff = this.now() - this.windowMs;
    this.fails = this.fails.filter((t) => t > cutoff);
  }
  blocked(): boolean {
    this.prune();
    return this.fails.length >= this.max;
  }
  fail() {
    this.fails.push(this.now());
  }
}
