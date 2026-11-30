import fs from 'node:fs';
import path from 'node:path';
import { getApp, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getSupabase } from './supabase';

interface AppletFirebaseConfig {
  projectId: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
}

const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
const appletConfig: AppletFirebaseConfig = fs.existsSync(configPath)
  ? (JSON.parse(fs.readFileSync(configPath, 'utf8')) as AppletFirebaseConfig)
  : { projectId: process.env.FIREBASE_PROJECT_ID || 'famous-campaign-mcbh2' };

let adminApp: App | null = null;

function getNamedApp(name: string): App | null {
  try {
    return getApp(name);
  } catch {
    return null;
  }
}

export function initFirebaseAdmin() {
  if (!adminApp) {
    try {
      // Auth app: verifies logins against the ORIGINAL project
      // (famous-campaign-mcbh2, from firebase-applet-config.json) and serves
      // Firebase Storage for artwork binaries. It needs no service account —
      // verifyIdToken uses Google's public keys.
      //
      // There is deliberately NO Firestore data app anymore: the data
      // project's Firestore database is permanently unavailable, and all
      // server data now lives in Supabase (see server/supabase.ts).
      adminApp =
        getNamedApp('auth') ??
        initializeApp(
          {
            projectId: appletConfig.projectId,
            storageBucket: process.env.FIREBASE_STORAGE_BUCKET || appletConfig.storageBucket,
          },
          'auth'
        );
    } catch (err) {
      console.warn('Firebase Admin initialization notice:', err instanceof Error ? err.message : err);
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
    dataProjectId: null as string | null,
  };
}

export interface VerifiedRequestUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  isAdmin: boolean;
}

export async function verifyBearerToken(authHeader?: string): Promise<VerifiedRequestUser | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) {
    return null;
  }

  const { app } = initFirebaseAdmin();
  if (!app) {
    return null;
  }

  const decoded = await getAuth(app).verifyIdToken(idToken);
  const bootstrapAdminEmail = (
    process.env.ADMIN_BOOTSTRAP_EMAIL || 'tarunpediredla9966@gmail.com'
  ).toLowerCase();

  let isAdmin = decoded.admin === true;
  if (
    !isAdmin &&
    decoded.email &&
    decoded.email_verified &&
    decoded.email.toLowerCase() === bootstrapAdminEmail
  ) {
    isAdmin = true;
  }
  if (!isAdmin) {
    // Admins-collection lookup, now in Supabase (table `admins`, id = uid).
    const supabase = getSupabase();
    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('admins')
          .select('id')
          .eq('id', decoded.uid)
          .maybeSingle();
        if (!error && data) {
          isAdmin = true;
        }
      } catch {
        // Ignore lookup error and rely on custom claim
      }
    }
  }

  return {
    uid: decoded.uid,
    email: decoded.email || '',
    emailVerified: Boolean(decoded.email_verified),
    isAdmin,
  };
}
