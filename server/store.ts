import fs from 'node:fs';
import path from 'node:path';
import { getStorage } from 'firebase-admin/storage';
import {
  DEFAULT_STORE_SETTINGS,
  SAMPLE_CATEGORIES,
  SAMPLE_PRODUCTS,
} from '../src/lib/catalogDefaults';
import type {
  Category,
  Order,
  Product,
  QuoteRequest,
  StoreSettings,
  UserProfile,
} from '../src/types/print';
import { initFirebaseAdmin } from './firebaseAdmin';
import {
  deleteDoc,
  getAllDocs,
  getDataStoreIfReady,
  getDoc,
  getDocByColumn,
  getDocsByColumn,
  insertDocIfAbsent,
  setDoc,
} from './supabase';

export { getDataStoreIfReady } from './supabase';

export interface ArtworkRecord {
  id: string;
  userId: string;
  fileName: string;
  contentType: 'application/pdf' | 'image/png' | 'image/jpeg';
  sizeBytes: number;
  storagePath: string;
  status: 'uploaded' | 'approved' | 'revision_requested';
  reviewNote?: string;
  createdAt: string;
}

export interface PaymentEventRecord {
  id: string;
  eventType: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  processedAt: string;
}

interface LocalRuntimeState {
  categories: Category[];
  products: Product[];
  settings: StoreSettings;
  orders: Order[];
  quotes: QuoteRequest[];
  artworks: ArtworkRecord[];
  profiles: Record<string, UserProfile>;
  paymentEvents: PaymentEventRecord[];
  admins: string[];
}

export const isVercelRuntime = process.env.VERCEL === '1';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const DATA_FILE = path.join(DATA_DIR, 'runtime-store.json');
export const PRIVATE_ARTWORK_DIR = path.resolve(process.cwd(), 'uploads', 'private-artwork');

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(PRIVATE_ARTWORK_DIR)) {
    fs.mkdirSync(PRIVATE_ARTWORK_DIR, { recursive: true });
  }
}

function defaultState(): LocalRuntimeState {
  return {
    categories: SAMPLE_CATEGORIES,
    products: SAMPLE_PRODUCTS,
    settings: DEFAULT_STORE_SETTINGS,
    orders: [],
    quotes: [],
    artworks: [],
    profiles: {},
    paymentEvents: [],
    admins: [],
  };
}

function isLegacySingleSampleCatalog(products: Product[] | undefined): boolean {
  if (!Array.isArray(products) || products.length !== 1) return false;
  const only = products[0];
  return (
    only.id === 'prod-ecommerce-website-design' &&
    only.basePricePaise === 49900 &&
    Boolean(only.isSampleData)
  );
}

function readLocalState(): LocalRuntimeState {
  if (isVercelRuntime) return defaultState();
  ensureDirs();
  if (!fs.existsSync(DATA_FILE)) {
    const initial = defaultState();
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) as Partial<LocalRuntimeState>;
    const merged: LocalRuntimeState = {
      ...defaultState(),
      ...parsed,
    };
    if (isLegacySingleSampleCatalog(merged.products)) {
      merged.products = SAMPLE_PRODUCTS;
      fs.writeFileSync(DATA_FILE, JSON.stringify(merged, null, 2));
    }
    return merged;
  } catch {
    return defaultState();
  }
}

function writeLocalState(state: LocalRuntimeState) {
  if (isVercelRuntime) throw new Error('Persistent storage is unavailable.');
  ensureDirs();
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}

// Firestore rejected `undefined` as a document value (e.g. an order item's
// brandBrief when the customer left it blank); supabase-js serialization has
// the same problem. Strip undefined fields recursively before any data-store
// write so one empty optional field can never crash order creation again.
export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => stripUndefined(v)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

export async function getCatalogData(): Promise<{
  categories: Category[];
  products: Product[];
  settings: StoreSettings;
}> {
  const client = getDataStoreIfReady();
  if (client) {
    try {
      const [storedCategories, storedProducts, storedSettings] = await Promise.all([
        getAllDocs<Category>('categories', { orderBy: 'sort_order', ascending: true }),
        getAllDocs<Product>('products'),
        getDoc<StoreSettings>('settings', 'storefront'),
      ]);

      const categories = storedCategories.length === 0 ? SAMPLE_CATEGORIES : storedCategories;
      const rawProducts = storedProducts.length === 0 ? SAMPLE_PRODUCTS : storedProducts;
      const products = isLegacySingleSampleCatalog(rawProducts) ? SAMPLE_PRODUCTS : rawProducts;
      const settings = storedSettings ?? DEFAULT_STORE_SETTINGS;

      return { categories, products, settings };
    } catch (err) {
      if (isVercelRuntime) throw err;
      console.warn('Supabase catalog fallback:', err instanceof Error ? err.message : err);
    }
  }

  const state = readLocalState();
  return {
    categories: state.categories,
    products: state.products,
    settings: state.settings,
  };
}

