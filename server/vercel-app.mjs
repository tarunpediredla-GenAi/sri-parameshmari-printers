// server.ts
import "dotenv/config";
import crypto2 from "node:crypto";
import fs3 from "node:fs";
import path3 from "node:path";
import express from "express";
import multer from "multer";
import Razorpay from "razorpay";

// src/lib/pricing.ts
function calculateItemPricing(product, selectedOptions, quantity) {
  let optionsDeltaPaise = 0;
  let extraDays = 0;
  const selectedOptionLabels = {};
  for (const group of product.optionGroups) {
    const chosenId = selectedOptions[group.id];
    const choice = chosenId ? group.choices.find((c) => c.id === chosenId) : group.required ? void 0 : group.choices[0];
    if (!choice) {
      throw new Error(`Invalid or missing option for "${group.name}"`);
    }
    optionsDeltaPaise += Math.round(choice.priceDeltaPaise);
    extraDays += choice.turnaroundDaysDelta ?? 0;
    selectedOptionLabels[group.id] = choice.label;
  }
  const tier = product.quantityTiers.find((t) => t.quantity === quantity);
  if (!tier) {
    throw new Error(`Unsupported tier (${quantity}) for "${product.title}"`);
  }
  const singlePackWithOptions = Math.max(0, Math.round(product.basePricePaise + optionsDeltaPaise));
  const unitPackPricePaise = Math.max(100, Math.round(singlePackWithOptions * tier.multiplier));
  const turnaroundDays = extraDays > 0 ? `${product.turnaroundDays} (+${extraDays}d custom)` : product.turnaroundDays;
  return {
    unitPackPricePaise,
    selectedOptionLabels,
    turnaroundDays
  };
}
function calculateOrderTotals(items, deliveryMethod, settings) {
  if (deliveryMethod === "pickup" && !settings.pickupEnabled) {
    throw new Error("Store pickup is currently disabled.");
  }
  if (deliveryMethod === "shipping" && !settings.shippingEnabled) {
    throw new Error("Courier shipping is currently disabled.");
  }
  const subtotalPaise = items.reduce(
    (sum, item) => sum + Math.max(0, Math.round(item.unitPackPricePaise)),
    0
  );
  let shippingPaise = 0;
  if (deliveryMethod === "shipping" && subtotalPaise > 0) {
    shippingPaise = subtotalPaise >= settings.freeShippingThresholdPaise ? 0 : Math.max(0, Math.round(settings.shippingFeePaise));
  }
  const taxPaise = 0;
  const totalPaise = subtotalPaise + shippingPaise;
  return {
    subtotalPaise,
    shippingPaise,
    taxPaise,
    totalPaise
  };
}
var ALLOWED_ARTWORK_MIME_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg"
];
function validateArtworkFile(fileName, contentType, sizeBytes, maxSizeMb) {
  if (!fileName || fileName.trim().length === 0) {
    return { valid: false, error: "File name is missing." };
  }
  if (!ALLOWED_ARTWORK_MIME_TYPES.includes(contentType)) {
    return {
      valid: false,
      error: "Unsupported file format. Please upload PDF, PNG, or JPEG reference files only."
    };
  }
  const maxBytes = Math.max(1, maxSizeMb) * 1024 * 1024;
  if (sizeBytes <= 0) {
    return { valid: false, error: "File is empty." };
  }
  if (sizeBytes > maxBytes) {
    return {
      valid: false,
      error: `File exceeds the ${maxSizeMb} MB limit. Please compress your file and retry.`
    };
  }
  return { valid: true };
}
var FULFILLMENT_LABELS = {
  awaiting_payment: "Awaiting Payment",
  artwork_review: "Brief Review",
  printing: "Prompt Customization",
  ready_for_pickup: "Ready to Copy",
  shipped: "Dispatched",
  completed: "Prompt Unlocked"
};
function canTransitionFulfillment(current, next, paymentStatus, deliveryMethod) {
  if (paymentStatus !== "paid") {
    return {
      allowed: false,
      reason: "Orders cannot unlock design prompts or advance until payment is verified."
    };
  }
  if (current === next) {
    return { allowed: true };
  }
  if (next === "awaiting_payment") {
    return { allowed: false, reason: "Cannot revert a paid order to awaiting payment." };
  }
  if (next === "ready_for_pickup" && deliveryMethod !== "pickup") {
    return { allowed: false, reason: "Ready for Pickup applies only to pickup orders." };
  }
  if (next === "shipped" && deliveryMethod !== "shipping") {
    return { allowed: false, reason: "Shipped applies only to shipping orders." };
  }
  const allowedTransitions = {
    awaiting_payment: ["artwork_review", "completed"],
    artwork_review: deliveryMethod === "digital" ? ["printing", "completed"] : ["printing"],
    printing: deliveryMethod === "digital" ? ["completed"] : [deliveryMethod === "pickup" ? "ready_for_pickup" : "shipped"],
    ready_for_pickup: ["completed"],
    shipped: ["completed"],
    completed: []
  };
  if (!allowedTransitions[current]?.includes(next)) {
    return {
      allowed: false,
      reason: `Invalid delivery stage transition from "${FULFILLMENT_LABELS[current]}" to "${FULFILLMENT_LABELS[next]}".`
    };
  }
  return { allowed: true };
}
function buildTailoredOrderPrompt(masterPrompt, selectedOptionLabels, brandBrief) {
  const specsLine = Object.entries(selectedOptionLabels).map(([k, v]) => `${k}: ${v}`).join(" | ");
  const parts = [masterPrompt.trim()];
  if (specsLine) {
    parts.push(`
Selected Configuration:
- ${specsLine}`);
  }
  if (brandBrief && brandBrief.trim()) {
    parts.push(`
Customer Brand Brief / Text To Include:
${brandBrief.trim()}`);
  }
  return parts.join("\n");
}

// server/firebaseAdmin.ts
import fs from "node:fs";
import path from "node:path";
import { getApp, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

// server/supabase.ts
import { createClient } from "@supabase/supabase-js";
var cachedClient = null;
var clientResolved = false;
function getSupabase() {
  if (clientResolved) {
    return cachedClient;
  }
  clientResolved = true;
  const url = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceRoleKey) {
    cachedClient = null;
    return null;
  }
  cachedClient = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  return cachedClient;
}
function getDataStoreIfReady() {
  return getSupabase();
}
function requireClient() {
  const client = getSupabase();
  if (!client) {
    throw new Error("Supabase data store is not configured.");
  }
  return client;
}
async function getDoc(table, id) {
  const client = getSupabase();
  if (!client) return null;
  const { data, error } = await client.from(table).select("data").eq("id", id).maybeSingle();
  if (error) throw error;
  return data?.data ?? null;
}
async function getAllDocs(table, options) {
  const client = getSupabase();
  if (!client) return [];
  let query = client.from(table).select("data");
  if (options?.orderBy) {
    query = query.order(options.orderBy, { ascending: options.ascending ?? true });
  }
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((row) => row.data);
}
async function setDoc(table, id, doc) {
  const client = requireClient();
  const { error } = await client.from(table).upsert(
    { id, data: doc, updated_at: (/* @__PURE__ */ new Date()).toISOString() },
    { onConflict: "id" }
  );
  if (error) throw error;
}
async function deleteDoc(table, id) {
  const client = requireClient();
  const { error } = await client.from(table).delete().eq("id", id);
  if (error) throw error;
}
async function insertDocIfAbsent(table, id, doc) {
  const client = requireClient();
  const { data, error } = await client.from(table).upsert(
    { id, data: doc, updated_at: (/* @__PURE__ */ new Date()).toISOString() },
    { onConflict: "id", ignoreDuplicates: true }
  ).select("id");
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}
async function getDocByColumn(table, column, value) {
  const client = getSupabase();
  if (!client) return null;
  const { data, error } = await client.from(table).select("data").eq(column, value).limit(1).maybeSingle();
  if (error) throw error;
  return data?.data ?? null;
}
async function getDocsByColumn(table, column, value, options) {
  const client = getSupabase();
  if (!client) return [];
  let query = client.from(table).select("data").eq(column, value);
  if (options?.orderBy) {
    query = query.order(options.orderBy, { ascending: options.ascending ?? true });
  }
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((row) => row.data);
}

// server/firebaseAdmin.ts
var configPath = path.resolve(process.cwd(), "firebase-applet-config.json");
var appletConfig = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : { projectId: process.env.FIREBASE_PROJECT_ID || "famous-campaign-mcbh2" };
var adminApp = null;
function getNamedApp(name) {
  try {
    return getApp(name);
  } catch {
    return null;
  }
}
function initFirebaseAdmin() {
  if (!adminApp) {
    try {
      adminApp = getNamedApp("auth") ?? initializeApp(
        {
          projectId: appletConfig.projectId,
          storageBucket: process.env.FIREBASE_STORAGE_BUCKET || appletConfig.storageBucket
        },
        "auth"
      );
    } catch (err) {
      console.warn("Firebase Admin initialization notice:", err instanceof Error ? err.message : err);
    }
  }
  return {
    app: adminApp,
    config: appletConfig,
    // Historically "a Firestore service account is configured". It now means
    // "the server data store is configured" (Supabase URL + service-role
    // key) — server.ts reports this as `firebaseAdminConfigured` in the
    // /api/config/status payload, whose shape is unchanged.
    hasServiceAccount: Boolean(getSupabase()),
    // No Firestore data project exists anymore; kept in the return shape so
    // the status payload keeps its `firebaseDataProjectId` key (now null).
    dataProjectId: null
  };
}
async function verifyBearerToken(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const idToken = authHeader.slice("Bearer ".length).trim();
  if (!idToken) {
    return null;
  }
  const { app: app2 } = initFirebaseAdmin();
  if (!app2) {
    return null;
  }
  const decoded = await getAuth(app2).verifyIdToken(idToken);
  const bootstrapAdminEmail = (process.env.ADMIN_BOOTSTRAP_EMAIL || "tarunpediredla9966@gmail.com").toLowerCase();
  let isAdmin = decoded.admin === true;
  if (!isAdmin && decoded.email && decoded.email_verified && decoded.email.toLowerCase() === bootstrapAdminEmail) {
    isAdmin = true;
  }
  if (!isAdmin) {
    const supabase = getSupabase();
    if (supabase) {
      try {
        const { data, error } = await supabase.from("admins").select("id").eq("id", decoded.uid).maybeSingle();
        if (!error && data) {
          isAdmin = true;
        }
      } catch {
      }
    }
  }
  return {
    uid: decoded.uid,
    email: decoded.email || "",
    emailVerified: Boolean(decoded.email_verified),
    isAdmin
  };
}

