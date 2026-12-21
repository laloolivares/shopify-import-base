// Login against Supabase Auth (email + password). Accounts are created with dashboard/users.js; sign-up is off.
// Only the user's id and email go into the cookie session, never Supabase tokens.
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

/** A fresh client per call: supabase-js remembers the signed-in session, which must not be shared between requests. */
function supabase(key) {
  return createClient(process.env.SUPABASE_URL, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

/** @returns {{user: {id, email}} | {rejected: true}}  throws when the auth service cannot be asked. */
async function signIn(email, password) {
  const { data, error } = await supabase(process.env.SUPABASE_PUBLISHABLE_KEY).auth.signInWithPassword({ email, password });
  if (!error) return { user: { id: data.user.id, email: data.user.email } };
  if (error.status === 400) return { rejected: true }; // wrong email or password, banned or unconfirmed user
  throw new Error(`auth service: ${error.status || ''} ${error.message}`);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Naive in-memory limiter: max 5 failed attempts per IP per 15 minutes.
const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 5;

function isLimited(ip) {
  const rec = attempts.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > WINDOW_MS) { attempts.delete(ip); return false; }
  return rec.count >= MAX_FAILS;
}
function recordFail(ip) {
  const rec = attempts.get(ip);
  if (!rec || Date.now() - rec.first > WINDOW_MS) attempts.set(ip, { first: Date.now(), count: 1 });
  else rec.count += 1;
}
function clearFails(ip) { attempts.delete(ip); }

function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  return res.redirect('/login');
}

module.exports = { supabase, signIn, safeEqual, isLimited, recordFail, clearFails, requireAuth };
