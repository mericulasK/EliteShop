// Access control tests. Run with: npm test
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { registerRoutes } from "./routes";
import { storage } from "./storage";

const PASSWORD = "test-password-1";
let server: Server;
let base = "";
const ids: Record<string, number> = {};

// Minimal HTTP client that keeps the session cookie, like a browser does
class Client {
  cookie = "";

  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) this.cookie = setCookie.split(";")[0];
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, text, json, setCookie };
  }
}

async function loginAs(name: string) {
  const client = new Client();
  const res = await client.call("POST", "/api/auth/login", { email: `${name}@example.test`, password: PASSWORD });
  assert.equal(res.status, 200, `login as ${name}`);
  return client;
}

async function addUser(name: string, role: "admin" | "seller" | "customer", isApproved = false) {
  const user = await storage.createUser({
    username: name,
    email: `${name}@example.test`,
    password: PASSWORD,
    firstName: name,
    lastName: "Test",
    role,
    isApproved,
  });
  ids[name] = user.id;
}

const address = { firstName: "A", lastName: "B", street: "S 1", city: "C", state: "ST", zipCode: "1", country: "X", phone: "" };
const order = (extra: object = {}) => ({
  items: [{ productId: 1, quantity: 2 }],
  shippingAddress: address,
  paymentMethod: "card",
  ...extra,
});