// server/razorpayUtils.ts
import crypto from "node:crypto";
function verifyRazorpayCheckoutSignature(razorpayOrderId, razorpayPaymentId, signature, secret) {
  if (!razorpayOrderId || !razorpayPaymentId || !signature || !secret) {
    return false;
  }
  const expected = crypto.createHmac("sha256", secret).update(`${razorpayOrderId}|${razorpayPaymentId}`).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
function verifyRazorpayWebhookSignature(rawBody, signature, webhookSecret) {
  if (!rawBody || !signature || !webhookSecret) {
    return false;
  }
  const expected = crypto.createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(signature, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}
function applyVerifiedPaymentTransition(existingOrder, payment) {
  if (existingOrder.razorpayOrderId !== payment.razorpayOrderId) {
    throw new Error("Razorpay order ID mismatch.");
  }
  if (payment.currency !== "INR" || existingOrder.currency !== "INR") {
    throw new Error(`Invalid currency: expected INR, received ${payment.currency}.`);
  }
  if (payment.amountPaise !== existingOrder.totalPaise) {
    throw new Error(
      `Amount mismatch: expected ${existingOrder.totalPaise} paise, received ${payment.amountPaise} paise.`
    );
  }
  if (existingOrder.paymentStatus === "paid") {
    return {
      order: existingOrder,
      alreadyPaid: true,
      transitionedToPaid: false
    };
  }
  if (payment.status === "captured") {
    const nextFulfillment = existingOrder.fulfillmentStatus === "awaiting_payment" ? existingOrder.deliveryMethod === "digital" ? "completed" : "artwork_review" : existingOrder.fulfillmentStatus;
    const historyNote = existingOrder.deliveryMethod === "digital" ? `Payment verified (${payment.razorpayPaymentId}) via ${payment.actor}. Design prompt(s) unlocked for customer.` : `Payment verified (${payment.razorpayPaymentId}) via ${payment.actor}. Order moved into queue.`;
    const updatedOrder = {
      ...existingOrder,
      paymentStatus: "paid",
      fulfillmentStatus: nextFulfillment,
      razorpayPaymentId: payment.razorpayPaymentId,
      paymentFailureReason: void 0,
      updatedAt: payment.nowIso,
      fulfillmentHistory: [
        ...existingOrder.fulfillmentHistory,
        {
          status: nextFulfillment,
          note: historyNote,
          updatedBy: payment.actor,
          timestamp: payment.nowIso
        }
      ]
    };
    return {
      order: updatedOrder,
      alreadyPaid: false,
      transitionedToPaid: true
    };
  }
  if (payment.status === "failed") {
    const updatedOrder = {
      ...existingOrder,
      paymentStatus: "failed",
      razorpayPaymentId: payment.razorpayPaymentId,
      paymentFailureReason: `Payment failed (${payment.razorpayPaymentId}). You can retry payment anytime.`,
      updatedAt: payment.nowIso
    };
    return {
      order: updatedOrder,
      alreadyPaid: false,
      transitionedToPaid: false
    };
  }
  return {
    order: {
      ...existingOrder,
      razorpayPaymentId: payment.razorpayPaymentId,
      updatedAt: payment.nowIso
    },
    alreadyPaid: false,
    transitionedToPaid: false
  };
}

// server/store.ts
import fs2 from "node:fs";
import path2 from "node:path";
import { getStorage } from "firebase-admin/storage";

// src/lib/catalogDefaults.ts
var DEFAULT_STORE_SETTINGS = {
  id: "storefront",
  businessName: "Sri Parameshmari Printers",
  tagline: "Digital Design & Prompt Studio \xB7 Websites, Branding & Event Designs",
  proprietorOrEntity: "[Configure Proprietor / Registered Studio Entity in Admin]",
  address: "[Configure Studio Address, City, State & PIN Code in Admin]",
  email: "[Configure Support Email in Admin]",
  phone: "[Configure Studio Helpline Number in Admin]",
  businessHours: "Monday \u2013 Saturday, 9:30 AM \u2013 7:30 PM IST (24/7 Instant Prompt Unlock)",
  gstPercentage: 0,
  shippingFeePaise: 0,
  freeShippingThresholdPaise: 0,
  pickupEnabled: false,
  shippingEnabled: false,
  maxArtworkSizeMb: 25,
  policies: {
    about: "Sri Parameshmari Printers is a digital design & prompt studio specializing in Websites, Business Cards, Flyers & Brochures, Banners & Signage, Stickers & Labels, and Invitations & Cards. Every purchase unlocks a production-tested design prompt you can immediately copy to generate or build your finished design.",
    privacy: "Customer contact details, brand briefs, and uploaded reference logos are stored securely in private authenticated storage and used strictly for order fulfillment and custom prompt tailoring.",
    terms: "All digital design prompt packages unlock immediately upon verified Razorpay payment. Commercial and agency license tiers permit client and commercial project usage according to the selected pack.",
    refund: "Because digital design prompts are unlocked immediately upon verified payment, orders are non-refundable once the prompt has been revealed. If you need assistance customizing a prompt for your brand, contact our desk with your Order ID.",
    shipping: "Designs-only storefront: all products are delivered digitally inside your Order Confirmation page and Account Dashboard immediately after payment verification at \u20B90 shipping cost."
  }
};
var SAMPLE_CATEGORIES = [
  {
    id: "cat-website-designs",
    name: "Website Designs",
    slug: "website-designs",
    description: "Complete storefront, business, portfolio & landing page UI design prompts.",
    imageUrl: "/images/website-designs.jpg",
    sortOrder: 1,
    active: true
  },
  {
    id: "cat-business-cards",
    name: "Business Card Designs",
    slug: "business-card-designs",
    description: "Luxury minimalist, gold-foil style & corporate visiting card design prompts.",
    imageUrl: "/images/business-cards.jpg",
    sortOrder: 2,
    active: true
  },
  {
    id: "cat-flyers-brochures",
    name: "Flyer & Brochure Designs",
    slug: "flyer-brochure-designs",
    description: "High-converting bi-fold, tri-fold brochures and event flyer layout prompts.",
    imageUrl: "/images/flyers-brochures.jpg",
    sortOrder: 3,
    active: true
  },
  {
    id: "cat-banners-signage",
    name: "Banner & Signage Designs",
    slug: "banner-signage-designs",
    description: "Roll-up standees, storefront hoardings, flex & exhibition backdrop prompts.",
    imageUrl: "/images/banners-signage.jpg",
    sortOrder: 4,
    active: true
  },
  {
    id: "cat-stickers-labels",
    name: "Sticker & Label Designs",
    slug: "sticker-label-designs",
    description: "Die-cut vinyl stickers, bottle packaging labels & metallic seal prompts.",
    imageUrl: "/images/stickers-labels.jpg",
    sortOrder: 5,
    active: true
  },
  {
    id: "cat-invitations",
    name: "Invitation & Card Designs",
    slug: "invitation-card-designs",
    description: "Royal wedding suites, festive greetings, RSVP & ceremony card design prompts.",
    imageUrl: "/images/invitations-cards.jpg",
    sortOrder: 6,
    active: true
  }
];
var SAMPLE_PRODUCTS = [
  {
    id: "prod-enterprise-website-design",
    title: "Enterprise E-Commerce & Brand Website Design Suite",
    slug: "enterprise-ecommerce-brand-website-design",
    categoryId: "cat-website-designs",
    categoryName: "Website Designs",
    shortDescription: "Flagship multi-page e-commerce architecture, design system tokens, PDP configurator & admin dashboard UI.",
    description: "Our flagship \u20B920,000 enterprise website design package. Purchasing unlocks a comprehensive, production-tested UI/UX architecture prompt covering sticky editorial navigation, high-conversion split hero, category architecture, filterable catalog, product configurator, checkout flow, customer dashboard, and dark/light design tokens.",
    imageUrl: "/images/enterprise-website-design.jpg",
    basePricePaise: 2e6,
    compareAtPricePaise: 28e5,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: true,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with AI App Builders, Figma AI, Claude, ChatGPT, and Gemini",
    promptInstructions: "1. Copy the unlocked enterprise website prompt below.\n2. Replace [BRAND_NAME], [PRIMARY_OFFERING], [CURRENCY], and [CONTACT_EMAIL] with your brand details.\n3. Paste into your preferred AI web builder or UI tool to generate the complete multi-page storefront design.",
    designPrompt: "Design and architect an enterprise editorial e-commerce website for [BRAND_NAME] specializing in [PRIMARY_OFFERING]. Visual system: Sage Mist neutral canvas (#F2F5F1), Deep Walnut structural anchors (#231710 / #3A261B), Botanical Sage accents (#3D5A4C), and Warm Amber primary CTAs (#F59E0B), paired with Fraunces editorial display serif, Plus Jakarta Sans UI copy, and JetBrains Mono tabular pricing. Deliver: 1) Single-row sticky navigation with wordmark, 5 links, live search, and cart drawer trigger. 2) Split-column hero with editorial headline, dual CTAs, category strip, and interactive product spotlight card. 3) 6-category showcase grid and 3-column 4:3 product catalog with price & category filters. 4) Sticky gallery Product Detail configurator with live tier pricing. 5) Cart, checkout, customer order history, and admin catalog management views.",
    optionGroups: [
      {
        id: "scope",
        name: "Architecture Scope",
        type: "size",
        required: true,
        choices: [
          { id: "multi-store", label: "Full Multi-Page Storefront", priceDeltaPaise: 0 },
          { id: "store-admin", label: "Storefront + Admin & Analytics", priceDeltaPaise: 5e5 },
          { id: "marketplace", label: "Multi-Vendor Marketplace UI", priceDeltaPaise: 1e6 }
        ]
      },
      {
        id: "style",
        name: "Aesthetic System",
        type: "finish",
        required: true,
        choices: [
          { id: "sage-walnut", label: "Walnut, Sage & Amber Editorial", priceDeltaPaise: 0 },
          { id: "monochrome-luxe", label: "Monochrome Luxury Minimal", priceDeltaPaise: 25e4 }
        ]
      },
      {
        id: "delivery",
        name: "Prompt Delivery Mode",
        type: "custom",
        required: true,
        choices: [
          { id: "instant", label: "Instant Master Prompt Unlock", priceDeltaPaise: 0 },
          {
            id: "tailored",
            label: "Instant + Studio-Tailored Brief",
            priceDeltaPaise: 3e5,
            turnaroundDaysDelta: 1
          }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Single Brand License", multiplier: 1 },
      { quantity: 3, label: "3 Concept Variations", multiplier: 1.35, discountLabel: "Save 55%" },
      { quantity: 5, label: "Agency Commercial Pack", multiplier: 1.6, discountLabel: "Save 68%" }
    ]
  },
  {
    id: "prod-ecommerce-website-design",
    title: "Modern Business & Portfolio Website Design Prompt",
    slug: "modern-business-ecommerce-website-design",
    categoryId: "cat-website-designs",
    categoryName: "Website Designs",
    shortDescription: "Clean responsive business website layout, color tokens, typography scale & lead-capture sections.",
    description: "A sharp \u20B95,000 business website design package built for studios, clinics, consultants, and retail brands. Purchasing unlocks a production-ready website UI/UX prompt covering responsive navigation, two-column hero with featured spotlight, service showcase grid, FAQ accordion, and structured contact footer.",
    imageUrl: "/images/website-designs.jpg",
    basePricePaise: 5e5,
    compareAtPricePaise: 75e4,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: true,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with AI App Builders, ChatGPT, Claude, Gemini, and Figma AI",
    promptInstructions: "1. Copy the unlocked prompt below.\n2. Replace [BRAND_NAME], [PRIMARY_OFFERING], and [CONTACT_EMAIL] with your brand details.\n3. Paste into your preferred AI website builder or UI design tool to generate the complete responsive website design.",
    designPrompt: "Design and build a responsive editorial business website for [BRAND_NAME] specializing in [PRIMARY_OFFERING]. Use a grounded Sage Green (#F2F5F1 canvas, #3D5A4C accents), deep Walnut Brown (#231710 / #3A261B headers & anchors), and warm Amber Glow (#F59E0B primary CTAs) palette. Structure: 1) Sticky top navbar with brand mark, primary links, and primary CTA. 2) Two-column hero featuring bold Fraunces display typography, dual CTAs, and an interactive Featured Spotlight card. 3) Service & category showcase grid, 4:3 portfolio cards, interactive FAQ accordion, and a structured 4-column contact footer.",
    optionGroups: [
      {
        id: "scope",
        name: "Website Type",
        type: "size",
        required: true,
        choices: [
          { id: "landing", label: "Single Landing Page Prompt", priceDeltaPaise: 0 },
          { id: "multi-store", label: "5-Page Business Website Prompt", priceDeltaPaise: 25e4 },
          { id: "full-saas", label: "Booking & Lead Portal Prompt", priceDeltaPaise: 5e5 }
        ]
      },
      {
        id: "style",
        name: "Visual Aesthetic",
        type: "finish",
        required: true,
        choices: [
          { id: "sage-walnut", label: "Sage Green, Walnut & Amber Glow", priceDeltaPaise: 0 },
          { id: "minimal-editorial", label: "Minimalist Luxury Editorial", priceDeltaPaise: 1e5 }
        ]
      },
      {
        id: "delivery",
        name: "Prompt Delivery Mode",
        type: "custom",
        required: true,
        choices: [
          { id: "instant", label: "Instant Master Prompt Unlock", priceDeltaPaise: 0 },
          {
            id: "tailored",
            label: "Instant + Studio-Tailored Prompt",
            priceDeltaPaise: 15e4,
            turnaroundDaysDelta: 1
          }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Personal License", multiplier: 1 },
      { quantity: 3, label: "3 Prompt Variations", multiplier: 1.4, discountLabel: "Save 53%" },
      { quantity: 5, label: "Agency Commercial Pack", multiplier: 1.7, discountLabel: "Save 66%" }
    ]
  },
  {
    id: "prod-luxury-business-card-suite",
    title: "Executive Gold-Foil & Corporate Identity Card Suite",
    slug: "executive-gold-foil-business-card-suite",
    categoryId: "cat-business-cards",
    categoryName: "Business Card Designs",
    shortDescription: "Double-sided visiting card, embossed monogram crest, QR contact back & print-ready bleed layout.",
    description: "Crafted for founders, law firms, architects, and boutique brands at \u20B95,000. Unlocks front-and-back visiting card art direction with matte textured stock styling, precision gold-foil monogram hierarchy, balanced typographic spacing, and optional corporate letterhead + envelope coordination.",
    imageUrl: "/images/business-cards.jpg",
    basePricePaise: 5e5,
    compareAtPricePaise: 7e5,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: true,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with Midjourney, Ideogram, Adobe Firefly, Illustrator AI, and Canva",
    promptInstructions: "1. Copy the unlocked visiting card design prompt.\n2. Insert [FULL_NAME], [ROLE_TITLE], [COMPANY_NAME], [PHONE], and [WEBSITE].\n3. Generate front and back print-ready compositions at 3.5x2 inch aspect ratio with 3mm bleed.",
    designPrompt: "Create a luxury double-sided corporate business card design (3.5 x 2 inches, 300 DPI CMYK print layout) for [COMPANY_NAME]. Front side: deep espresso walnut matte card stock (#231710) with centered hot-stamped brushed gold foil geometric monogram and refined serif wordmark. Back side: warm ivory cotton paper (#F7F6F2) with left-aligned typographic grid displaying [FULL_NAME], [ROLE_TITLE], [PHONE], [EMAIL], and [WEBSITE] alongside a minimalist framed QR code in the bottom-right corner. Clean margins, zero visual clutter, studio tactile presentation.",
    optionGroups: [
      {
        id: "format",
        name: "Card Format",
        type: "size",
        required: true,
        choices: [
          { id: "standard-dual", label: "Double-Sided Horizontal (3.5\xD72 in)", priceDeltaPaise: 0 },
          { id: "square-qr", label: "Square Boutique + QR Back", priceDeltaPaise: 1e5 },
          { id: "exec-stationery", label: "Card + Letterhead & Envelope Set", priceDeltaPaise: 35e4 }
        ]
      },
      {
        id: "finish",
        name: "Finish Aesthetic",
        type: "finish",
        required: true,
        choices: [
          { id: "walnut-gold", label: "Matte Walnut & Brushed Gold Foil", priceDeltaPaise: 0 },
          { id: "cotton-letterpress", label: "Ivory Cotton & Debossed Ink", priceDeltaPaise: 1e5 }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Single Executive Pack", multiplier: 1 },
      { quantity: 3, label: "3 Style Variations", multiplier: 1.35, discountLabel: "Save 55%" },
      { quantity: 5, label: "Team & Agency Pack", multiplier: 1.65, discountLabel: "Save 67%" }
    ]
  },
  {
    id: "prod-corporate-brochure-flyer-pack",
    title: "Corporate Tri-Fold Brochure & Product Catalogue Design",
    slug: "corporate-trifold-brochure-catalogue-design",
    categoryId: "cat-flyers-brochures",
    categoryName: "Flyer & Brochure Designs",
    shortDescription: "Editorial tri-fold & multi-page company profile layouts with structured pricing tables and photo grids.",
    description: "Structured commercial brochure and catalogue design system priced at \u20B98,000. Ideal for manufacturers, real-estate developers, hospitality venues, and B2B service providers needing crisp 6-panel tri-folds or multi-page lookbooks ready for offset printing or digital PDF sharing.",
    imageUrl: "/images/flyers-brochures.jpg",
    basePricePaise: 8e5,
    compareAtPricePaise: 11e5,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: true,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with InDesign AI, Figma, Canva Magic Design, ChatGPT, and Gemini",
    promptInstructions: "1. Copy the unlocked brochure layout prompt.\n2. Replace [COMPANY_NAME], [SERVICES_LIST], and [OFFER_HIGHLIGHTS].\n3. Use the panel-by-panel wireframe breakdown to lay out your print or interactive PDF brochure.",
    designPrompt: "Design a 6-panel A4 tri-fold corporate brochure and matching promotional flyer for [COMPANY_NAME]. Use an editorial Swiss grid with generous whitespace, deep charcoal-walnut headlines (#2B1D14), sage structural callouts (#3D5A4C), and amber accent dividers (#F59E0B). Cover panel: full-bleed architectural hero image with measured dark scrim and balanced serif title. Inside spread: 3 structured columns covering Company Overview, Core Capabilities ([SERVICES_LIST]), and transparent INR specification tables with tabular numerals. Back panel: location details, helpline, and scannable QR code.",
    optionGroups: [
      {
        id: "layout",
        name: "Layout Format",
        type: "size",
        required: true,
        choices: [
          { id: "trifold-a4", label: "Tri-Fold A4 Brochure + A5 Flyer", priceDeltaPaise: 0 },
          { id: "profile-12p", label: "12-Page Company Profile Layout", priceDeltaPaise: 4e5 },
          { id: "catalogue-24p", label: "24-Page Product Lookbook & Rate Card", priceDeltaPaise: 7e5 }
        ]
      },
      {
        id: "style",
        name: "Editorial Direction",
        type: "finish",
        required: true,
        choices: [
          { id: "corporate-grid", label: "Modern Swiss Corporate Grid", priceDeltaPaise: 0 },
          { id: "magazine-spread", label: "Luxury Editorial Magazine Spread", priceDeltaPaise: 15e4 }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Standard Brand License", multiplier: 1 },
      { quantity: 3, label: "3 Campaign Variants", multiplier: 1.4, discountLabel: "Save 53%" },
      { quantity: 5, label: "Agency Commercial Pack", multiplier: 1.7, discountLabel: "Save 66%" }
    ]
  },
  {
    id: "prod-exhibition-banner-signage-suite",
    title: "Exhibition Booth, Roll-Up Standee & Storefront Signage Suite",
    slug: "exhibition-banner-standee-signage-suite",
    categoryId: "cat-banners-signage",
    categoryName: "Banner & Signage Designs",
    shortDescription: "High-visibility 6\xD73 ft standees, exhibition backdrops, retail fascia signboards & directional signage.",
    description: "Command attention at trade shows, retail launches, and storefronts with our \u20B912,000 large-format banner and signage design suite. Delivers exact distance-legibility typography scales, focal hierarchy, high-contrast color framing, and multi-aspect layout specifications.",
    imageUrl: "/images/banners-signage.jpg",
    basePricePaise: 12e5,
    compareAtPricePaise: 165e4,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: true,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with Midjourney, Adobe Firefly, Illustrator AI, and Figma",
    promptInstructions: "1. Copy the unlocked large-format signage prompt.\n2. Replace [BRAND_NAME], [HEADLINE_MESSAGE], and [BOOTH_OR_STORE_LOCATION].\n3. Apply the specified viewing-distance type hierarchy for crisp large-format printing.",
    designPrompt: "Design a cohesive large-format exhibition and storefront signage kit for [BRAND_NAME] featuring: 1) Vertical 6x3 ft roll-up standee with top eye-level brand crest, bold 3-word headline ([HEADLINE_MESSAGE]) readable from 15 feet, crisp product photography centerpiece, and clean contact strip at waist height. 2) 10x8 ft trade-show backdrop wall with dark walnut-to-forest gradient, subtle architectural linework, and warm amber lighting accents. 3) Illuminated storefront fascia signboard design with high-contrast serif wordmark and generous negative space.",
    optionGroups: [
      {
        id: "coverage",
        name: "Signage Coverage",
        type: "size",
        required: true,
        choices: [
          { id: "standee-fascia", label: "Roll-Up Standee + Fascia Board", priceDeltaPaise: 0 },
          { id: "trade-booth", label: "Full Trade-Show Booth Backdrop", priceDeltaPaise: 5e5 },
          { id: "retail-kit", label: "Complete Retail Store Signage Kit", priceDeltaPaise: 8e5 }
        ]
      },
      {
        id: "aesthetic",
        name: "Visual Style",
        type: "finish",
        required: true,
        choices: [
          { id: "architectural", label: "High-Contrast Architectural", priceDeltaPaise: 0 },
          { id: "heritage-glow", label: "Warm Illuminated Heritage", priceDeltaPaise: 15e4 }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Single Venue License", multiplier: 1 },
      { quantity: 3, label: "3 Size Adaptations", multiplier: 1.35, discountLabel: "Save 55%" },
      { quantity: 5, label: "Multi-Branch Franchise Pack", multiplier: 1.6, discountLabel: "Save 68%" }
    ]
  },
  {
    id: "prod-packaging-label-design-system",
    title: "Artisanal Packaging, Die-Cut Sticker & Bottle Label System",
    slug: "artisanal-packaging-sticker-label-system",
    categoryId: "cat-stickers-labels",
    categoryName: "Sticker & Label Designs",
    shortDescription: "Cohesive D2C bottle labels, folding carton dielines, metallic tamper seals & die-cut sticker sheets.",
    description: "Built for D2C skincare, organic foods, coffee roasters, and gourmet gifting brands at \u20B915,000. Unlocks a complete packaging and label design system with front-label hierarchy, nutrition/ingredient back-panel grids, metallic foil seal badges, and retail box styling.",
    imageUrl: "/images/packaging-label-system.jpg",
    basePricePaise: 15e5,
    compareAtPricePaise: 2e6,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: true,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with Midjourney, Adobe Firefly, Illustrator AI, Figma, and Packdora",
    promptInstructions: "1. Copy the unlocked packaging & label system prompt.\n2. Fill in [BRAND_NAME], [PRODUCT_SKU], [NET_WEIGHT], and [KEY_INGREDIENTS].\n3. Use the included material finish notes (matte uncoated stock + gold foil) when generating mockups or print proofs.",
    designPrompt: "Create a minimalist luxury D2C product packaging and label system for [BRAND_NAME] ([PRODUCT_SKU], [NET_WEIGHT]). Include: 1) Amber glass bottle front wrap label on cream cotton textured paper with brushed gold-foil crest, balanced serif product title, botanical subtitle, and fine hairline border. 2) Rigid matte sage-green folding carton box with debossed monogram on the top flap and clean ingredient/barcode panel on the rear. 3) Matching 40mm circular gold-foil tamper-seal sticker roll designed for unboxing elegance.",
    optionGroups: [
      {
        id: "sku-scope",
        name: "SKU Coverage",
        type: "size",
        required: true,
        choices: [
          { id: "core-3", label: "Core 3-SKU Label Suite", priceDeltaPaise: 0 },
          { id: "line-6", label: "6-SKU Full Product Line", priceDeltaPaise: 5e5 },
          { id: "box-seals", label: "Box Dieline + Foil Seals + Labels", priceDeltaPaise: 8e5 }
        ]
      },
      {
        id: "finish",
        name: "Finish Direction",
        type: "finish",
        required: true,
        choices: [
          { id: "botanical-foil", label: "Botanical Matte & Embossed Foil", priceDeltaPaise: 0 },
          { id: "apothecary", label: "Minimal Apothecary Glass Style", priceDeltaPaise: 2e5 }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Single Brand Line", multiplier: 1 },
      { quantity: 3, label: "3 Variant Colorways", multiplier: 1.3, discountLabel: "Save 57%" },
      { quantity: 5, label: "D2C Agency Pack", multiplier: 1.6, discountLabel: "Save 68%" }
    ]
  },
  {
    id: "prod-royal-wedding-invitation-suite",
    title: "Royal Heritage Wedding Invitation & Multi-Event Card Suite",
    slug: "royal-heritage-wedding-invitation-suite",
    categoryId: "cat-invitations",
    categoryName: "Invitation & Card Designs",
    shortDescription: "Bespoke wedding card suite with ceremony itinerary inserts, RSVP card, monogram crest & digital WhatsApp invite.",
    description: "Celebrate milestone occasions with our \u20B910,000 bespoke invitation design suite. Covers the main ceremony invitation, sangeet/reception inserts, custom couple monogram crest, RSVP card, envelope liner artwork, and mobile-optimized digital invitation format.",
    imageUrl: "/images/invitations-cards.jpg",
    basePricePaise: 1e6,
    compareAtPricePaise: 14e5,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: false,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with Midjourney, Ideogram, Canva, Adobe Firefly, and Figma",
    promptInstructions: "1. Copy the unlocked wedding suite prompt.\n2. Replace [COUPLE_NAMES], [CEREMONY_DATES], [VENUE_CITY], and [FAMILY_HOST_NAMES].\n3. Generate matching print cards (5x7 in) and vertical 9:16 digital invites.",
    designPrompt: "Design a royal Indian heritage wedding invitation suite for [COUPLE_NAMES] taking place on [CEREMONY_DATES] at [VENUE_CITY]. Aesthetic: fine ivory handmade cotton paper framed by delicate temple-arch gold-foil border motifs, deep emerald-sage accents (#2E4035), and custom intertwined couple initials monogram at top center. Include coordinated layouts for: 1) Main Muhurtham/Ceremony Invitation (5x7 in). 2) Reception & Sangeet Insert Card with graceful serif calligraphy hierarchy. 3) RSVP & Venue Map Card. 4) Matching 9:16 mobile WhatsApp digital invite screen.",
    optionGroups: [
      {
        id: "suite-size",
        name: "Invitation Suite Size",
        type: "size",
        required: true,
        choices: [
          { id: "core-3card", label: "Main Invite + RSVP + Save-the-Date", priceDeltaPaise: 0 },
          { id: "box-5card", label: "5-Card Ceremony Box Suite", priceDeltaPaise: 4e5 },
          { id: "print-digital", label: "Full Print Suite + Digital Invite", priceDeltaPaise: 7e5 }
        ]
      },
      {
        id: "art-direction",
        name: "Art Direction",
        type: "finish",
        required: true,
        choices: [
          { id: "temple-gold", label: "South Indian Temple Gold & Emerald", priceDeltaPaise: 0 },
          { id: "floral-foil", label: "Minimal Floral Watercolor & Foil", priceDeltaPaise: 15e4 }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Personal Event License", multiplier: 1 },
      { quantity: 3, label: "3 Theme Drafts", multiplier: 1.35, discountLabel: "Save 55%" },
      { quantity: 5, label: "Event Planner Studio Pack", multiplier: 1.6, discountLabel: "Save 68%" }
    ]
  },
  {
    id: "prod-complete-brand-identity-package",
    title: "Complete 360\xB0 Brand Identity, Website & Stationery Design Kit",
    slug: "complete-360-brand-identity-website-kit",
    categoryId: "cat-website-designs",
    categoryName: "Website Designs",
    shortDescription: "All-in-one \u20B920,000 master brand kit: website UI, logo system, visiting cards, letterheads & brand book.",
    description: "Our all-inclusive \u20B920,000 complete brand launch kit designed for ambitious new companies and rebrands. Unlocks synchronized design prompts across digital and print touchpoints\u2014ensuring your website, logo mark, typography book, business cards, letterheads, and packaging speak one unmistakable visual language.",
    imageUrl: "/images/complete-brand-kit.jpg",
    basePricePaise: 2e6,
    compareAtPricePaise: 3e6,
    turnaroundDays: "Instant Prompt Unlock",
    artworkRequired: false,
    featured: false,
    published: true,
    isSampleData: false,
    promptToolHint: "Works with AI App Builders, Figma AI, Midjourney, Claude, and Gemini",
    promptInstructions: "1. Copy the unlocked 360\xB0 Brand Identity master bundle.\n2. Replace [BRAND_NAME], [INDUSTRY], [BRAND_VALUES], and [TARGET_AUDIENCE].\n3. Run Section A for Logo & Guidelines, Section B for Website UI, and Section C for Print Collateral.",
    designPrompt: "Create a unified 360-degree brand identity system for [BRAND_NAME] in [INDUSTRY]. Part A (Identity & Brand Book): primary architectural wordmark, geometric monogram crest, 60-30-10 color palette (Warm Stone, Deep Walnut #231710, Sage #3D5A4C, Brushed Gold #F59E0B), Fraunces + Plus Jakarta Sans typography specimen, and usage rules. Part B (Flagship Website): responsive desktop and mobile editorial storefront with clean navigation, hero showcase, service/product catalog, and inquiry/checkout flow. Part C (Print Collateral): double-sided foil business card, executive A4 letterhead, wax-sealed envelope, and presentation folder\u2014all sharing identical visual tokens.",
    optionGroups: [
      {
        id: "depth",
        name: "Deliverable Depth",
        type: "size",
        required: true,
        choices: [
          { id: "core-360", label: "Website + Logo + Card + Letterhead", priceDeltaPaise: 0 },
          { id: "brand-packaging", label: "Full Brand Book + Social & Packaging", priceDeltaPaise: 5e5 },
          { id: "enterprise-deck", label: "Enterprise System + Investor Pitch Deck", priceDeltaPaise: 1e6 }
        ]
      },
      {
        id: "delivery",
        name: "Delivery Mode",
        type: "custom",
        required: true,
        choices: [
          { id: "instant", label: "Instant Master Prompt Bundle", priceDeltaPaise: 0 },
          {
            id: "tailored",
            label: "Instant + Dedicated Studio Tailoring",
            priceDeltaPaise: 4e5,
            turnaroundDaysDelta: 2
          }
        ]
      }
    ],
    quantityTiers: [
      { quantity: 1, label: "Single Enterprise Brand", multiplier: 1 },
      { quantity: 3, label: "3 Brand Directions", multiplier: 1.35, discountLabel: "Save 55%" },
      { quantity: 5, label: "Agency Retainer Pack", multiplier: 1.6, discountLabel: "Save 68%" }
    ]
  }
];

// server/store.ts
var isVercelRuntime = process.env.VERCEL === "1";
var DATA_DIR = path2.resolve(process.cwd(), "data");
var DATA_FILE = path2.join(DATA_DIR, "runtime-store.json");
var PRIVATE_ARTWORK_DIR = path2.resolve(process.cwd(), "uploads", "private-artwork");
function ensureDirs() {
  if (!fs2.existsSync(DATA_DIR)) {
    fs2.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs2.existsSync(PRIVATE_ARTWORK_DIR)) {
    fs2.mkdirSync(PRIVATE_ARTWORK_DIR, { recursive: true });
  }
}
function defaultState() {
  return {
    categories: SAMPLE_CATEGORIES,
    products: SAMPLE_PRODUCTS,
    settings: DEFAULT_STORE_SETTINGS,
    orders: [],
    quotes: [],
    artworks: [],
    profiles: {},
    paymentEvents: [],
    admins: []
  };
}
function isLegacySingleSampleCatalog(products) {
  if (!Array.isArray(products) || products.length !== 1) return false;
  const only = products[0];
  return only.id === "prod-ecommerce-website-design" && only.basePricePaise === 49900 && Boolean(only.isSampleData);
}
function readLocalState() {
  if (isVercelRuntime) return defaultState();
  ensureDirs();
  if (!fs2.existsSync(DATA_FILE)) {
    const initial = defaultState();
    fs2.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  try {
    const parsed = JSON.parse(fs2.readFileSync(DATA_FILE, "utf8"));
    const merged = {
      ...defaultState(),
      ...parsed
    };
    if (isLegacySingleSampleCatalog(merged.products)) {
      merged.products = SAMPLE_PRODUCTS;
      fs2.writeFileSync(DATA_FILE, JSON.stringify(merged, null, 2));
    }
    return merged;
  } catch {
    return defaultState();
  }
}
function writeLocalState(state) {
  if (isVercelRuntime) throw new Error("Persistent storage is unavailable.");
  ensureDirs();
  fs2.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}
function stripUndefined(value) {
  if (Array.isArray(value)) {
    return value.map((v) => stripUndefined(v));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== void 0) {
        out[k] = stripUndefined(v);
      }
    }
    return out;
  }
  return value;
}
async function getCatalogData() {
  const client = getDataStoreIfReady();
  if (client) {
    try {
      const [storedCategories, storedProducts, storedSettings] = await Promise.all([
        getAllDocs("categories", { orderBy: "sort_order", ascending: true }),
        getAllDocs("products"),
        getDoc("settings", "storefront")
      ]);
      const categories = storedCategories.length === 0 ? SAMPLE_CATEGORIES : storedCategories;
      const rawProducts = storedProducts.length === 0 ? SAMPLE_PRODUCTS : storedProducts;
      const products = isLegacySingleSampleCatalog(rawProducts) ? SAMPLE_PRODUCTS : rawProducts;
      const settings = storedSettings ?? DEFAULT_STORE_SETTINGS;
      return { categories, products, settings };
    } catch (err) {
      if (isVercelRuntime) throw err;
      console.warn("Supabase catalog fallback:", err instanceof Error ? err.message : err);
    }
  }
  const state = readLocalState();
  return {
    categories: state.categories,
    products: state.products,
    settings: state.settings
  };
}
async function saveProduct(product) {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc("products", product.id, stripUndefined(product));
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    const idx = state.products.findIndex((p) => p.id === product.id);
    if (idx >= 0) {
      state.products[idx] = product;
    } else {
      state.products.push(product);
    }
    writeLocalState(state);
  }
  return product;
}
async function deleteProduct(productId) {
  const client = getDataStoreIfReady();
  if (client) {
    await deleteDoc("products", productId);
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    state.products = state.products.filter((p) => p.id !== productId);
    writeLocalState(state);
  }
}
async function saveCategory(category) {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc("categories", category.id, stripUndefined(category));
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    const idx = state.categories.findIndex((c) => c.id === category.id);
    if (idx >= 0) {
      state.categories[idx] = category;
    } else {
      state.categories.push(category);
    }
    state.categories.sort((a, b) => a.sortOrder - b.sortOrder);
    writeLocalState(state);
  }
  return category;
}
async function deleteCategory(categoryId) {
  const client = getDataStoreIfReady();
  if (client) {
    await deleteDoc("categories", categoryId);
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    state.categories = state.categories.filter((c) => c.id !== categoryId);
    writeLocalState(state);
  }
}
async function saveStoreSettings(settings) {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc("settings", "storefront", stripUndefined(settings));
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    state.settings = settings;
    writeLocalState(state);
  }
  return settings;
}
async function saveArtworkRecord(record, buffer) {
  ensureDirs();
  const userDir = path2.join(PRIVATE_ARTWORK_DIR, record.userId);
  if (!fs2.existsSync(userDir)) {
    fs2.mkdirSync(userDir, { recursive: true });
  }
  const safeName = record.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const localPath = path2.join(userDir, `${record.id}_${safeName}`);
  fs2.writeFileSync(localPath, buffer);
  const client = getDataStoreIfReady();
  if (client) {
    try {
      const { app: app2, config } = initFirebaseAdmin();
      if (app2 && config.storageBucket) {
        const bucket = getStorage(app2).bucket(config.storageBucket);
        const file = bucket.file(record.storagePath);
        await file.save(buffer, { contentType: record.contentType, resumable: false });
      }
      await setDoc("artwork_uploads", record.id, stripUndefined(record));
    } catch (err) {
      console.warn("Firebase Storage/Supabase artwork notice:", err instanceof Error ? err.message : err);
    }
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    state.artworks.push(record);
    writeLocalState(state);
  }
  return record;
}
async function getArtworkRecord(artworkId) {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc("artwork_uploads", artworkId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.artworks.find((a) => a.id === artworkId) || null;
}
async function updateArtworkStatus(artworkId, status, reviewNote) {
  let updatedRecord = null;
  const client = getDataStoreIfReady();
  if (client) {
    const existing = await getDoc("artwork_uploads", artworkId);
    if (existing) {
      updatedRecord = { ...existing, status, reviewNote: reviewNote || "" };
      await setDoc("artwork_uploads", artworkId, stripUndefined(updatedRecord));
    }
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    const item = state.artworks.find((a) => a.id === artworkId);
    if (item) {
      item.status = status;
      item.reviewNote = reviewNote;
      writeLocalState(state);
      return item;
    }
  }
  return updatedRecord;
}
async function readArtworkBuffer(record) {
  const userDir = path2.join(PRIVATE_ARTWORK_DIR, record.userId);
  const safeName = record.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const localPath = path2.join(userDir, `${record.id}_${safeName}`);
  if (fs2.existsSync(localPath)) {
    return fs2.readFileSync(localPath);
  }
  const client = getDataStoreIfReady();
  if (client) {
    try {
      const { app: app2, config } = initFirebaseAdmin();
      if (app2 && config.storageBucket) {
        const [buf] = await getStorage(app2).bucket(config.storageBucket).file(record.storagePath).download();
        return buf;
      }
    } catch {
      return null;
    }
  }
  return null;
}
async function saveOrder(order) {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc("orders", order.id, stripUndefined(order));
    if (isVercelRuntime) return order;
  }
  const state = readLocalState();
  const idx = state.orders.findIndex((o) => o.id === order.id);
  if (idx >= 0) {
    state.orders[idx] = order;
  } else {
    state.orders.unshift(order);
  }
  writeLocalState(state);
  return order;
}
async function updateOrder(orderId, update) {
  const client = getDataStoreIfReady();
  if (client) {
    const current2 = await getDoc("orders", orderId);
    if (!current2) throw new Error("Order not found.");
    const result2 = update(current2);
    if (result2.order !== current2) {
      await setDoc("orders", orderId, stripUndefined(result2.order));
    }
    return result2;
  }
  if (isVercelRuntime) throw new Error("Order storage is unavailable.");
  const state = readLocalState();
  const index = state.orders.findIndex((order) => order.id === orderId);
  if (index === -1) throw new Error("Order not found.");
  const current = state.orders[index];
  const result = update(current);
  if (result.order !== current) {
    state.orders[index] = result.order;
    writeLocalState(state);
  }
  return result;
}
async function getOrderById(orderId) {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc("orders", orderId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.orders.find((o) => o.id === orderId) || null;
}
async function getOrderByRazorpayOrderId(razorpayOrderId) {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDocByColumn("orders", "razorpay_order_id", razorpayOrderId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.orders.find((o) => o.razorpayOrderId === razorpayOrderId) || null;
}
async function listOrdersForUser(userId) {
  const client = getDataStoreIfReady();
  if (client) {
    return getDocsByColumn("orders", "user_id", userId, {
      orderBy: "created_at_text",
      ascending: false
    });
  }
  const state = readLocalState();
  return state.orders.filter((o) => o.userId === userId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
async function listAllOrders() {
  const client = getDataStoreIfReady();
  if (client) {
    return getAllDocs("orders", { orderBy: "created_at_text", ascending: false });
  }
  const state = readLocalState();
  return [...state.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
async function recordPaymentEventIfNew(event) {
  const client = getDataStoreIfReady();
  if (client) {
    return insertDocIfAbsent("payment_events", event.id, stripUndefined(event));
  }
  const state = readLocalState();
  if (state.paymentEvents.some((e) => e.id === event.id)) {
    return false;
  }
  state.paymentEvents.push(event);
  writeLocalState(state);
  return true;
}
async function saveQuote(quote) {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc("quotes", quote.id, stripUndefined(quote));
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    const idx = state.quotes.findIndex((q) => q.id === quote.id);
    if (idx >= 0) {
      state.quotes[idx] = quote;
    } else {
      state.quotes.unshift(quote);
    }
    writeLocalState(state);
  }
  return quote;
}
async function getQuoteById(quoteId) {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc("quotes", quoteId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.quotes.find((q) => q.id === quoteId) || null;
}
async function listQuotesForUser(userId) {
  const client = getDataStoreIfReady();
  if (client) {
    return getDocsByColumn("quotes", "user_id", userId, {
      orderBy: "created_at_text",
      ascending: false
    });
  }
  const state = readLocalState();
  return state.quotes.filter((q) => q.userId === userId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
async function listAllQuotes() {
  const client = getDataStoreIfReady();
  if (client) {
    return getAllDocs("quotes", { orderBy: "created_at_text", ascending: false });
  }
  const state = readLocalState();
  return [...state.quotes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
async function getUserProfile(uid, email) {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc("users", uid);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  if (state.profiles[uid]) {
    return state.profiles[uid];
  }
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const created = {
    uid,
    email,
    addresses: [],
    wishlistProductIds: [],
    createdAt: now,
    updatedAt: now
  };
  if (isVercelRuntime) {
    if (!client) return created;
    await insertDocIfAbsent("users", uid, stripUndefined(created));
    const stored = await getDoc("users", uid);
    return stored ?? created;
  }
  state.profiles[uid] = created;
  writeLocalState(state);
  return created;
}
async function saveUserProfile(profile) {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc("users", profile.uid);
    const merged = stored ? { ...stored, ...profile } : profile;
    await setDoc("users", profile.uid, stripUndefined(merged));
    if (isVercelRuntime) return profile;
  }
  const state = readLocalState();
  state.profiles[profile.uid] = profile;
  writeLocalState(state);
  return profile;
}

// server.ts
function getRazorpayClient() {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    return null;
  }
  return {
    keyId,
    keySecret,
    client: new Razorpay({ key_id: keyId, key_secret: keySecret })
  };
}
async function requireAuth(req, res, next) {
  try {
    const user = await verifyBearerToken(req.headers.authorization);
    if (!user) {
      res.status(401).json({ error: "Authentication required. Please sign in." });
      return;
    }
    req.user = user;
    next();
  } catch (err) {
    res.status(401).json({
      error: err instanceof Error ? err.message : "Invalid or expired authentication token."
    });
  }
}
function requireAdmin(req, res, next) {
  if (!req.user?.isAdmin) {
    res.status(403).json({ error: "Admin privileges required for this action." });
    return;
  }
  next();
}
var upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }
});
function sanitizeProductForPublic(product) {
  const { designPrompt, promptInstructions, ...publicFields } = product;
  return {
    ...publicFields,
    hasPromptDeliverable: Boolean(designPrompt && designPrompt.trim().length > 0)
  };
}
function sanitizeOrderForCustomer(order) {
  if (order.paymentStatus === "paid") {
    return order;
  }
  return {
    ...order,
    items: order.items.map((item) => {
      const { unlockedPrompt: _up, promptInstructions: _pi, ...safeItem } = item;
      return safeItem;
    })
  };
}
function resolveServerPort() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--port" && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else if (args[i].startsWith("--port=")) {
      const parsed = Number(args[i].slice("--port=".length));
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  if (process.env.NODE_ENV === "production" && process.env.PORT) {
    const parsed = Number(process.env.PORT);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 3e3;
}
function createApiApp() {
  const app2 = express();
  const port = resolveServerPort();
  initFirebaseAdmin();
  app2.post(
    "/api/webhooks/razorpay",
    express.raw({ type: "application/json" }),
    async (req, res) => {
      const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim();
      if (!webhookSecret) {
        res.status(503).json({ error: "RAZORPAY_WEBHOOK_SECRET is not configured." });
        return;
      }
      const signature = req.headers["x-razorpay-signature"];
      if (typeof signature !== "string" || !Buffer.isBuffer(req.body)) {
        res.status(400).json({ error: "Missing webhook signature or raw payload." });
        return;
      }
      const valid = verifyRazorpayWebhookSignature(req.body, signature, webhookSecret);
      if (!valid) {
        res.status(400).json({ error: "Invalid Razorpay webhook signature." });
        return;
      }
      try {
        const eventPayload = JSON.parse(req.body.toString("utf8"));
        const eventName = eventPayload.event || "unknown";
        const paymentEntity = eventPayload.payload?.payment?.entity;
        if (!paymentEntity?.order_id || !paymentEntity?.id) {
          res.json({ received: true, ignored: true });
          return;
        }
        const headerEventId = req.headers["x-razorpay-event-id"];
        const eventId = typeof headerEventId === "string" && headerEventId.trim() ? headerEventId.trim() : `wh_${eventName}_${paymentEntity.id}_${paymentEntity.status}`;
        const isNew = await recordPaymentEventIfNew({
          id: eventId,
          eventType: eventName,
          razorpayOrderId: paymentEntity.order_id,
          razorpayPaymentId: paymentEntity.id,
          processedAt: (/* @__PURE__ */ new Date()).toISOString()
        });
        if (!isNew) {
          res.json({ received: true, duplicate: true });
          return;
        }
        const order = await getOrderByRazorpayOrderId(paymentEntity.order_id);
        if (!order) {
          res.status(404).json({ error: "Order not found for Razorpay order ID." });
          return;
        }
        const transition = await updateOrder(
          order.id,
          (current) => applyVerifiedPaymentTransition(current, {
            razorpayOrderId: paymentEntity.order_id,
            razorpayPaymentId: paymentEntity.id,
            amountPaise: paymentEntity.amount,
            currency: paymentEntity.currency,
            status: paymentEntity.status,
            actor: "razorpay_webhook",
            nowIso: (/* @__PURE__ */ new Date()).toISOString()
          })
        );
        res.json({
          received: true,
          orderId: transition.order.id,
          paymentStatus: transition.order.paymentStatus,
          fulfillmentStatus: transition.order.fulfillmentStatus,
          alreadyPaid: transition.alreadyPaid
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Failed to process Razorpay webhook."
        });
      }
    }
  );
  app2.use(express.json({ limit: "2mb" }));
  app2.get("/api/health", (_req, res) => {
    res.json({ ok: true, service: "sri-parameshmari-printers" });
  });
  app2.get("/api/config/status", async (_req, res) => {
    const rzp = getRazorpayClient();
    const { hasServiceAccount, dataProjectId, config } = initFirebaseAdmin();
    const appUrl = process.env.APP_URL || `http://localhost:${port}`;
    res.json({
      razorpayConfigured: Boolean(rzp) && (!isVercelRuntime || Boolean(getDataStoreIfReady())),
      razorpayKeyId: rzp?.keyId || null,
      razorpayMode: rzp?.keyId.startsWith("rzp_live_") ? "live" : "test",
      webhookSecretConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET?.trim()),
      firebaseAdminConfigured: hasServiceAccount,
      firebaseAuthProjectId: config.projectId,
      firebaseDataProjectId: dataProjectId,
      maxArtworkSizeMb: Number(process.env.MAX_ARTWORK_SIZE_MB || 25),
      webhookUrlHint: `${appUrl.replace(/\/$/, "")}/api/webhooks/razorpay`
    });
  });
  app2.get("/api/catalog", async (_req, res) => {
    try {
      const data = await getCatalogData();
      res.json({
        categories: data.categories.filter((c) => c.active),
        products: data.products.filter((p) => p.published).map(sanitizeProductForPublic),
        settings: data.settings
      });
    } catch (error) {
      console.error("Unable to load catalog:", error);
      res.status(503).json({ error: "The storefront is temporarily unavailable." });
    }
  });
  app2.post(
    "/api/artwork/upload",
    requireAuth,
    upload.single("file"),
    async (req, res) => {
      try {
        const user = req.user;
        const file = req.file;
        if (!file) {
          res.status(400).json({ error: "No artwork file uploaded." });
          return;
        }
        const { settings } = await getCatalogData();
        const maxMb = settings.maxArtworkSizeMb || Number(process.env.MAX_ARTWORK_SIZE_MB || 25);
        const validation = validateArtworkFile(file.originalname, file.mimetype, file.size, maxMb);
        if (!validation.valid) {
          res.status(400).json({ error: validation.error });
          return;
        }
        const id = `art_${crypto2.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
        const record = {
          id,
          userId: user.uid,
          fileName: file.originalname,
          contentType: file.mimetype,
          sizeBytes: file.size,
          storagePath: `artwork/${user.uid}/${id}_${safeName}`,
          status: "uploaded",
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        };
        await saveArtworkRecord(record, file.buffer);
        res.status(201).json({
          artworkId: record.id,
          fileName: record.fileName,
          contentType: record.contentType,
          sizeBytes: record.sizeBytes,
          status: record.status
        });
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : "Artwork upload failed."
        });
      }
    }
  );
  app2.get("/api/artwork/:id/file", requireAuth, async (req, res) => {
    const user = req.user;
    const record = await getArtworkRecord(String(req.params.id));
    if (!record) {
      res.status(404).json({ error: "Artwork file not found." });
      return;
    }
    if (record.userId !== user.uid && !user.isAdmin) {
      res.status(403).json({ error: "Forbidden: you do not have access to this private artwork." });
      return;
    }
    const buf = await readArtworkBuffer(record);
    if (!buf) {
      res.status(404).json({ error: "Artwork file binary not found in storage." });
      return;
    }
    res.setHeader("Content-Type", record.contentType);
    res.setHeader("Content-Disposition", `inline; filename="${record.fileName.replace(/"/g, "")}"`);
    res.send(buf);
  });
  app2.get("/api/profile", requireAuth, async (req, res) => {
    const profile = await getUserProfile(req.user.uid, req.user.email);
    res.json({ profile, isAdmin: req.user.isAdmin });
  });
  app2.put("/api/profile", requireAuth, async (req, res) => {
    const existing = await getUserProfile(req.user.uid, req.user.email);
    const body = req.body;
    const updated = await saveUserProfile({
      ...existing,
      uid: req.user.uid,
      email: req.user.email || existing.email,
      displayName: typeof body.displayName === "string" ? body.displayName.slice(0, 120) : existing.displayName,
      phone: typeof body.phone === "string" ? body.phone.slice(0, 30) : existing.phone,
      companyName: typeof body.companyName === "string" ? body.companyName.slice(0, 120) : existing.companyName,
      gstin: typeof body.gstin === "string" ? body.gstin.slice(0, 20) : existing.gstin,
      addresses: Array.isArray(body.addresses) ? body.addresses.slice(0, 10) : existing.addresses,
      wishlistProductIds: Array.isArray(body.wishlistProductIds) ? body.wishlistProductIds.slice(0, 100) : existing.wishlistProductIds,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    res.json({ profile: updated });
  });
  app2.post("/api/orders/checkout", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (isVercelRuntime && !getDataStoreIfReady()) {
        res.status(503).json({ error: "Checkout is temporarily unavailable because order storage is offline." });
        return;
      }
      const rzp = getRazorpayClient();
      if (!rzp) {
        res.status(503).json({
          code: "RAZORPAY_NOT_CONFIGURED",
          error: "Razorpay Test Mode keys (RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET) are not configured on the server yet."
        });
        return;
      }
      const body = req.body;
      if (!Array.isArray(body.items) || body.items.length === 0) {
        res.status(400).json({ error: "Your cart is empty." });
        return;
      }
      const { products, settings } = await getCatalogData();
      const deliveryMethod = body.deliveryMethod === "pickup" && settings.pickupEnabled ? "pickup" : body.deliveryMethod === "shipping" && settings.shippingEnabled ? "shipping" : "digital";
      const customerName = body.customerName?.trim();
      const rawPhone = body.customerPhone?.trim() || "";
      const phoneDigits = rawPhone.replace(/\D/g, "");
      const customerPhone = phoneDigits.length === 10 ? `+91${phoneDigits}` : rawPhone.startsWith("+") ? rawPhone.replace(/\s+/g, "") : phoneDigits ? `+${phoneDigits}` : rawPhone;
      const customerEmail = (body.customerEmail || user.email || "").trim().toLowerCase();
      if (!customerName || !customerPhone) {
        res.status(400).json({ error: "Customer name and phone number are required." });
        return;
      }
      if (deliveryMethod === "shipping") {
        const addr = body.shippingAddress;
        if (!addr?.line1 || !addr?.city || !addr?.state || !addr?.postalCode) {
          res.status(400).json({ error: "Complete shipping address is required for courier delivery." });
          return;
        }
      }
      const orderItems = [];
      for (const clientItem of body.items) {
        const product = products.find((p) => p.id === clientItem.productId && p.published);
        if (!product) {
          res.status(400).json({ error: `Design product "${clientItem.productId}" is unavailable.` });
          return;
        }
        const priced = calculateItemPricing(
          product,
          clientItem.selectedOptions || {},
          Number(clientItem.quantity)
        );
        let verifiedArtwork = null;
        if (clientItem.artwork?.artworkId) {
          const artRec = await getArtworkRecord(clientItem.artwork.artworkId);
          if (!artRec || artRec.userId !== user.uid) {
            res.status(403).json({
              error: `Attached reference file for "${product.title}" is missing or does not belong to your account.`
            });
            return;
          }
          verifiedArtwork = {
            artworkId: artRec.id,
            fileName: artRec.fileName,
            contentType: artRec.contentType,
            sizeBytes: artRec.sizeBytes,
            status: artRec.status,
            reviewNote: artRec.reviewNote
          };
        } else if (product.artworkRequired) {
          res.status(400).json({
            error: `Reference upload is required for "${product.title}" before checkout.`
          });
          return;
        }
        const brandBrief = typeof clientItem.brandBrief === "string" && clientItem.brandBrief.trim() ? clientItem.brandBrief.trim().slice(0, 1200) : "";
        const basePrompt = product.designPrompt || `Design prompt for ${product.title}. Contact ${settings.email} with your order number if you need a tailored prompt.`;
        orderItems.push({
          cartItemId: clientItem.cartItemId || crypto2.randomUUID(),
          productId: product.id,
          title: product.title,
          imageUrl: product.imageUrl,
          selectedOptions: clientItem.selectedOptions || {},
          selectedOptionLabels: priced.selectedOptionLabels,
          quantity: Number(clientItem.quantity),
          lineTotalPaise: priced.unitPackPricePaise,
          turnaroundDays: priced.turnaroundDays,
          artworkRequired: product.artworkRequired,
          brandBrief,
          artwork: verifiedArtwork,
          unlockedPrompt: buildTailoredOrderPrompt(
            basePrompt,
            priced.selectedOptionLabels,
            brandBrief
          ),
          promptInstructions: product.promptInstructions,
          promptToolHint: product.promptToolHint
        });
      }
      const totals = calculateOrderTotals(
        orderItems.map((i) => ({ unitPackPricePaise: i.lineTotalPaise })),
        deliveryMethod,
        settings
      );
      const orderId = `ord_${crypto2.randomUUID().replace(/-/g, "").slice(0, 14)}`;
      const orderNumber = `SPP-${(/* @__PURE__ */ new Date()).getFullYear()}-${Math.floor(1e5 + Math.random() * 9e5)}`;
      const rzpOrder = await rzp.client.orders.create({
        amount: totals.totalPaise,
        currency: "INR",
        receipt: orderNumber,
        notes: {
          internalOrderId: orderId,
          userId: user.uid
        }
      });
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const newOrder = {
        id: orderId,
        orderNumber,
        userId: user.uid,
        customerEmail: customerEmail || user.email || "",
        customerName,
        customerPhone,
        deliveryMethod,
        shippingAddress: deliveryMethod === "shipping" ? body.shippingAddress || null : null,
        items: orderItems,
        subtotalPaise: totals.subtotalPaise,
        shippingPaise: totals.shippingPaise,
        taxPaise: totals.taxPaise,
        totalPaise: totals.totalPaise,
        currency: "INR",
        paymentStatus: "pending",
        fulfillmentStatus: "awaiting_payment",
        razorpayOrderId: rzpOrder.id,
        fulfillmentHistory: [
          {
            status: "awaiting_payment",
            note: "Design order locked on server. Prompt unlocks immediately upon Razorpay payment verification.",
            updatedBy: user.uid,
            timestamp: now
          }
        ],
        createdAt: now,
        updatedAt: now
      };
      await saveOrder(newOrder);
      res.status(201).json({
        order: sanitizeOrderForCustomer(newOrder),
        razorpay: {
          keyId: rzp.keyId,
          orderId: rzpOrder.id,
          amountPaise: totals.totalPaise,
          currency: "INR"
        }
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Unable to initiate checkout."
      });
    }
  });
  app2.post("/api/orders/:id/verify-payment", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      const rzp = getRazorpayClient();
      if (!rzp) {
        res.status(503).json({ error: "Razorpay credentials not configured." });
        return;
      }
      const order = await getOrderById(String(req.params.id));
      if (!order) {
        res.status(404).json({ error: "Order not found." });
        return;
      }
      if (order.userId !== user.uid && !user.isAdmin) {
        res.status(403).json({ error: "Forbidden." });
        return;
      }
      const { razorpay_payment_id, razorpay_signature } = req.body;
      if (!order.razorpayOrderId || !razorpay_payment_id || !razorpay_signature) {
        res.status(400).json({ error: "Missing Razorpay payment confirmation fields." });
        return;
      }
      const validSig = verifyRazorpayCheckoutSignature(
        order.razorpayOrderId,
        razorpay_payment_id,
        razorpay_signature,
        rzp.keySecret
      );
      if (!validSig) {
        res.status(400).json({ error: "Payment signature verification failed." });
        return;
      }
      const payment = await rzp.client.payments.fetch(razorpay_payment_id);
      if (payment.order_id !== order.razorpayOrderId) {
        res.status(400).json({ error: "Payment does not match the server Razorpay order ID." });
        return;
      }
      const isNew = await recordPaymentEventIfNew({
        id: `chk_${razorpay_payment_id}_${payment.status}`,
        eventType: "checkout.verify",
        razorpayOrderId: order.razorpayOrderId,
        razorpayPaymentId: razorpay_payment_id,
        processedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      const latestOrder = await getOrderById(order.id) || order;
      if (!isNew && latestOrder.paymentStatus === "paid") {
        res.json({ order: latestOrder, alreadyPaid: true });
        return;
      }
      const transition = await updateOrder(
        order.id,
        (current) => applyVerifiedPaymentTransition(current, {
          razorpayOrderId: payment.order_id,
          razorpayPaymentId: payment.id,
          amountPaise: Number(payment.amount),
          currency: payment.currency,
          status: payment.status,
          actor: "checkout_verify",
          nowIso: (/* @__PURE__ */ new Date()).toISOString()
        })
      );
      res.json({ order: sanitizeOrderForCustomer(transition.order), alreadyPaid: transition.alreadyPaid });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Payment verification failed."
      });
    }
  });
  app2.post("/api/orders/:id/retry-payment", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      const rzp = getRazorpayClient();
      if (!rzp) {
        res.status(503).json({
          code: "RAZORPAY_NOT_CONFIGURED",
          error: "Razorpay credentials not configured."
        });
        return;
      }
      const order = await getOrderById(String(req.params.id));
      if (!order) {
        res.status(404).json({ error: "Order not found." });
        return;
      }
      if (order.userId !== user.uid) {
        res.status(403).json({ error: "Forbidden." });
        return;
      }
      if (order.paymentStatus === "paid") {
        res.json({ order, razorpay: null });
        return;
      }
      if (!order.razorpayOrderId) {
        res.status(409).json({ error: "This order has no Razorpay reference. Contact support with your order number." });
        return;
      }
      const razorpayOrderId = order.razorpayOrderId;
      const payments = await rzp.client.orders.fetchPayments(razorpayOrderId);
      const captured = payments.items.find((payment) => payment.status === "captured");
      if (captured) {
        const transition = await updateOrder(
          order.id,
          (current2) => applyVerifiedPaymentTransition(current2, {
            razorpayOrderId,
            razorpayPaymentId: captured.id,
            amountPaise: Number(captured.amount),
            currency: captured.currency,
            status: captured.status,
            actor: "retry_payment",
            nowIso: (/* @__PURE__ */ new Date()).toISOString()
          })
        );
        res.json({ order: transition.order, razorpay: null });
        return;
      }
      const current = await getOrderById(order.id);
      if (!current || current.razorpayOrderId !== razorpayOrderId) {
        res.status(409).json({ error: "The order changed. Refresh it and check payment status." });
        return;
      }
      if (current.paymentStatus === "paid") {
        res.json({ order: current, razorpay: null });
        return;
      }
      if (payments.items.some((payment) => payment.status === "authorized")) {
        res.status(409).json({ error: "Razorpay is confirming your payment. Use Check Payment Status before paying again." });
        return;
      }
      res.json({
        order: sanitizeOrderForCustomer(current),
        razorpay: {
          keyId: rzp.keyId,
          orderId: razorpayOrderId,
          amountPaise: current.totalPaise,
          currency: current.currency
        }
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Unable to retry payment."
      });
    }
  });
  app2.post(
    "/api/orders/:id/check-payment-status",
    requireAuth,
    async (req, res) => {
      try {
        const user = req.user;
        const rzp = getRazorpayClient();
        if (!rzp) {
          res.status(503).json({ error: "Razorpay credentials not configured." });
          return;
        }
        const order = await getOrderById(String(req.params.id));
        if (!order) {
          res.status(404).json({ error: "Order not found." });
          return;
        }
        if (order.userId !== user.uid && !user.isAdmin) {
          res.status(403).json({ error: "Forbidden." });
          return;
        }
        if (order.paymentStatus === "paid" || !order.razorpayOrderId) {
          res.json({ order: sanitizeOrderForCustomer(order) });
          return;
        }
        const razorpayOrderId = order.razorpayOrderId;
        const payments = await rzp.client.orders.fetchPayments(razorpayOrderId);
        const captured = payments.items.find((payment) => payment.status === "captured");
        const authorized = payments.items.some((payment) => payment.status === "authorized");
        const failed = payments.items.find((payment) => payment.status === "failed");
        const targetPayment = captured || (authorized ? void 0 : failed);
        if (!targetPayment) {
          res.json({
            order: sanitizeOrderForCustomer(order),
            message: "Payment is still awaiting confirmation from Razorpay."
          });
          return;
        }
        const transition = await updateOrder(
          order.id,
          (current) => applyVerifiedPaymentTransition(current, {
            razorpayOrderId,
            razorpayPaymentId: targetPayment.id,
            amountPaise: Number(targetPayment.amount),
            currency: targetPayment.currency,
            status: targetPayment.status,
            actor: "status_check",
            nowIso: (/* @__PURE__ */ new Date()).toISOString()
          })
        );
        res.json({ order: sanitizeOrderForCustomer(transition.order) });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Failed to check payment status."
        });
      }
    }
  );
  app2.post("/api/orders/:id/mark-failed", requireAuth, async (req, res) => {
    const user = req.user;
    const order = await getOrderById(String(req.params.id));
    if (!order) {
      res.status(404).json({ error: "Order not found." });
      return;
    }
    if (order.userId !== user.uid) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 240) : "Checkout cancelled or payment declined.";
    const { code, source, step, reason: gatewayReason, paymentId } = req.body?.failure ?? {};
    const safeField = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : void 0;
    console.info("Razorpay Checkout payment.failed", {
      orderNumber: order.orderNumber,
      razorpayOrderId: order.razorpayOrderId,
      paymentId: safeField(paymentId),
      code: safeField(code),
      source: safeField(source),
      step: safeField(step),
      reason: safeField(gatewayReason)
    });
    try {
      const result = await updateOrder(order.id, (current) => ({
        order: current.paymentStatus === "paid" || current.razorpayOrderId !== order.razorpayOrderId ? current : {
          ...current,
          paymentStatus: "failed",
          paymentFailureReason: reason,
          updatedAt: (/* @__PURE__ */ new Date()).toISOString()
        }
      }));
      res.json({ order: sanitizeOrderForCustomer(result.order) });
    } catch {
      res.status(500).json({ error: "Payment failure could not be saved. Use Check Payment Status." });
    }
  });
  app2.get("/api/orders/my", requireAuth, async (req, res) => {
    const orders = await listOrdersForUser(req.user.uid);
    res.json({ orders: orders.map(sanitizeOrderForCustomer) });
  });
  app2.get("/api/orders/:id", requireAuth, async (req, res) => {
    const order = await getOrderById(String(req.params.id));
    if (!order) {
      res.status(404).json({ error: "Order not found." });
      return;
    }
    if (order.userId !== req.user.uid && !req.user.isAdmin) {
      res.status(403).json({ error: "Forbidden: you can only view your own orders." });
      return;
    }
    res.json({ order: req.user.isAdmin ? order : sanitizeOrderForCustomer(order) });
  });
  app2.post("/api/quotes", requireAuth, async (req, res) => {
    const user = req.user;
    const body = req.body;
    if (!body.customerName || !body.productType || !body.quantity || Number(body.quantity) < 1) {
      res.status(400).json({ error: "Name, product type, and quantity are required." });
      return;
    }
    if (body.artworkId) {
      const art = await getArtworkRecord(body.artworkId);
      if (!art || art.userId !== user.uid) {
        res.status(403).json({ error: "Attached artwork is invalid or unauthorized." });
        return;
      }
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const quote = {
      id: `q_${crypto2.randomUUID().replace(/-/g, "").slice(0, 14)}`,
      userId: user.uid,
      customerName: body.customerName.trim().slice(0, 120),
      customerEmail: (body.customerEmail || user.email).trim().slice(0, 200),
      customerPhone: body.customerPhone?.trim().slice(0, 30),
      productType: body.productType.trim().slice(0, 120),
      quantity: Math.round(Number(body.quantity)),
      dimensions: body.dimensions?.trim().slice(0, 120),
      paperAndFinish: body.paperAndFinish?.trim().slice(0, 200),
      notes: body.notes?.trim().slice(0, 2e3),
      artworkId: body.artworkId,
      artworkFileName: body.artworkFileName,
      status: "submitted",
      createdAt: now,
      updatedAt: now
    };
    await saveQuote(quote);
    res.status(201).json({ quote });
  });
  app2.get("/api/quotes/my", requireAuth, async (req, res) => {
    const quotes = await listQuotesForUser(req.user.uid);
    res.json({ quotes });
  });
  app2.get("/api/admin/overview", requireAuth, requireAdmin, async (_req, res) => {
    const [orders, quotes, catalog] = await Promise.all([
      listAllOrders(),
      listAllQuotes(),
      getCatalogData()
    ]);
    const paidOrders = orders.filter((o) => o.paymentStatus === "paid");
    const verifiedRevenuePaise = paidOrders.reduce((sum, o) => sum + o.totalPaise, 0);
    const openPrintJobs = paidOrders.filter((o) => o.fulfillmentStatus !== "completed").length;
    const openQuotes = quotes.filter((q) => q.status === "submitted" || q.status === "reviewing").length;
    res.json({
      stats: {
        totalOrders: orders.length,
        paidOrdersCount: paidOrders.length,
        verifiedRevenuePaise,
        openPrintJobs,
        openQuotes,
        totalProducts: catalog.products.length
      },
      orders,
      quotes,
      categories: catalog.categories,
      products: catalog.products,
      settings: catalog.settings
    });
  });
  app2.patch(
    "/api/admin/orders/:id/fulfillment",
    requireAuth,
    requireAdmin,
    async (req, res) => {
      const order = await getOrderById(String(req.params.id));
      if (!order) {
        res.status(404).json({ error: "Order not found." });
        return;
      }
      const nextStatus = req.body?.fulfillmentStatus;
      const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.trim().slice(0, 400) : `Print status updated to ${nextStatus}.`;
      const check = canTransitionFulfillment(
        order.fulfillmentStatus,
        nextStatus,
        order.paymentStatus,
        order.deliveryMethod
      );
      if (!check.allowed) {
        res.status(400).json({ error: check.reason });
        return;
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const updated = {
        ...order,
        fulfillmentStatus: nextStatus,
        updatedAt: now,
        fulfillmentHistory: [
          ...order.fulfillmentHistory,
          {
            status: nextStatus,
            note,
            updatedBy: req.user.email || req.user.uid,
            timestamp: now
          }
        ]
      };
      await saveOrder(updated);
      res.json({ order: updated });
    }
  );
  app2.patch(
    "/api/admin/orders/:id/artwork-review",
    requireAuth,
    requireAdmin,
    async (req, res) => {
      const order = await getOrderById(String(req.params.id));
      if (!order) {
        res.status(404).json({ error: "Order not found." });
        return;
      }
      const { artworkId, status, reviewNote } = req.body;
      if (!artworkId || status !== "approved" && status !== "revision_requested") {
        res.status(400).json({ error: "Invalid artwork review payload." });
        return;
      }
      await updateArtworkStatus(artworkId, status, reviewNote);
      const updatedItems = order.items.map(
        (item) => item.artwork?.artworkId === artworkId ? {
          ...item,
          artwork: {
            ...item.artwork,
            status,
            reviewNote
          }
        } : item
      );
      const updatedOrder = {
        ...order,
        items: updatedItems,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      await saveOrder(updatedOrder);
      res.json({ order: updatedOrder });
    }
  );
  app2.patch(
    "/api/admin/orders/:id/deliver-prompt",
    requireAuth,
    requireAdmin,
    async (req, res) => {
      const order = await getOrderById(String(req.params.id));
      if (!order) {
        res.status(404).json({ error: "Order not found." });
        return;
      }
      if (order.paymentStatus !== "paid") {
        res.status(400).json({ error: "Cannot deliver custom prompts on an unpaid order." });
        return;
      }
      const { cartItemId, unlockedPrompt, promptInstructions, promptToolHint } = req.body;
      if (!cartItemId || !unlockedPrompt || !unlockedPrompt.trim()) {
        res.status(400).json({ error: "Item ID and prompt text are required." });
        return;
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      let found = false;
      const updatedItems = order.items.map((item) => {
        if (item.cartItemId !== cartItemId) return item;
        found = true;
        return {
          ...item,
          unlockedPrompt: unlockedPrompt.trim().slice(0, 8e3),
          promptInstructions: typeof promptInstructions === "string" ? promptInstructions.trim().slice(0, 2e3) : item.promptInstructions,
          promptToolHint: typeof promptToolHint === "string" ? promptToolHint.trim().slice(0, 300) : item.promptToolHint,
          promptUpdatedAt: now
        };
      });
      if (!found) {
        res.status(404).json({ error: "Order item not found." });
        return;
      }
      const updatedOrder = {
        ...order,
        items: updatedItems,
        fulfillmentStatus: "completed",
        updatedAt: now,
        fulfillmentHistory: [
          ...order.fulfillmentHistory,
          {
            status: "completed",
            note: "Custom design prompt delivered/updated by studio admin.",
            updatedBy: req.user.email || req.user.uid,
            timestamp: now
          }
        ]
      };
      await saveOrder(updatedOrder);
      res.json({ order: updatedOrder });
    }
  );
  app2.patch("/api/admin/quotes/:id", requireAuth, requireAdmin, async (req, res) => {
    const existing = await getQuoteById(String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: "Quote request not found." });
      return;
    }
    const { status, quotedPricePaise, adminResponse } = req.body;
    const updated = {
      ...existing,
      status: status || existing.status,
      quotedPricePaise: typeof quotedPricePaise === "number" ? Math.round(quotedPricePaise) : existing.quotedPricePaise,
      adminResponse: typeof adminResponse === "string" ? adminResponse.slice(0, 1500) : existing.adminResponse,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    await saveQuote(updated);
    res.json({ quote: updated });
  });
  app2.post("/api/admin/products", requireAuth, requireAdmin, async (req, res) => {
    const body = req.body;
    if (!body.title || !body.categoryId) {
      res.status(400).json({ error: "Title and category are required." });
      return;
    }
    const id = body.id?.trim() || `prod_${crypto2.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const product = {
      ...body,
      id,
      slug: body.slug || body.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
      basePricePaise: Math.max(100, Math.round(Number(body.basePricePaise || 0))),
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    await saveProduct(product);
    res.status(201).json({ product });
  });
  app2.put("/api/admin/products/:id", requireAuth, requireAdmin, async (req, res) => {
    const body = req.body;
    const product = {
      ...body,
      id: String(req.params.id),
      basePricePaise: Math.max(100, Math.round(Number(body.basePricePaise || 0))),
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    await saveProduct(product);
    res.json({ product });
  });
  app2.delete("/api/admin/products/:id", requireAuth, requireAdmin, async (req, res) => {
    await deleteProduct(String(req.params.id));
    res.json({ deleted: true });
  });
  app2.post("/api/admin/categories", requireAuth, requireAdmin, async (req, res) => {
    const body = req.body;
    if (!body.name) {
      res.status(400).json({ error: "Category name is required." });
      return;
    }
    const id = body.id?.trim() || `cat_${crypto2.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const category = {
      ...body,
      id,
      slug: body.slug || body.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
      sortOrder: Number(body.sortOrder || 99),
      active: body.active !== false
    };
    await saveCategory(category);
    res.status(201).json({ category });
  });
  app2.put("/api/admin/categories/:id", requireAuth, requireAdmin, async (req, res) => {
    const body = req.body;
    const category = {
      ...body,
      id: String(req.params.id)
    };
    await saveCategory(category);
    res.json({ category });
  });
  app2.delete("/api/admin/categories/:id", requireAuth, requireAdmin, async (req, res) => {
    await deleteCategory(String(req.params.id));
    res.json({ deleted: true });
  });
  app2.put("/api/admin/settings", requireAuth, requireAdmin, async (req, res) => {
    const body = req.body;
    const updated = {
      ...body,
      id: "storefront",
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    await saveStoreSettings(updated);
    res.json({ settings: updated });
  });
  return app2;
}
async function startServer() {
  const app2 = createApiApp();
  const port = resolveServerPort();
  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer } = await import("vite");
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app2.use(vite.middlewares);
  } else {
    const distDir = path3.resolve(process.cwd(), "dist");
    app2.use(express.static(distDir));
    app2.get("*", (_req, res) => {
      const indexFile = path3.join(distDir, "index.html");
      if (fs3.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send("Build output not found. Run npm run build first.");
      }
    });
  }
  app2.listen(port, "0.0.0.0", () => {
    console.log(`Sri Parameshmari Printers server running on http://0.0.0.0:${port}`);
  });
}
var entryBase = process.argv[1] ? path3.basename(process.argv[1]).replace(/\.(ts|js|mjs|cjs)$/, "") : "";
if (entryBase === "server") {
  void startServer();
}

// scripts/build-api.ts
var app = createApiApp();
var build_api_default = app;
export {
  build_api_default as default
};