export async function saveProduct(product: Product): Promise<Product> {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc('products', product.id, stripUndefined(product));
  }
  // Local mirror write. Guarded to non-Vercel: on Vercel writeLocalState()
  // throws by design, and previously that throw escaped AFTER a successful
  // database write and broke the request.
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

export async function deleteProduct(productId: string): Promise<void> {
  const client = getDataStoreIfReady();
  if (client) {
    await deleteDoc('products', productId);
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    state.products = state.products.filter((p) => p.id !== productId);
    writeLocalState(state);
  }
}

export async function saveCategory(category: Category): Promise<Category> {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc('categories', category.id, stripUndefined(category));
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

export async function deleteCategory(categoryId: string): Promise<void> {
  const client = getDataStoreIfReady();
  if (client) {
    await deleteDoc('categories', categoryId);
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    state.categories = state.categories.filter((c) => c.id !== categoryId);
    writeLocalState(state);
  }
}

export async function saveStoreSettings(settings: StoreSettings): Promise<StoreSettings> {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc('settings', 'storefront', stripUndefined(settings));
  }
  if (!isVercelRuntime) {
    const state = readLocalState();
    state.settings = settings;
    writeLocalState(state);
  }
  return settings;
}

export async function saveArtworkRecord(
  record: ArtworkRecord,
  buffer: Buffer
): Promise<ArtworkRecord> {
  ensureDirs();
  const userDir = path.join(PRIVATE_ARTWORK_DIR, record.userId);
  if (!fs.existsSync(userDir)) {
    fs.mkdirSync(userDir, { recursive: true });
  }
  const safeName = record.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const localPath = path.join(userDir, `${record.id}_${safeName}`);
  fs.writeFileSync(localPath, buffer);

  const client = getDataStoreIfReady();
  if (client) {
    try {
      // File binaries still go to Firebase Storage via the AUTH app —
      // storage is not part of the Supabase migration; only the artwork
      // record document moves to Supabase.
      const { app, config } = initFirebaseAdmin();
      if (app && config.storageBucket) {
        const bucket = getStorage(app).bucket(config.storageBucket);
        const file = bucket.file(record.storagePath);
        await file.save(buffer, { contentType: record.contentType, resumable: false });
      }
      await setDoc('artwork_uploads', record.id, stripUndefined(record));
    } catch (err) {
      console.warn('Firebase Storage/Supabase artwork notice:', err instanceof Error ? err.message : err);
    }
  }

  if (!isVercelRuntime) {
    const state = readLocalState();
    state.artworks.push(record);
    writeLocalState(state);
  }
  return record;
}

