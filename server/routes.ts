import type { Express } from "express";
import { createServer, type Server } from "http";
import { randomUUID } from "node:crypto";
import { storage } from "./storage";
import { seedDatabase } from "./seed";
import {
  currentUser, registerAuthRoutes, requireApprovedSeller, requireAuth, requireRole, requireSelfOrAdmin, setupAuth,
} from "./auth";
import { isDevelopment } from "./environment";
import { toSafeUser } from "./password";
import { insertProductSchema, insertUserSchema, type InsertOrderItem } from "@shared/schema";
import type { Request, Response } from "express";
import { z } from "zod";

const text = (max: number) => z.string().trim().max(max);

// Fields a user may change on their own account. Role, approval, email and password are not among them.
const profileInput = z.object({
  firstName: text(100).min(1),
  lastName: text(100).min(1),
  phone: text(30).nullable(),
  address: text(500).nullable(),
  profileImage: text(2000).nullable(),
  companyName: text(200).nullable(),
  companyLogo: text(2000).nullable(),
}).partial();

const adminUserInput = profileInput.extend({
  email: z.string().trim().email().max(254).optional(),
  username: text(50).min(1).optional(),
  role: z.enum(["admin", "seller", "customer"]).optional(),
  isApproved: z.boolean().nullable().optional(),
  password: z.union([z.literal("").transform(() => undefined), z.string().min(8).max(200)]).optional(),
});

const price = z.coerce.number().positive().max(1_000_000).transform((value) => value.toFixed(2));

// Unknown keys are dropped, so id, sellerId, rating and reviewCount cannot be set by the seller
const sellerProductInput = z.object({
  name: text(200).min(1),
  description: text(5000).nullish(),
  price,
  originalPrice: price.nullish(),
  image: text(2000).nullish(),
  images: z.array(text(2000)).max(20).nullish(),
  category: text(100).min(1).optional(),
  categoryId: z.coerce.number().int().positive().nullish(),
  brand: text(100).nullish(),
  color: text(100).nullish(),
  size: text(100).nullish(),
  material: text(100).nullish(),
  dimensions: text(100).nullish(),
  stock: z.coerce.number().int().min(0).optional(),
  stockQuantity: z.coerce.number().int().min(0).optional(),
  inStock: z.boolean().optional(),
  featured: z.boolean().optional(),
  isNew: z.boolean().optional(),
  isOnSale: z.boolean().optional(),
  sale: z.boolean().optional(),
  discount: z.coerce.number().int().min(0).max(100).nullish(),
  tags: z.array(text(50)).max(50).nullish(),
});

const promotionInput = z.object({
  name: text(200).min(1).optional(),
  title: text(200).min(1).optional(),
  description: text(2000).nullish(),
  discountType: z.enum(["percentage", "fixed"]),
  discountValue: price,
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  isActive: z.boolean().optional(),
});

const reviewInput = z.object({
  productId: z.coerce.number().int().positive(),
  rating: z.coerce.number().int().min(1).max(5),
  comment: text(2000).nullish(),
});

const cartInput = z.object({
  productId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(999).default(1),
});

const orderInput = z.object({
  items: z.array(z.object({
    productId: z.number().int().positive(),
    quantity: z.number().int().min(1).max(999),
  })).min(1).max(100),
  shippingAddress: z.record(text(200)),
  paymentMethod: text(50).min(1),
  orderNotes: text(1000).nullish(),
});

function badRequest(res: Response, error: z.ZodError, message: string) {
  return res.status(400).json({ message, errors: error.errors });
}

// Same rules as the checkout page: free shipping over $100, 8% tax
function orderTotal(subtotal: number) {
  const shipping = subtotal > 100 ? 0 : 9.99;
  return (subtotal + shipping + subtotal * 0.08).toFixed(2);
}

// The cart belongs to the session; ids sent by the client are ignored
async function ownCartItem(req: Request) {
  if (!req.session.cartId) return undefined;
  const items = await storage.getCartItems(req.session.cartId);
  return items.find((item) => item.id === Number(req.params.id));
}

