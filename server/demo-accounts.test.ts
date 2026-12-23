// Demo accounts have public passwords, so they must never exist outside development.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";

const ADMIN = { ADMIN_EMAIL: "owner@example.test", ADMIN_PASSWORD: "a-long-test-password" };
const DEMO_LOGIN = { email: "customer1@eliteshop.com", password: "Customer123!" };

// The storage singleton is created on import, so the environment comes first
Object.assign(process.env, { NODE_ENV: "production", SESSION_SECRET: "test-secret", ...ADMIN });
const { MemStorage } = await import("./storage");
const { registerRoutes } = await import("./routes");

function createStorage(env: Record<string, string | undefined>) {
  const saved = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return new MemStorage();
  } finally {
    process.env = saved;
  }
}

let server: Server;
let base = "";

before(async () => {
  const app = express();
  app.use(express.json());
  server = await registerRoutes(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => {
  server.close(() => resolve());
  server.closeAllConnections();
}));

const post = (path: string, body: unknown, cookie = "") =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });

for (const NODE_ENV of ["production", undefined, "staging"]) {
  test(`NODE_ENV=${NODE_ENV}: only the configured admin exists`, async () => {
    const storage = createStorage({ NODE_ENV });
    const users = await storage.getAllUsers();
    assert.deepEqual(users.map((user) => [user.email, user.role]), [[ADMIN.ADMIN_EMAIL, "admin"]]);
    assert.equal(await storage.authenticateUser(DEMO_LOGIN.email, DEMO_LOGIN.password), undefined);
    assert.ok(await storage.authenticateUser(ADMIN.ADMIN_EMAIL, ADMIN.ADMIN_PASSWORD));
  });
}

test("the catalogue stays and belongs to the admin, without demo orders", async () => {
  const storage = createStorage({});
  const [admin] = await storage.getAllUsers();
  const products = await storage.getProducts();
  assert.ok(products.length > 0);
  assert.ok(products.every((product) => product.sellerId === admin.id));
  assert.ok((await storage.getCategories()).length > 0);
  assert.deepEqual(await storage.getOrders(), []);
});

test("startup fails without a safe admin account and does not print the password", () => {
  for (const env of [
    { ADMIN_EMAIL: undefined },
    { ADMIN_PASSWORD: undefined },
    { ADMIN_EMAIL: "not-an-email" },
    { ADMIN_PASSWORD: "too-short" },
    { ADMIN_PASSWORD: DEMO_LOGIN.password },
  ]) {
    assert.throws(() => createStorage(env), (error: Error) => {
      assert.match(error.message, /ADMIN_EMAIL|ADMIN_PASSWORD/, JSON.stringify(Object.keys(env)));
      assert.doesNotMatch(error.message, /too-short|Customer123/);
      return true;
    });
  }
});

test("development keeps the demo accounts and needs no admin settings", async () => {
  const storage = createStorage({ NODE_ENV: "development", ADMIN_EMAIL: undefined, ADMIN_PASSWORD: undefined });
  assert.ok(await storage.authenticateUser(DEMO_LOGIN.email, DEMO_LOGIN.password));
  assert.ok((await storage.getOrders()).length > 0);
});

test("demo sign-in is rejected over HTTP and the seed endpoint is closed", async () => {
  assert.equal((await post("/api/auth/login", DEMO_LOGIN)).status, 401);
  const login = await post("/api/auth/login", { email: ADMIN.ADMIN_EMAIL, password: ADMIN.ADMIN_PASSWORD });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  assert.equal((await post("/api/seed", {}, cookie)).status, 404);
});