export async function getArtworkRecord(artworkId: string): Promise<ArtworkRecord | null> {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc<ArtworkRecord>('artwork_uploads', artworkId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.artworks.find((a) => a.id === artworkId) || null;
}

export async function updateArtworkStatus(
  artworkId: string,
  status: 'uploaded' | 'approved' | 'revision_requested',
  reviewNote?: string
): Promise<ArtworkRecord | null> {
  let updatedRecord: ArtworkRecord | null = null;
  const client = getDataStoreIfReady();
  if (client) {
    const existing = await getDoc<ArtworkRecord>('artwork_uploads', artworkId);
    if (existing) {
      updatedRecord = { ...existing, status, reviewNote: reviewNote || '' };
      await setDoc('artwork_uploads', artworkId, stripUndefined(updatedRecord));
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

export async function readArtworkBuffer(record: ArtworkRecord): Promise<Buffer | null> {
  const userDir = path.join(PRIVATE_ARTWORK_DIR, record.userId);
  const safeName = record.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const localPath = path.join(userDir, `${record.id}_${safeName}`);
  if (fs.existsSync(localPath)) {
    return fs.readFileSync(localPath);
  }
  const client = getDataStoreIfReady();
  if (client) {
    try {
      const { app, config } = initFirebaseAdmin();
      if (app && config.storageBucket) {
        const [buf] = await getStorage(app).bucket(config.storageBucket).file(record.storagePath).download();
        return buf;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function saveOrder(order: Order): Promise<Order> {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc('orders', order.id, stripUndefined(order));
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

export async function updateOrder<T extends { order: Order }>(
  orderId: string,
  update: (current: Order) => T
): Promise<T> {
  const client = getDataStoreIfReady();
  if (client) {
    // NOTE: this is a read-modify-write, NOT a transaction. Firestore used
    // runTransaction() here; the Supabase document tables have no equivalent
    // in this layer. At this store's order volume the race window (two
    // payment callbacks for the same order landing in the same instant) is
    // acceptable — payment events are deduplicated atomically in
    // recordPaymentEventIfNew before updateOrder is called.
    const current = await getDoc<Order>('orders', orderId);
    if (!current) throw new Error('Order not found.');
    const result = update(current);
    if (result.order !== current) {
      await setDoc('orders', orderId, stripUndefined(result.order));
    }
    return result;
  }
  if (isVercelRuntime) throw new Error('Order storage is unavailable.');

  const state = readLocalState();
  const index = state.orders.findIndex((order) => order.id === orderId);
  if (index === -1) throw new Error('Order not found.');
  const current = state.orders[index];
  const result = update(current);
  if (result.order !== current) {
    state.orders[index] = result.order;
    writeLocalState(state);
  }
  return result;
}

export async function getOrderById(orderId: string): Promise<Order | null> {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc<Order>('orders', orderId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.orders.find((o) => o.id === orderId) || null;
}

export async function getOrderByRazorpayOrderId(razorpayOrderId: string): Promise<Order | null> {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDocByColumn<Order>('orders', 'razorpay_order_id', razorpayOrderId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.orders.find((o) => o.razorpayOrderId === razorpayOrderId) || null;
}

export async function listOrdersForUser(userId: string): Promise<Order[]> {
  const client = getDataStoreIfReady();
  if (client) {
    return getDocsByColumn<Order>('orders', 'user_id', userId, {
      orderBy: 'created_at_text',
      ascending: false,
    });
  }
  const state = readLocalState();
  return state.orders
    .filter((o) => o.userId === userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listAllOrders(): Promise<Order[]> {
  const client = getDataStoreIfReady();
  if (client) {
    return getAllDocs<Order>('orders', { orderBy: 'created_at_text', ascending: false });
  }
  const state = readLocalState();
  return [...state.orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function recordPaymentEventIfNew(event: PaymentEventRecord): Promise<boolean> {
  const client = getDataStoreIfReady();
  if (client) {
    // Atomic insert-if-absent: the upsert with ignoreDuplicates inserts only
    // when the event id is new, and the returned row tells us which happened.
    return insertDocIfAbsent('payment_events', event.id, stripUndefined(event));
  }
  const state = readLocalState();
  if (state.paymentEvents.some((e) => e.id === event.id)) {
    return false;
  }
  state.paymentEvents.push(event);
  writeLocalState(state);
  return true;
}

export async function saveQuote(quote: QuoteRequest): Promise<QuoteRequest> {
  const client = getDataStoreIfReady();
  if (client) {
    await setDoc('quotes', quote.id, stripUndefined(quote));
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

export async function getQuoteById(quoteId: string): Promise<QuoteRequest | null> {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc<QuoteRequest>('quotes', quoteId);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  return state.quotes.find((q) => q.id === quoteId) || null;
}

export async function listQuotesForUser(userId: string): Promise<QuoteRequest[]> {
  const client = getDataStoreIfReady();
  if (client) {
    return getDocsByColumn<QuoteRequest>('quotes', 'user_id', userId, {
      orderBy: 'created_at_text',
      ascending: false,
    });
  }
  const state = readLocalState();
  return state.quotes
    .filter((q) => q.userId === userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listAllQuotes(): Promise<QuoteRequest[]> {
  const client = getDataStoreIfReady();
  if (client) {
    return getAllDocs<QuoteRequest>('quotes', { orderBy: 'created_at_text', ascending: false });
  }
  const state = readLocalState();
  return [...state.quotes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getUserProfile(uid: string, email: string): Promise<UserProfile> {
  const client = getDataStoreIfReady();
  if (client) {
    const stored = await getDoc<UserProfile>('users', uid);
    if (stored) {
      return stored;
    }
  }
  const state = readLocalState();
  if (state.profiles[uid]) {
    return state.profiles[uid];
  }
  const now = new Date().toISOString();
  const created: UserProfile = {
    uid,
    email,
    addresses: [],
    wishlistProductIds: [],
    createdAt: now,
    updatedAt: now,
  };
  if (isVercelRuntime) {
    if (!client) return created;
    // Insert-if-absent, then return whatever is stored (another request may
    // have created the profile first) — same contract as the old Firestore
    // transaction, without a transaction primitive.
    await insertDocIfAbsent('users', uid, stripUndefined(created));
    const stored = await getDoc<UserProfile>('users', uid);
    return stored ?? created;
  }
  state.profiles[uid] = created;
  writeLocalState(state);
  return created;
}

export async function saveUserProfile(profile: UserProfile): Promise<UserProfile> {
  const client = getDataStoreIfReady();
  if (client) {
    // Firestore { merge: true } equivalent: shallow-merge the stored
    // document with the incoming profile, then upsert the result.
    const stored = await getDoc<UserProfile>('users', profile.uid);
    const merged = stored ? { ...stored, ...profile } : profile;
    await setDoc('users', profile.uid, stripUndefined(merged));
    if (isVercelRuntime) return profile;
  }
  const state = readLocalState();
  state.profiles[profile.uid] = profile;
  writeLocalState(state);
  return profile;
}
