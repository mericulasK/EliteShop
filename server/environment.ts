import { z } from "zod";

// Demo accounts, demo orders and seeding exist only here. An unset NODE_ENV is not development.
export const isDevelopment = () => process.env.NODE_ENV === "development";

const adminEmail = z.string().trim().email();

// Outside development the first admin comes from the environment, because the demo passwords are public
export function readAdminAccount(publicPasswords: string[]) {
  const email = adminEmail.safeParse(process.env.ADMIN_EMAIL);
  if (!email.success) {
    throw new Error("ADMIN_EMAIL must be set to a valid email address (or run with NODE_ENV=development)");
  }
  const password = process.env.ADMIN_PASSWORD ?? "";
  if (password.length < 12) throw new Error("ADMIN_PASSWORD must be set and at least 12 characters long");
  if (publicPasswords.includes(password)) throw new Error("ADMIN_PASSWORD must not be one of the public demo passwords");
  return { email: email.data, password };
}
