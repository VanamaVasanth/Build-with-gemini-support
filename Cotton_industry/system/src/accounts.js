import {
  MAX_PASSWORD,
  burnPasswordCheck,
  createSession,
  destroySession,
  destroyUserSessions,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from './auth.js';
import { COOKBOOK_CATEGORIES, ITEM_CATEGORIES, ROLES, audit, transaction } from './db.js';
import { HttpError, idParam } from './http.js';
import { Check } from './validate.js';

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,31}$/i;

export function sessionCookie(token, config, maxAgeSeconds) {
  return [`sid=${token}`, 'HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${maxAgeSeconds}`, config.secureCookies ? 'Secure' : '']
    .filter(Boolean)
    .join('; ');
}

const publicUser = (u) => ({ id: u.id, username: u.username, display_name: u.display_name, role: u.role });

function activeAdminCount(db) {
  return db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1`).get().n;
}

export function registerAccountRoutes(router, { db, config, limiter }) {
  router.add('POST', '/api/login', { public: true }, async (ctx) => {
    const username = typeof ctx.body?.username === 'string' ? ctx.body.username.trim().toLowerCase().slice(0, 64) : '';
    const password = typeof ctx.body?.password === 'string' ? ctx.body.password : '';
    if (!username || !password || password.length > MAX_PASSWORD) {
      throw new HttpError(422, 'Enter your username and password.');
    }

    const ipKey = `ip:${ctx.ip}`;
    const pairKey = `pair:${ctx.ip}|${username}`;
    const wait = Math.max(limiter.retryAfter(ipKey, 30), limiter.retryAfter(pairKey, 5));
    if (wait > 0) {
      ctx.res.setHeader('Retry-After', String(wait));
      throw new HttpError(429, `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} minute(s).`);
    }

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    let ok = false;
    if (user) ok = await verifyPassword(password, user.password_hash);
    else await burnPasswordCheck(password);

    if (!ok || !user.active) {
      limiter.fail(ipKey);
      limiter.fail(pairKey);
      audit(db, null, 'login.failed', username.slice(0, 64));
      throw new HttpError(401, 'Incorrect username or password.');
    }

    limiter.clear(pairKey);
    destroySession(db, ctx.token); // never reuse a pre-login session
    const token = createSession(db, user.id, config.sessionHours);
    ctx.res.setHeader('Set-Cookie', sessionCookie(token, config, config.sessionHours * 3600));
    audit(db, user, 'login');
    ctx.json({ user: publicUser(user) });
  });

  router.add('POST', '/api/logout', { min: 'viewer' }, (ctx) => {
    destroySession(db, ctx.token);
    ctx.res.setHeader('Set-Cookie', sessionCookie('', config, 0));
    audit(db, ctx.user, 'logout');
    ctx.json({ ok: true });
  });

  router.add('GET', '/api/me', { min: 'viewer' }, (ctx) => ctx.json({ user: publicUser(ctx.user) }));

  router.add('GET', '/api/meta', { min: 'viewer' }, (ctx) =>
    ctx.json({ item_categories: ITEM_CATEGORIES, cookbook_categories: COOKBOOK_CATEGORIES, roles: ROLES }),
  );

  router.add('POST', '/api/me/password', { min: 'viewer' }, async (ctx) => {
    const current = typeof ctx.body?.current === 'string' ? ctx.body.current : '';
    const next = ctx.body?.next;
    const problem = passwordProblem(next);
    if (problem) throw new HttpError(422, problem, { next: problem });
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(ctx.user.id);
    if (!(await verifyPassword(current, row.password_hash))) {
      throw new HttpError(422, 'Your current password is not correct.', { current: 'That is not your current password.' });
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(next), ctx.user.id);
    destroyUserSessions(db, ctx.user.id, ctx.token);
    audit(db, ctx.user, 'password.change');
    ctx.json({ ok: true });
  });

  // ---------- Admin: users ----------
  router.add('GET', '/api/users', { min: 'admin' }, (ctx) => {
    const rows = db
      .prepare('SELECT id, username, display_name, role, active, created_at FROM users ORDER BY username COLLATE NOCASE')
      .all();
    ctx.json({ users: rows.map((r) => ({ ...r, active: r.active === 1 })) });
  });

  router.add('POST', '/api/users', { min: 'admin' }, async (ctx) => {
    const c = new Check(ctx.body)
      .text('username', 'Username', { required: true, max: 32 })
      .text('display_name', 'Name', { required: true, max: 80 })
      .oneOf('role', 'Role', ROLES);
    if (c.out.username && !USERNAME_PATTERN.test(c.out.username)) {
      c.fail('username', 'Use 3 to 32 letters, numbers, dot, dash or underscore, starting with a letter or number.');
    }
    const problem = passwordProblem(ctx.body?.password);
    if (problem) c.fail('password', problem);
    const v = c.done();
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(v.username)) {
      throw new HttpError(409, 'That username is taken.', { username: 'That username is taken.' });
    }
    const hash = await hashPassword(ctx.body.password);
    const info = db
      .prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(v.username.toLowerCase(), v.display_name, hash, v.role);
    audit(db, ctx.user, 'user.create', `${v.username} (${v.role})`);
    ctx.json({ id: Number(info.lastInsertRowid) }, 201);
  });

  router.add('PUT', '/api/users/:id', { min: 'admin' }, async (ctx) => {
    const id = idParam(ctx.params.id);
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!target) throw new HttpError(404, 'User not found.');
    const c = new Check(ctx.body).text('display_name', 'Name', { required: true, max: 80 }).oneOf('role', 'Role', ROLES);
    if (typeof ctx.body?.active !== 'boolean') c.fail('active', 'Say whether the account is active.');
    const newPassword = ctx.body?.password;
    const wantsPassword = newPassword !== undefined && newPassword !== '';
    if (wantsPassword) {
      const problem = passwordProblem(newPassword);
      if (problem) c.fail('password', problem);
    }
    const v = c.done();
    const active = ctx.body.active;
    const hash = wantsPassword ? await hashPassword(newPassword) : null;

    transaction(db, () => {
      const losesAdmin = target.role === 'admin' && target.active === 1 && (v.role !== 'admin' || !active);
      if (losesAdmin && activeAdminCount(db) <= 1) {
        throw new HttpError(409, 'There must be at least one active admin.');
      }
      db.prepare('UPDATE users SET display_name = ?, role = ?, active = ?, password_hash = COALESCE(?, password_hash) WHERE id = ?').run(
        v.display_name,
        v.role,
        active ? 1 : 0,
        hash,
        id,
      );
    });
    if (hash || v.role !== target.role || !active) {
      destroyUserSessions(db, id, id === ctx.user.id ? ctx.token : null);
    }
    audit(
      db,
      ctx.user,
      'user.update',
      `${target.username}: role ${target.role}->${v.role}, active ${target.active === 1}->${active}${hash ? ', password reset' : ''}`,
    );
    ctx.json({ ok: true });
  });

  router.add('GET', '/api/audit', { min: 'admin' }, (ctx) => {
    const rows = db.prepare('SELECT id, username, action, detail, created_at FROM audit_log ORDER BY id DESC LIMIT 200').all();
    ctx.json({ entries: rows.map((r) => ({ ...r })) });
  });
}
