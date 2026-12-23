import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { SafeUser, User } from "@shared/schema";

const KEY_LENGTH = 64;

// Stored format: scrypt$<salt>$<hash>
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("base64url");
  return `scrypt$${salt}$${scryptSync(password, salt, KEY_LENGTH).toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  return expected.length === KEY_LENGTH && timingSafeEqual(scryptSync(password, salt, KEY_LENGTH), expected);
}

export function toSafeUser(user: User): SafeUser {
  const { password: _password, ...safeUser } = user;
  return safeUser;
}
