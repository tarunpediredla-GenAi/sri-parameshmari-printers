import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// Server-side data store: Supabase (PostgreSQL) accessed with the service-role
// key. This replaces the old Cloud Firestore data app — that database is
// permanently unavailable, so all server data (catalog, orders, quotes,
// profiles, payment events, artwork records, admins) now lives in Supabase.
//
// Each old Firestore collection maps to one table shaped:
//   id text primary key, data jsonb not null, updated_at timestamptz not null
// The full document is stored in `data`, exactly as it was stored in
// Firestore, so document shapes did not change. See supabase/schema.sql.
//
// The service-role key bypasses Row Level Security and must NEVER be exposed
// to the frontend — it is read only from server environment variables.

export type DataTable =
  | 'categories'
  | 'products'
  | 'settings'
  | 'artwork_uploads'
  | 'orders'
  | 'payment_events'
  | 'quotes'
  | 'users'
  | 'admins';

let cachedClient: SupabaseClient | null = null;
let clientResolved = false;

export function getSupabase(): SupabaseClient | null {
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
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedClient;
}

// Readiness signal for the data store — replaces the old
// getFirestoreIfReady(). Non-null means server data reads/writes go to
// Supabase; null means "not configured" and callers fall back to the local
// JSON runtime store (local dev) or fail (Vercel), exactly as before.
export function getDataStoreIfReady(): SupabaseClient | null {
  return getSupabase();
}

function requireClient(): SupabaseClient {
  const client = getSupabase();
  if (!client) {
    throw new Error('Supabase data store is not configured.');
  }
  return client;
}

export async function getDoc<T>(table: DataTable, id: string): Promise<T | null> {
  const client = getSupabase();
  if (!client) return null;
  const { data, error } = await client
    .from(table)
    .select('data')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return (data?.data as T) ?? null;
}

export async function getAllDocs<T>(
  table: DataTable,
  options?: { orderBy?: string; ascending?: boolean }
): Promise<T[]> {
  const client = getSupabase();
  if (!client) return [];
  let query = client.from(table).select('data');
  if (options?.orderBy) {
    query = query.order(options.orderBy, { ascending: options.ascending ?? true });
  }
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((row) => row.data as T);
}

export async function setDoc<T>(table: DataTable, id: string, doc: T): Promise<void> {
  const client = requireClient();
  const { error } = await client
    .from(table)
    .upsert(
      { id, data: doc, updated_at: new Date().toISOString() },
      { onConflict: 'id' }
    );
  if (error) throw error;
}

export async function deleteDoc(table: DataTable, id: string): Promise<void> {
  const client = requireClient();
  const { error } = await client.from(table).delete().eq('id', id);
  if (error) throw error;
}

// Atomic insert-if-absent: returns true only when a new row was inserted.
// Used for payment-event deduplication and first-time profile creation,
// where Firestore transactions/creates were used before.
export async function insertDocIfAbsent<T>(table: DataTable, id: string, doc: T): Promise<boolean> {
  const client = requireClient();
  const { data, error } = await client
    .from(table)
    .upsert(
      { id, data: doc, updated_at: new Date().toISOString() },
      { onConflict: 'id', ignoreDuplicates: true }
    )
    .select('id');
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

export async function getDocByColumn<T>(
  table: DataTable,
  column: string,
  value: string
): Promise<T | null> {
  const client = getSupabase();
  if (!client) return null;
  const { data, error } = await client
    .from(table)
    .select('data')
    .eq(column, value)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return (data?.data as T) ?? null;
}

export async function getDocsByColumn<T>(
  table: DataTable,
  column: string,
  value: string,
  options?: { orderBy?: string; ascending?: boolean }
): Promise<T[]> {
  const client = getSupabase();
  if (!client) return [];
  let query = client.from(table).select('data').eq(column, value);
  if (options?.orderBy) {
    query = query.order(options.orderBy, { ascending: options.ascending ?? true });
  }
  const { data, error } = await query;
  if (error) throw error;
  return (data ?? []).map((row) => row.data as T);
}
