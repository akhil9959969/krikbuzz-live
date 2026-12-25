'use strict';

// Sign up, log in, and prove who is calling on every request.
//
// Passwords are hashed with scrypt (built into Node, no dependency).
// Tokens are a small JSON payload plus an HMAC-SHA256 signature, so the server
// can trust the payload without storing sessions anywhere.

const crypto = require('crypto');
const config = require('./config');
const db = require('./db');

const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hash] = parts;
  const expected = Buffer.from(hash, 'hex');
  const actual = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  if (expected.length !== actual.length) return false;
  // timingSafeEqual avoids leaking how much of the hash matched
  return crypto.timingSafeEqual(expected, actual);
}

function signToken(user, ttlSeconds = config.tokenTtlSeconds) {
  const payload = {
    sub: user.id,
    role: user.role,
    name: user.name,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', config.authSecret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function verifyToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;

  const expected = crypto.createHmac('sha256', config.authSecret).update(body).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return payload;
}

function publicUser(row) {
  if (!row) return null;
  return { id: row.id, email: row.email, name: row.name, role: row.role };
}

function bearerToken(req) {
  const header = req.get('authorization') || '';
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return null;
}

// Attaches req.user when a valid token is present. Never rejects on its own.
async function attachUser(req, res, next) {
  try {
    const token = bearerToken(req) || (typeof req.query.token === 'string' ? req.query.token : null);
    const payload = token ? verifyToken(token) : null;
    if (payload) {
      // Read the role from the database, not from the token, so a role change
      // takes effect immediately and cannot be forged by editing a token.
      const row = await db.one('SELECT id, email, name, role FROM users WHERE id = $1', [payload.sub]);
      if (row) req.user = publicUser(row);
    }
    next();
  } catch (err) {
    next(err);
  }
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Login required' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Login required' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

// Creates the admin account from environment variables if it is missing.
// If the account exists but is a fan, it is promoted.
async function seedAdmin() {
  if (!config.adminPassword) {
    console.warn('[auth] ADMIN_PASSWORD is not set, so no admin account was created');
    return;
  }
  const existing = await db.one('SELECT id, role FROM users WHERE email = $1', [config.adminEmail]);
  if (!existing) {
    await db.query(
      'INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, $4)',
      [config.adminEmail, hashPassword(config.adminPassword), config.adminName, 'admin']
    );
    console.log('[auth] admin account created:', config.adminEmail);
  } else if (existing.role !== 'admin') {
    await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [existing.id]);
    console.log('[auth] existing account promoted to admin:', config.adminEmail);
  }
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  publicUser,
  attachUser,
  requireAuth,
  requireAdmin,
  isValidEmail,
  seedAdmin
};
