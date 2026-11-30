import 'dotenv/config';
import { getAuth } from 'firebase-admin/auth';
import { initFirebaseAdmin } from '../server/firebaseAdmin';
import { getSupabase, setDoc } from '../server/supabase';

async function main() {
  const uid = process.argv[2]?.trim();
  if (!uid) {
    console.error('Usage: npm run set-admin -- <FIREBASE_UID>');
    process.exit(1);
  }

  const supabase = getSupabase();
  if (!supabase) {
    console.error(
      'ERROR: Supabase credentials are required to record an admin.\n' +
        'Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env and try again.\n' +
        '(Run supabase/schema.sql in the Supabase SQL Editor first if the tables do not exist yet.)'
    );
    process.exit(1);
  }

  // Best-effort: fetch the user's email and set the `admin` custom claim via
  // the Firebase Auth app. The auth app carries no service-account credential
  // since the data-layer migration, so this can fail — the Supabase `admins`
  // record below is what verifyBearerToken checks, so a claim failure is
  // only a warning.
  let email = '';
  const { app } = initFirebaseAdmin();
  if (app) {
    try {
      const authClient = getAuth(app);
      const user = await authClient.getUser(uid);
      email = user.email || '';
      const existingClaims = user.customClaims || {};
      await authClient.setCustomUserClaims(uid, { ...existingClaims, admin: true });
      console.log('Firebase custom claim { admin: true } set for this user.');
    } catch (err) {
      console.warn(
        'Could not set the Firebase custom claim (continuing with the Supabase admins record only):',
        err instanceof Error ? err.message : err
      );
    }
  }

  await setDoc('admins', uid, {
    uid,
    email,
    grantedAt: new Date().toISOString(),
  });

  console.log(`Admin privileges granted to UID ${uid} (${email || 'no-email'}).`);
  console.log(
    'Note: The user must sign out and sign back in (or refresh their ID token) to receive the new claim.'
  );
  process.exit(0);
}

main().catch((err) => {
  console.error('Failed to assign admin:', err);
  process.exit(1);
});
