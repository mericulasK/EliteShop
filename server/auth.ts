import { randomBytes } from "node:crypto";
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import session from "express-session";
import createMemoryStore from "memorystore";
import { z } from "zod";
import type { User } from "@shared/schema";
import { toSafeUser } from "./password";
import { storage } from "./storage";

declare module "express-session" {
  interface SessionData {
    userId: number;
    cartId: string;
  }
}

const DAY = 24 * 60 * 60 * 1000;

// Sessions live in memory, like the rest of the data: a restart signs everyone out.
export function setupAuth(app: Express) {
  const secret = process.env.SESSION_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("SESSION_SECRET must be set in production");
  }

  const MemoryStore = createMemoryStore(session);
  app.use(
    "/api",
    session({
      name: "eliteshop.sid",
      secret: secret || randomBytes(32).toString("hex"),
      resave: false,
      saveUninitialized: false,
      store: new MemoryStore({ checkPeriod: DAY }),
      // SameSite=Lax keeps other sites from sending state-changing requests with this cookie
      cookie: { httpOnly: true, sameSite: "lax", secure: "auto", maxAge: DAY },
    }),
  );
}

export function currentUser(res: Response): User {
  return res.locals.user;
}

// Returns the reason for refusing, or undefined to allow
type Check = (user: User, req: Request) => string | undefined;

// Reads the user on every request so role changes and deletions apply immediately
function requireUser(check?: Check): RequestHandler {
  return async (req, res, next) => {
    try {
      const user = req.session.userId === undefined ? undefined : await storage.getUser(req.session.userId);
      if (!user) return res.status(401).json({ message: "Authentication required" });
      const refusal = check?.(user, req);
      if (refusal) return res.status(403).json({ message: refusal });
      res.locals.user = user;
      next();
    } catch (error) {
      next(error);
    }
  };
}

const NO_ACCESS = "You do not have access to this resource";

export const requireAuth = requireUser();

export const requireRole = (...roles: User["role"][]) =>
  requireUser((user) => (roles.includes(user.role) ? undefined : NO_ACCESS));

// The id in the URL must be the signed-in user, unless an admin is asking
export const requireSelfOrAdmin = (param: string) =>
  requireUser((user, req) => (user.role === "admin" || user.id === Number(req.params[param]) ? undefined : NO_ACCESS));

export const requireApprovedSeller = requireUser((user) => {
  if (user.role === "admin") return undefined;
  if (user.role !== "seller") return NO_ACCESS;
  return user.isApproved ? undefined : "Seller account is pending approval";
});

// Counts attempts per key in a fixed window
function createLimiter(limit: number, windowMs: number) {
  const attempts = new Map<string, { count: number; resetAt: number }>();
  return {
    blocked(key: string) {
      const entry = attempts.get(key);
      return !!entry && entry.resetAt > Date.now() && entry.count >= limit;
    },
    add(key: string) {
      const now = Date.now();
      attempts.forEach((entry, k) => entry.resetAt <= now && attempts.delete(k));
      const entry = attempts.get(key);
      if (entry) entry.count++;
      else attempts.set(key, { count: 1, resetAt: now + windowMs });
    },
    clear: (key: string) => attempts.delete(key),
  };
}

const failedLogins = createLimiter(10, 15 * 60 * 1000);
const registrations = createLimiter(20, 60 * 60 * 1000);

const loginInput = z.object({ email: z.string().trim().min(1).max(254), password: z.string().min(1).max(200) });

const registerInput = z.object({
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254),
  username: z.string().trim().min(1).max(50),
  password: z.string().min(8).max(200),
  phoneNumber: z.string().trim().max(30).optional(),
  companyName: z.string().trim().max(200).optional(),
  companyLogo: z.string().trim().max(2000).optional(),
  // Admin accounts are only created by an admin
  role: z.string().toLowerCase().pipe(z.enum(["customer", "seller"])).default("customer"),
});

// A new session id on sign-in prevents session fixation; the guest cart is kept
function signIn(req: Request, res: Response, next: NextFunction, user: User) {
  const { cartId } = req.session;
  req.session.regenerate((error) => {
    if (error) return next(error);
    req.session.userId = user.id;
    if (cartId) req.session.cartId = cartId;
    req.session.save((saveError) => (saveError ? next(saveError) : res.json({ user: toSafeUser(user) })));
  });
}

export function registerAuthRoutes(app: Express) {
  app.post("/api/auth/register", async (req, res, next) => {
    try {
      const input = registerInput.safeParse(req.body);
      if (!input.success) {
        return res.status(400).json({ message: "Invalid user data", errors: input.error.errors });
      }
      const key = req.ip ?? "unknown";
      if (registrations.blocked(key)) {
        return res.status(429).json({ message: "Too many attempts. Please try again later." });
      }
      registrations.add(key);

      const { phoneNumber, ...data } = input.data;
      if ((await storage.getUserByEmail(data.email)) || (await storage.getUserByUsername(data.username))) {
        return res.status(409).json({ message: "An account could not be created with these details" });
      }
      const user = await storage.createUser({ ...data, phone: phoneNumber, isApproved: false });
      signIn(req, res, next, user);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auth/login", async (req, res, next) => {
    try {
      const input = loginInput.safeParse(req.body);
      if (!input.success) return res.status(400).json({ message: "Email and password are required" });

      const key = input.data.email.toLowerCase();
      if (failedLogins.blocked(key)) {
        return res.status(429).json({ message: "Too many attempts. Please try again later." });
      }
      const user = await storage.authenticateUser(input.data.email, input.data.password);
      if (!user) {
        failedLogins.add(key);
        return res.status(401).json({ message: "Invalid credentials" });
      }
      failedLogins.clear(key);
      signIn(req, res, next, user);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/auth/logout", (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie("eliteshop.sid");
      res.json({ message: "Signed out" });
    });
  });

  app.get("/api/auth/me", requireAuth, (_req, res) => {
    res.json({ user: toSafeUser(currentUser(res)) });
  });
}