async function ownProduct(req: Request, res: Response) {
  const product = await storage.getProduct(Number(req.params.productId));
  const user = currentUser(res);
  return product && (user.role === "admin" || product.sellerId === user.id) ? product : undefined;
}

async function ownOrder(req: Request, res: Response) {
  const order = await storage.getOrder(Number(req.params.id));
  const user = currentUser(res);
  return order && (user.role === "admin" || order.userId === user.id) ? order : undefined;
}

async function createReview(req: Request, res: Response) {
  try {
    const input = reviewInput.safeParse(req.body);
    if (!input.success) return badRequest(res, input.error, "Invalid review data");
    const product = await storage.getProduct(input.data.productId);
    if (!product) return res.status(404).json({ message: "Product not found" });

    res.json(await storage.createReview({
      ...input.data,
      userId: currentUser(res).id,
      sellerId: product.sellerId || 1, // Default to first seller if no sellerId
    }));
  } catch (error) {
    res.status(500).json({ message: "Failed to create review" });
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  setupAuth(app);
  registerAuthRoutes(app);

  // Whole areas are closed by default; ownership is checked on each route below
  app.use("/api/admin", requireRole("admin"));
  app.use("/api/seller", requireRole("seller", "admin"));
  app.use("/api/customer", requireAuth);

  // Seed Database
  app.post("/api/seed", requireRole("admin"), async (req, res) => {
    if (!isDevelopment()) return res.status(404).json({ message: "Not found" });
    try {
      await seedDatabase();
      res.json({ message: "Database seeded successfully" });
    } catch (error) {
      console.error("Seed error:", error);
      res.status(500).json({ message: "Failed to seed database" });
    }
  });

  // Admin Routes
  app.get("/api/admin/overview", async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      const products = await storage.getProducts();
      const orders = await storage.getOrders();
      const activities = await storage.getActivityLogs(undefined, 10);
      
      // Calculate statistics
      const totalRevenue = orders.reduce((sum, order) => sum + parseFloat(order.totalAmount), 0);
      const pendingSellers = users.filter(u => u.role === 'seller').length; // All sellers for now
      
      // Recent orders with customer info
      const recentOrders = orders.slice(0, 5).map(order => {
        const customer = users.find(u => u.id === order.userId);
        return {
          ...order,
          customerName: customer ? `${customer.firstName} ${customer.lastName}` : 'Unknown Customer'
        };
      });

      // Recent activities
      const recentActivities = activities.map(activity => ({
        id: activity.id,
        action: activity.action,
        description: activity.description,
        createdAt: activity.createdAt
      }));

      // System alerts (empty for now)
      const systemAlerts: any[] = [];
      
      res.json({
        users: {
          total: users.length,
          new: users.filter(u => {
            if (!u.createdAt) return false;
            const createdAt = new Date(u.createdAt);
            const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
            return createdAt > oneWeekAgo;
          }).length
        },
        products: {
          total: products.length,
          active: products.filter(p => p.inStock).length,
          lowStock: products.filter(p => (p.stockQuantity || 0) < 10).length
        },
        orders: {
          total: orders.length,
          pending: orders.filter(o => o.status === 'pending').length,
          completed: orders.filter(o => o.status === 'delivered').length,
          cancelled: orders.filter(o => o.status === 'cancelled').length
        },
        revenue: {
          total: totalRevenue
        },
        sellers: {
          pending: pendingSellers
        },
        recentOrders,
        recentActivities,
        alerts: systemAlerts
      });
    } catch (error) {
      console.error("Admin overview error:", error);
      res.status(500).json({ message: "Failed to fetch admin overview" });
    }
  });

  app.get("/api/admin/stats", async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      const products = await storage.getProducts();
      const orders = await storage.getOrders();
      const activities = await storage.getActivityLogs(undefined, 10);
      
      res.json({
        totalUsers: users.length,
        totalProducts: products.length,
        totalOrders: orders.length,
        totalRevenue: orders.reduce((sum, order) => sum + parseFloat(order.totalAmount), 0),
        activities
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch admin stats" });
    }
  });

  app.get("/api/admin/users", async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      res.json(users.map(toSafeUser));
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  app.post("/api/admin/users", async (req, res) => {
    try {
      const userData = insertUserSchema.parse(req.body);
      const user = await storage.createUser(userData);
      res.json(toSafeUser(user));
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Invalid user data", errors: error.errors });
      } else {
        res.status(500).json({ message: "Failed to create user" });
      }
    }
  });

  app.put("/api/admin/users/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const input = adminUserInput.safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid user data");
      const user = await storage.updateUser(id, input.data);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json(toSafeUser(user));
    } catch (error) {
      res.status(500).json({ message: "Failed to update user" });
    }
  });

  app.delete("/api/admin/users/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const success = await storage.deleteUser(id);
      if (!success) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json({ message: "User deleted successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to delete user" });
    }
  });

  app.get("/api/admin/orders", async (req, res) => {
    try {
      const orders = await storage.getAllOrdersWithItems();
      res.json(orders);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch orders" });
    }
  });

  app.put("/api/admin/orders/:id/status", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { status } = req.body;
      const order = await storage.updateOrderStatus(id, status);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
      res.json(order);
    } catch (error) {
      res.status(500).json({ message: "Failed to update order status" });
    }
  });

  app.get("/api/admin/seller-applications", async (req, res) => {
    try {
      const sellers = await storage.getUsersByRole("seller");
      res.json(sellers.map(toSafeUser));
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch seller applications" });
    }
  });

  app.post("/api/admin/seller-applications/:userId/approve", async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const user = await storage.updateUser(userId, { isApproved: true });
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      await storage.logActivity({
        action: "Seller Approved",
        description: `Seller application approved for user ${user.email}`,
        userId: undefined,
        entityType: "user",
        entityId: userId
      });
      
      res.json({ message: "Seller approved successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to approve seller" });
    }
  });

  app.get("/api/admin/statistics", async (req, res) => {
    try {
      const users = await storage.getAllUsers();
      const products = await storage.getProducts();
      const orders = await storage.getOrders();
      const activities = await storage.getActivityLogs(undefined, 20);
      
      const stats = {
        totalUsers: users.length,
        totalCustomers: users.filter((u: any) => u.role === "customer").length,
        totalSellers: users.filter((u: any) => u.role === "seller").length,
        totalAdmins: users.filter((u: any) => u.role === "admin").length,
        totalProducts: products.length,
        totalOrders: orders.length,
        totalRevenue: orders.reduce((sum, order) => sum + parseFloat(order.totalAmount), 0),
        pendingOrders: orders.filter(o => o.status === "pending").length,
        deliveredOrders: orders.filter(o => o.status === "delivered").length,
        cancelledOrders: orders.filter(o => o.status === "cancelled").length,
        topSellingProducts: [],
        topSellers: [],
        salesByMonth: [],
        userActivities: activities
      };
      
      res.json(stats);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch statistics" });
    }
  });

  app.get("/api/admin/activities", async (req, res) => {
    try {
      const activities = await storage.getActivityLogs();
      res.json(activities);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch activities" });
    }
  });

  // Seller Routes
  app.get("/api/seller/stats/:sellerId", requireSelfOrAdmin("sellerId"), async (req, res) => {
    try {
      const sellerId = parseInt(req.params.sellerId);
      const products = await storage.getProductsBySeller(sellerId);
      const orders = await storage.getOrdersBySeller(sellerId);
      const reviews = await storage.getReviews(undefined, sellerId);
      
      res.json({
        totalProducts: products.length,
        totalOrders: orders.length,
        totalRevenue: orders.reduce((sum, order) => sum + parseFloat(order.totalAmount), 0),
        averageRating: reviews.length > 0 ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length : 0
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch seller stats" });
    }
  });

  app.get("/api/seller/products/:sellerId", requireSelfOrAdmin("sellerId"), async (req, res) => {
    try {
      const sellerId = parseInt(req.params.sellerId);
      const products = await storage.getProductsBySeller(sellerId);
      res.json(products);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch seller products" });
    }
  });

  app.get("/api/seller/orders/:sellerId", requireSelfOrAdmin("sellerId"), async (req, res) => {
    try {
      const sellerId = parseInt(req.params.sellerId);
      const orders = await storage.getOrdersBySeller(sellerId);
      res.json(orders);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch seller orders" });
    }
  });

  app.get("/api/seller/reviews/:sellerId", requireSelfOrAdmin("sellerId"), async (req, res) => {
    try {
      const sellerId = parseInt(req.params.sellerId);
      const reviews = await storage.getReviews(undefined, sellerId);
      res.json(reviews);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch seller reviews" });
    }
  });

  // Seller product management
  app.post("/api/seller/products", requireApprovedSeller, async (req, res) => {
    try {
      const input = sellerProductInput.safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid product data");
      const { stock, ...data } = input.data;
      const category = data.category ?? (data.categoryId ? (await storage.getCategory(data.categoryId))?.name : undefined);
      if (!category) return res.status(400).json({ message: "A valid category is required" });

      const product = await storage.createProduct({
        ...data,
        category,
        stockQuantity: data.stockQuantity ?? stock,
        sellerId: currentUser(res).id,
      });
      res.json(product);
    } catch (error) {
      res.status(500).json({ message: "Failed to create product" });
    }
  });

  app.put("/api/seller/products/:productId", requireApprovedSeller, async (req, res) => {
    try {
      const input = sellerProductInput.partial().safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid product data");
      const product = await ownProduct(req, res);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      const { stock, ...updates } = input.data;
      res.json(await storage.updateProduct(product.id, stock === undefined ? updates : { stockQuantity: stock, ...updates }));
    } catch (error) {
      res.status(500).json({ message: "Failed to update product" });
    }
  });

  app.delete("/api/seller/products/:productId", requireApprovedSeller, async (req, res) => {
    try {
      const product = await ownProduct(req, res);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      await storage.deleteProduct(product.id);
      res.json({ message: "Product deleted successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to delete product" });
    }
  });

  // Seller order management: only orders that contain the seller's products
  app.put("/api/seller/orders/:orderId/status", requireApprovedSeller, async (req, res) => {
    try {
      const orderId = parseInt(req.params.orderId);
      const user = currentUser(res);
      const allowed = user.role === "admin" || (await storage.getOrdersBySeller(user.id)).some((order) => order.id === orderId);
      const order = allowed ? await storage.updateOrderStatus(orderId, req.body.status) : undefined;
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
      res.json(order);
    } catch (error) {
      res.status(500).json({ message: "Failed to update order status" });
    }
  });

  // Categories
  app.get("/api/categories", async (req, res) => {
    try {
      const categories = await storage.getCategories();
      res.json(categories);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch categories" });
    }
  });

  app.get("/api/categories/:slug", async (req, res) => {
    try {
      const category = await storage.getCategoryBySlug(req.params.slug);
      if (!category) {
        return res.status(404).json({ message: "Category not found" });
      }
      res.json(category);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch category" });
    }
  });

  // Products
  app.get("/api/products", async (req, res) => {
    try {
      const { category, featured, isNew, isOnSale, search } = req.query;
      const filters: any = {};
      
      if (category) filters.category = category as string;
      if (featured !== undefined) filters.featured = featured === 'true';
      if (isNew !== undefined) filters.isNew = isNew === 'true';
      if (isOnSale !== undefined) filters.isOnSale = isOnSale === 'true';
      if (search) filters.search = search as string;

      const products = await storage.getProducts(filters);
      res.json(products);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch products" });
    }
  });

  app.get("/api/products/featured", async (req, res) => {
    try {
      const products = await storage.getFeaturedProducts();
      res.json(products);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch featured products" });
    }
  });

  app.get("/api/products/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const product = await storage.getProduct(id);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      res.json(product);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch product" });
    }
  });

  app.get("/api/products/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const product = await storage.getProduct(id);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      res.json(product);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch product" });
    }
  });

  app.put("/api/products/:id", requireRole("admin"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const updates = req.body;
      const product = await storage.updateProduct(id, updates);
      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }
      res.json(product);
    } catch (error) {
      res.status(500).json({ message: "Failed to update product" });
    }
  });

  app.post("/api/products", requireRole("admin"), async (req, res) => {
    try {
      const productData = insertProductSchema.parse(req.body);
      const product = await storage.createProduct(productData);
      res.json(product);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Invalid product data", errors: error.errors });
      } else {
        res.status(500).json({ message: "Failed to create product" });
      }
    }
  });

  app.delete("/api/products/:id", requireRole("admin"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const success = await storage.deleteProduct(id);
      if (!success) {
        return res.status(404).json({ message: "Product not found" });
      }
      res.json({ message: "Product deleted successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to delete product" });
    }
  });

  // Cart
  app.get("/api/cart", async (req, res) => {
    try {
      res.json(req.session.cartId ? await storage.getCartItems(req.session.cartId) : []);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch cart items" });
    }
  });

  app.post("/api/cart", async (req, res) => {
    try {
      const input = cartInput.safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid cart item data");
      if (!(await storage.getProduct(input.data.productId))) {
        return res.status(404).json({ message: "Product not found" });
      }
      req.session.cartId ??= randomUUID();
      res.json(await storage.addToCart({ ...input.data, sessionId: req.session.cartId }));
    } catch (error) {
      res.status(500).json({ message: "Failed to add item to cart" });
    }
  });

  app.put("/api/cart/:id", async (req, res) => {
    try {
      const quantity = cartInput.shape.quantity.safeParse(req.body.quantity);
      if (!quantity.success) return badRequest(res, quantity.error, "Invalid quantity");
      const item = await ownCartItem(req);
      if (!item) {
        return res.status(404).json({ message: "Cart item not found" });
      }
      res.json(await storage.updateCartItemQuantity(item.id, quantity.data));
    } catch (error) {
      res.status(500).json({ message: "Failed to update cart item" });
    }
  });

  app.delete("/api/cart", async (req, res) => {
    try {
      if (req.session.cartId) await storage.clearCart(req.session.cartId);
      res.json({ message: "Cart cleared" });
    } catch (error) {
      res.status(500).json({ message: "Failed to clear cart" });
    }
  });

  app.delete("/api/cart/:id", async (req, res) => {
    try {
      const item = await ownCartItem(req);
      if (!item) {
        return res.status(404).json({ message: "Cart item not found" });
      }
      await storage.removeFromCart(item.id);
      res.json({ message: "Item removed from cart" });
    } catch (error) {
      res.status(500).json({ message: "Failed to remove item from cart" });
    }
  });

  // Orders: the buyer, prices and total come from the server, never from the request
  app.post("/api/orders", requireAuth, async (req, res) => {
    try {
      const input = orderInput.safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid order data");

      const items: Omit<InsertOrderItem, "orderId">[] = [];
      let subtotal = 0;
      for (const { productId, quantity } of input.data.items) {
        const product = await storage.getProduct(productId);
        if (!product) return res.status(400).json({ message: `Product ${productId} is not available` });
        const lineTotal = Number(product.price) * quantity;
        subtotal += lineTotal;
        items.push({
          productId,
          quantity,
          sellerId: product.sellerId ?? 1, // Default to first seller if no sellerId
          unitPrice: product.price,
          totalPrice: lineTotal.toFixed(2),
        });
      }

      const createdOrder = await storage.createOrder({
        userId: currentUser(res).id,
        totalAmount: orderTotal(subtotal),
        status: "pending",
        shippingAddress: JSON.stringify(input.data.shippingAddress),
        paymentMethod: input.data.paymentMethod,
        paymentStatus: "pending",
        notes: input.data.orderNotes || null,
      }, items);
      res.json(createdOrder);
    } catch (error) {
      console.error("Order creation error:", error);
      res.status(500).json({ message: "Failed to create order" });
    }
  });

  app.get("/api/orders", requireAuth, async (req, res) => {
    try {
      const user = currentUser(res);
      const requested = req.query.userId ? Number(req.query.userId) : undefined;
      res.json(await storage.getOrders(user.role === "admin" ? requested : user.id));
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch orders" });
    }
  });

  // Get orders for a specific user with full details
  app.get("/api/orders/user/:userId", requireSelfOrAdmin("userId"), async (req, res) => {
    try {
      const orders = await storage.getOrders(parseInt(req.params.userId));
      const ordersWithItems = await Promise.all(orders.map((order) => storage.getOrder(order.id)));
      res.json(ordersWithItems.filter(Boolean));
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch user orders" });
    }
  });

  // Reorder endpoint
  app.post("/api/orders/:id/reorder", requireAuth, async (req, res) => {
    try {
      const order = await ownOrder(req, res);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      // Add all items from the order to cart
      req.session.cartId ??= randomUUID();
      for (const item of order.items) {
        await storage.addToCart({
          productId: item.productId,
          quantity: item.quantity,
          sessionId: req.session.cartId
        });
      }

      res.json({ message: "Items added to cart successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to reorder items" });
    }
  });

  app.get("/api/orders/:id/status", requireAuth, async (req, res) => {
    try {
      const order = await ownOrder(req, res);
      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }
      res.json({ id: order.id, status: order.status });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch order status" });
    }
  });

  // Reviews
  app.get("/api/reviews/user/:userId", requireSelfOrAdmin("userId"), async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const reviews = await storage.getReviewsByUser(userId);
      res.json(reviews);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch user reviews" });
    }
  });

  app.post("/api/reviews", requireAuth, createReview);

  // Customer Profile Routes
  app.get("/api/customer/profile/:id", requireSelfOrAdmin("id"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const user = await storage.getUser(id);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      
      const orders = await storage.getOrders(user.id);
      const totalSpent = orders.reduce((sum, order) => sum + parseFloat(order.totalAmount), 0);
      
      res.json({
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        username: user.username,
        phone: user.phone,
        address: user.address,
        profileImage: user.profileImage,
        memberSince: user.createdAt,
        totalOrders: orders.length,
        totalSpent,
        role: user.role
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch customer profile" });
    }
  });

  app.put("/api/customer/profile/:id", requireSelfOrAdmin("id"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const input = profileInput.safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid profile data");
      const user = await storage.updateUser(id, input.data);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json(toSafeUser(user));
    } catch (error) {
      res.status(500).json({ message: "Failed to update profile" });
    }
  });

  app.get("/api/customer/orders/:userId", requireSelfOrAdmin("userId"), async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const orders = await storage.getOrders(userId);
      const ordersWithDetails = await Promise.all(
        orders.map(async (order) => {
          const orderDetails = await storage.getOrder(order.id);
          return orderDetails;
        })
      );
      res.json(ordersWithDetails.filter(Boolean));
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch customer orders" });
    }
  });

  app.post("/api/customer/reviews", createReview);

  app.get("/api/customer/reviews/:userId", requireSelfOrAdmin("userId"), async (req, res) => {
    try {
      const userId = parseInt(req.params.userId);
      const reviews = await storage.getReviewsByUser(userId);
      res.json(reviews);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch customer reviews" });
    }
  });

  // Enhanced Seller Routes  
  app.get("/api/seller/profile/:id", requireSelfOrAdmin("id"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const user = await storage.getUser(id);
      if (!user || user.role !== 'seller') {
        return res.status(404).json({ message: "Seller not found" });
      }
      
      const products = await storage.getProductsBySeller(user.id);
      const orders = await storage.getOrdersBySeller(user.id);
      const reviews = await storage.getReviews(undefined, user.id);
      const totalRevenue = orders.reduce((sum, order) => sum + parseFloat(order.totalAmount), 0);
      const averageRating = reviews.length > 0 ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length : 0;
      
      res.json({
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        username: user.username,
        phone: user.phone,
        address: user.address,
        profileImage: user.profileImage,
        companyName: user.companyName,
        companyLogo: user.companyLogo,
        isApproved: user.isApproved,
        memberSince: user.createdAt,
        totalProducts: products.length,
        totalOrders: orders.length,
        totalRevenue: totalRevenue.toFixed(2),
        averageRating: averageRating.toFixed(1),
        role: user.role
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch seller profile" });
    }
  });

  app.put("/api/seller/profile/:id", requireSelfOrAdmin("id"), async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const input = profileInput.safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid profile data");
      const user = await storage.updateUser(id, input.data);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      res.json(toSafeUser(user));
    } catch (error) {
      res.status(500).json({ message: "Failed to update seller profile" });
    }
  });

  app.post("/api/seller/reviews/:reviewId/reply", requireApprovedSeller, async (req, res) => {
    try {
      const reviewId = parseInt(req.params.reviewId);
      const sellerReply = text(2000).min(1).safeParse(req.body.sellerReply);
      if (!sellerReply.success) return badRequest(res, sellerReply.error, "Invalid reply");
      const user = currentUser(res);
      const reviews = await storage.getReviews(undefined, user.role === "admin" ? undefined : user.id);
      if (!reviews.some((review) => review.id === reviewId)) {
        return res.status(404).json({ message: "Review not found" });
      }
      res.json(await storage.updateReview(reviewId, { sellerReply: sellerReply.data }));
    } catch (error) {
      res.status(500).json({ message: "Failed to reply to review" });
    }
  });

  app.get("/api/seller/analytics/:sellerId", requireSelfOrAdmin("sellerId"), async (req, res) => {
    try {
      const sellerId = parseInt(req.params.sellerId);
      const products = await storage.getProductsBySeller(sellerId);
      const orders = await storage.getOrdersBySeller(sellerId);
      const reviews = await storage.getReviews(undefined, sellerId);
      
      const totalRevenue = orders.reduce((sum, order) => sum + parseFloat(order.totalAmount), 0);
      const totalOrders = orders.length;
      const averageOrderValue = totalOrders > 0 ? totalRevenue / totalOrders : 0;
      const averageRating = reviews.length > 0 ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length : 0;
      
      // Sales by month (mock data for last 6 months)
      const salesByMonth = Array.from({ length: 6 }, (_, i) => {
        const date = new Date();
        date.setMonth(date.getMonth() - i);
        return {
          month: date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
          revenue: Math.floor(Math.random() * 10000) + 1000,
          orders: Math.floor(Math.random() * 50) + 10
        };
      }).reverse();
      
      res.json({
        totalRevenue: totalRevenue.toFixed(2),
        totalOrders,
        totalProducts: products.length,
        averageOrderValue: averageOrderValue.toFixed(2),
        averageRating: averageRating.toFixed(1),
        totalReviews: reviews.length,
        salesByMonth,
        topProducts: products.slice(0, 5),
        recentOrders: orders.slice(0, 10)
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch seller analytics" });
    }
  });

  app.get("/api/seller/promotions/:sellerId", requireSelfOrAdmin("sellerId"), async (req, res) => {
    try {
      const sellerId = parseInt(req.params.sellerId);
      const promotions = await storage.getPromotions(sellerId);
      res.json(promotions);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch promotions" });
    }
  });

  app.post("/api/seller/promotions", requireApprovedSeller, async (req, res) => {
    try {
      const input = promotionInput.safeParse(req.body);
      if (!input.success) return badRequest(res, input.error, "Invalid promotion data");
      const { title, ...data } = input.data;
      const name = data.name ?? title;
      if (!name) return res.status(400).json({ message: "Promotion name is required" });
      res.json(await storage.createPromotion({ ...data, name, sellerId: currentUser(res).id }));
    } catch (error) {
      res.status(500).json({ message: "Failed to create promotion" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