before(async () => {
  await addUser("t-admin", "admin", true);
  await addUser("t-seller", "seller", true);
  await addUser("t-seller2", "seller", true);
  await addUser("t-pending", "seller", false);
  await addUser("t-alice", "customer");
  await addUser("t-bob", "customer");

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

test("public catalogue stays open", async () => {
  const guest = new Client();
  for (const path of ["/api/products", "/api/products/1", "/api/products/featured", "/api/categories", "/api/cart"]) {
    assert.equal((await guest.call("GET", path)).status, 200, path);
  }
});

test("guests get 401 on every protected endpoint", async () => {
  const guest = new Client();
  const id = ids["t-alice"];
  const calls: [string, string][] = [
    ["POST", "/api/seed"],
    ["GET", "/api/admin/overview"], ["GET", "/api/admin/stats"], ["GET", "/api/admin/users"],
    ["POST", "/api/admin/users"], ["PUT", `/api/admin/users/${id}`], ["DELETE", `/api/admin/users/${id}`],
    ["GET", "/api/admin/orders"], ["PUT", "/api/admin/orders/1/status"], ["GET", "/api/admin/seller-applications"],
    ["POST", `/api/admin/seller-applications/${id}/approve`], ["GET", "/api/admin/statistics"], ["GET", "/api/admin/activities"],
    ["GET", "/api/seller/stats/2"], ["GET", "/api/seller/products/2"], ["GET", "/api/seller/orders/2"],
    ["GET", "/api/seller/reviews/2"], ["GET", "/api/seller/profile/2"], ["PUT", "/api/seller/profile/2"],
    ["GET", "/api/seller/analytics/2"], ["GET", "/api/seller/promotions/2"], ["POST", "/api/seller/promotions"],
    ["POST", "/api/seller/products"], ["PUT", "/api/seller/products/1"], ["DELETE", "/api/seller/products/1"],
    ["PUT", "/api/seller/orders/1/status"], ["POST", "/api/seller/reviews/1/reply"],
    ["POST", "/api/products"], ["PUT", "/api/products/1"], ["DELETE", "/api/products/1"],
    ["POST", "/api/orders"], ["GET", "/api/orders"], ["GET", `/api/orders/user/${id}`],
    ["POST", "/api/orders/1/reorder"], ["GET", "/api/orders/1/status"],
    ["GET", `/api/reviews/user/${id}`], ["POST", "/api/reviews"],
    ["GET", `/api/customer/profile/${id}`], ["PUT", `/api/customer/profile/${id}`],
    ["GET", `/api/customer/orders/${id}`], ["GET", `/api/customer/reviews/${id}`], ["POST", "/api/customer/reviews"],
    ["GET", "/api/auth/me"],
  ];
  for (const [method, path] of calls) {
    const res = await guest.call(method, path, method === "GET" || method === "DELETE" ? undefined : {});
    assert.equal(res.status, 401, `${method} ${path}`);
  }
});

test("customers and sellers cannot use admin endpoints", async () => {
  for (const name of ["t-alice", "t-seller"]) {
    const client = await loginAs(name);
    assert.equal((await client.call("GET", "/api/admin/users")).status, 403, name);
    assert.equal((await client.call("DELETE", `/api/admin/users/${ids["t-bob"]}`)).status, 403, name);
    assert.equal((await client.call("POST", "/api/seed", {})).status, 403, name);
    assert.equal((await client.call("PUT", "/api/products/1", { price: "1.00" })).status, 403, name);
  }
});

test("session cookie is HttpOnly and SameSite, and logout ends the session", async () => {
  const client = new Client();
  const res = await client.call("POST", "/api/auth/login", { email: "t-alice@example.test", password: PASSWORD });
  assert.match(res.setCookie ?? "", /HttpOnly/i);
  assert.match(res.setCookie ?? "", /SameSite=Lax/i);
  assert.equal((await client.call("GET", "/api/auth/me")).json.user.id, ids["t-alice"]);
  const oldCookie = client.cookie;
  assert.equal((await client.call("POST", "/api/auth/logout", {})).status, 200);
  client.cookie = oldCookie;
  assert.equal((await client.call("GET", "/api/auth/me")).status, 401);
});

test("login replaces the session id", async () => {
  const client = new Client();
  await client.call("POST", "/api/cart", { productId: 1, quantity: 1 });
  const guestCookie = client.cookie;
  assert.notEqual(guestCookie, "");
  await client.call("POST", "/api/auth/login", { email: "t-alice@example.test", password: PASSWORD });
  assert.notEqual(client.cookie, guestCookie);
  assert.equal((await client.call("GET", "/api/cart")).json.length, 1, "cart survives login");
});

test("passwords are hashed and never returned", async () => {
  const stored = await storage.getUser(ids["t-alice"]);
  assert.ok(stored && !stored.password.includes(PASSWORD));

  const admin = await loginAs("t-admin");
  const alice = await loginAs("t-alice");
  await alice.call("POST", "/api/orders", order());
  const responses = [
    await admin.call("GET", "/api/admin/users"),
    await admin.call("GET", "/api/admin/orders"),
    await admin.call("GET", "/api/admin/seller-applications"),
    await admin.call("PUT", `/api/admin/users/${ids["t-bob"]}`, { address: "New" }),
    await alice.call("GET", `/api/orders/user/${ids["t-alice"]}`),
    await alice.call("GET", `/api/customer/orders/${ids["t-alice"]}`),
    await alice.call("PUT", `/api/customer/profile/${ids["t-alice"]}`, { address: "New" }),
    await alice.call("GET", "/api/auth/me"),
  ];
  for (const [i, res] of responses.entries()) {
    assert.equal(res.status, 200, `response ${i}`);
    assert.doesNotMatch(res.text, /"password"|scrypt/, `response ${i}`);
  }
});

test("built-in demo accounts are hashed too", async () => {
  for (const user of await storage.getAllUsers()) {
    assert.match(user.password, /^scrypt\$/, user.username);
  }
});

test("registration cannot create admins or approved sellers", async () => {
  const data = (name: string, extra: object) => ({
    username: name, email: `${name}@example.test`, password: PASSWORD, firstName: "N", lastName: "U", ...extra,
  });
  assert.equal((await new Client().call("POST", "/api/auth/register", data("r-admin", { role: "admin" }))).status, 400);
  assert.equal(await storage.getUserByEmail("r-admin@example.test"), undefined);

  // The sign-up form sends capitalised roles
  const seller = await new Client().call("POST", "/api/auth/register", data("r-seller", { role: "Seller", companyName: "Co", isApproved: true }));
  assert.equal(seller.status, 200);
  assert.equal(seller.json.user.role, "seller");
  assert.equal(seller.json.user.isApproved, false);

  const customer = new Client();
  assert.equal((await customer.call("POST", "/api/auth/register", data("r-customer", { role: "Customer" }))).status, 200);
  assert.equal((await customer.call("GET", "/api/auth/me")).json.user.role, "customer");

  assert.equal((await new Client().call("POST", "/api/auth/register", data("r-customer", { role: "customer" }))).status, 409);
});

test("profile update cannot change role, approval or password", async () => {
  const alice = await loginAs("t-alice");
  const before = await storage.getUser(ids["t-alice"]);
  const res = await alice.call("PUT", `/api/customer/profile/${ids["t-alice"]}`, {
    firstName: "Changed", role: "admin", isApproved: true, password: "x", id: 1,
  });
  assert.equal(res.status, 200);
  const saved = await storage.getUser(ids["t-alice"]);
  assert.equal(saved?.firstName, "Changed");
  assert.equal(saved?.role, "customer");
  assert.equal(saved?.isApproved, before?.isApproved);
  assert.equal(saved?.password, before?.password);
});

test("users only reach their own records", async () => {
  const alice = await loginAs("t-alice");
  const bob = await loginAs("t-bob");
  const created = await alice.call("POST", "/api/orders", order());
  assert.equal(created.status, 200);

  for (const path of ["/api/orders/user/", "/api/customer/orders/", "/api/customer/profile/", "/api/customer/reviews/", "/api/reviews/user/"]) {
    assert.equal((await bob.call("GET", path + ids["t-alice"])).status, 403, path);
    assert.equal((await alice.call("GET", path + ids["t-alice"])).status, 200, path);
  }
  assert.equal((await bob.call("PUT", `/api/customer/profile/${ids["t-alice"]}`, { firstName: "Hacked" })).status, 403);
  assert.equal((await bob.call("POST", `/api/orders/${created.json.id}/reorder`, {})).status, 404);
  assert.equal((await bob.call("GET", `/api/orders/${created.json.id}/status`)).status, 404);
  const listed = (await bob.call("GET", `/api/orders?userId=${ids["t-alice"]}`)).json;
  assert.ok(listed.every((o: any) => o.userId === ids["t-bob"]));
});

test("order owner and total come from the server", async () => {
  const alice = await loginAs("t-alice");
  const product = await storage.getProduct(1);
  assert.ok(product);
  const subtotal = Number(product.price) * 2;
  const expected = (subtotal * 1.08 + (subtotal > 100 ? 0 : 9.99)).toFixed(2);

  const res = await alice.call("POST", "/api/orders", order({ total: 1, userId: ids["t-bob"], items: [{ productId: 1, quantity: 2, price: 0.01 }] }));
  assert.equal(res.status, 200);
  assert.equal(res.json.userId, ids["t-alice"]);
  assert.equal(res.json.totalAmount, expected);
  const saved = await storage.getOrder(res.json.id);
  assert.equal(saved?.items[0].unitPrice, product.price);
  assert.equal(saved?.items[0].sellerId, product.sellerId);

  for (const items of [[], [{ productId: 1, quantity: 0 }], [{ productId: 1, quantity: -5 }], [{ productId: 1, quantity: 1.5 }], [{ productId: 999999, quantity: 1 }]]) {
    assert.equal((await alice.call("POST", "/api/orders", order({ items }))).status, 400, JSON.stringify(items));
  }
});

test("carts are private to the session", async () => {
  const one = new Client();
  const two = new Client();
  const item = (await one.call("POST", "/api/cart", { productId: 1, quantity: 1, sessionId: "shared", userId: 1 })).json;
  assert.equal((await one.call("GET", "/api/cart?sessionId=anything")).json.length, 1);
  assert.equal((await two.call("GET", "/api/cart?sessionId=shared")).json.length, 0);
  assert.equal((await two.call("GET", "/api/cart?userId=1")).json.length, 0);
  assert.equal((await two.call("PUT", `/api/cart/${item.id}`, { quantity: 9 })).status, 404);
  assert.equal((await two.call("DELETE", `/api/cart/${item.id}`)).status, 404);
  assert.equal((await one.call("PUT", `/api/cart/${item.id}`, { quantity: 3 })).json.quantity, 3);
  assert.equal((await one.call("DELETE", "/api/cart")).status, 200);
  assert.equal((await one.call("GET", "/api/cart")).json.length, 0);
});

test("sellers manage only their own products", async () => {
  const seller = await loginAs("t-seller");
  const other = await loginAs("t-seller2");
  const pending = await loginAs("t-pending");
  const body = { name: "Hat", description: "D", price: "10.00", category: "Accessories", sellerId: ids["t-seller2"], rating: "5" };

  assert.equal((await pending.call("POST", "/api/seller/products", body)).status, 403, "unapproved seller");
  assert.equal((await seller.call("POST", "/api/seller/products", { ...body, price: "abc" })).status, 400);
  const created = await seller.call("POST", "/api/seller/products", body);
  assert.equal(created.status, 200);
  assert.equal(created.json.sellerId, ids["t-seller"]);
  assert.notEqual(created.json.rating, "5");

  const path = `/api/seller/products/${created.json.id}`;
  assert.equal((await other.call("PUT", path, { name: "Stolen" })).status, 404);
  assert.equal((await other.call("DELETE", path)).status, 404);
  assert.equal((await other.call("GET", `/api/seller/orders/${ids["t-seller"]}`)).status, 403);
  const updated = await seller.call("PUT", path, { price: "12.50", sellerId: 1 });
  assert.equal(updated.json.price, "12.50");
  assert.equal(updated.json.sellerId, ids["t-seller"]);
  assert.equal((await seller.call("DELETE", path)).status, 200);
});

test("sellers can only update orders that contain their products", async () => {
  const alice = await loginAs("t-alice");
  const seller = await loginAs("t-seller");
  const created = await alice.call("POST", "/api/orders", order());
  assert.equal((await seller.call("PUT", `/api/seller/orders/${created.json.id}/status`, { status: "cancelled" })).status, 404);
  assert.equal((await storage.getOrder(created.json.id))?.status, "pending");
});

test("reviews are written as the signed-in user", async () => {
  const alice = await loginAs("t-alice");
  for (const path of ["/api/reviews", "/api/customer/reviews"]) {
    const res = await alice.call("POST", path, { productId: 1, userId: ids["t-bob"], rating: 5, comment: "ok", sellerReply: "fake" });
    assert.equal(res.status, 200, path);
    assert.equal(res.json.userId, ids["t-alice"]);
    assert.equal(res.json.sellerReply, null);
    assert.equal((await alice.call("POST", path, { productId: 1, rating: 99 })).status, 400);
  }
});

test("role changes and deletion apply to open sessions", async () => {
  await addUser("t-temp", "admin", true);
  const temp = await loginAs("t-temp");
  assert.equal((await temp.call("GET", "/api/admin/stats")).status, 200);
  await storage.updateUser(ids["t-temp"], { role: "customer" });
  assert.equal((await temp.call("GET", "/api/admin/stats")).status, 403);
  await storage.deleteUser(ids["t-temp"]);
  assert.equal((await temp.call("GET", "/api/auth/me")).status, 401);
});

test("admin can reset a password", async () => {
  await addUser("t-reset", "customer");
  const admin = await loginAs("t-admin");
  assert.equal((await admin.call("PUT", `/api/admin/users/${ids["t-reset"]}`, { password: "new-password-2" })).status, 200);
  const login = (password: string) => new Client().call("POST", "/api/auth/login", { email: "t-reset@example.test", password });
  assert.equal((await login(PASSWORD)).status, 401);
  assert.equal((await login("new-password-2")).status, 200);
});

test("repeated failed logins are blocked", async () => {
  await addUser("t-brute", "customer");
  const attempt = (password: string) => new Client().call("POST", "/api/auth/login", { email: "t-brute@example.test", password });
  for (let i = 0; i < 10; i++) assert.equal((await attempt("wrong-password")).status, 401);
  assert.equal((await attempt(PASSWORD)).status, 429);
});

test("production refuses to start without SESSION_SECRET", async () => {
  const { setupAuth } = await import("./auth");
  const { NODE_ENV, SESSION_SECRET } = process.env;
  try {
    process.env.NODE_ENV = "production";
    delete process.env.SESSION_SECRET;
    assert.throws(() => setupAuth(express()), /SESSION_SECRET/);
  } finally {
    if (NODE_ENV === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = NODE_ENV;
    if (SESSION_SECRET !== undefined) process.env.SESSION_SECRET = SESSION_SECRET;
  }
});
