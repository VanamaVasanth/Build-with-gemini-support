import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { hashPassword, passwordProblem } from './auth.js';
import { loadConfig } from './config.js';
import { ROLES, audit, openDb } from './db.js';
import { seedDemo } from './seed.js';

const config = loadConfig();
const [command, ...rest] = process.argv.slice(2);

function parseArgs(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith('--')) {
      flags[args[i].slice(2)] = args[i + 1];
      i += 1;
    } else {
      positional.push(args[i]);
    }
  }
  return { flags, positional };
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Read a password without echoing it. The COTTON_PASSWORD environment variable, if set, is used instead (for scripts). */
function askPassword(label) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('No terminal available. Set the COTTON_PASSWORD environment variable to run this non-interactively.'));
      return;
    }
    const stdin = process.stdin;
    process.stdout.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buffer = '';
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stdin.off('end', onEnd);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('Input was closed before a password was entered.'));
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup();
          process.stdout.write('\n');
          resolve(buffer);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') buffer = buffer.slice(0, -1);
        else buffer += ch;
      }
    };
    stdin.on('data', onData);
    stdin.on('end', onEnd);
  });
}

async function newPassword() {
  const fromEnv = process.env.COTTON_PASSWORD;
  const first = fromEnv || (await askPassword('Password (at least 10 characters): '));
  const problem = passwordProblem(first);
  if (problem) throw new Error(problem);
  if (!fromEnv) {
    const again = await askPassword('Repeat password: ');
    if (again !== first) throw new Error('The passwords did not match.');
  }
  return first;
}

async function main() {
  const { flags, positional } = parseArgs(rest);

  switch (command) {
    case 'create-user': {
      const username = (positional[0] || (await ask('Username: '))).toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
        throw new Error('Username must be 3 to 32 letters, numbers, dot, dash or underscore.');
      }
      const role = flags.role || (await ask(`Role (${ROLES.join('/')}): `));
      if (!ROLES.includes(role)) throw new Error(`Role must be one of: ${ROLES.join(', ')}.`);
      const displayName = flags.name || (await ask('Full name: ')) || username;
      const db = openDb(config.dbPath);
      if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
        throw new Error(`The username "${username}" already exists.`);
      }
      const hash = await hashPassword(await newPassword());
      db.prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)').run(
        username,
        displayName.slice(0, 80),
        hash,
        role,
      );
      audit(db, null, 'user.create.cli', `${username} (${role})`);
      console.log(`Created ${role} account "${username}".`);
      break;
    }

    case 'reset-password': {
      const username = (positional[0] || (await ask('Username: '))).toLowerCase();
      const db = openDb(config.dbPath);
      const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
      if (!user) throw new Error(`No user named "${username}".`);
      const hash = await hashPassword(await newPassword());
      db.prepare('UPDATE users SET password_hash = ?, active = 1 WHERE id = ?').run(hash, user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      audit(db, null, 'password.reset.cli', username);
      console.log(`Password updated for "${username}". Existing sessions were signed out.`);
      break;
    }

    case 'list-users': {
      const db = openDb(config.dbPath);
      const rows = db.prepare('SELECT username, display_name, role, active FROM users ORDER BY username').all();
      if (!rows.length) console.log('No users yet. Run: npm run create-admin');
      for (const r of rows) console.log(`${r.username.padEnd(20)} ${r.role.padEnd(7)} ${r.active ? 'active' : 'disabled'}  ${r.display_name}`);
      break;
    }

    case 'seed-demo': {
      const db = openDb(config.dbPath);
      const result = seedDemo(db);
      if (!result) throw new Error('The database already has inventory or cookbook data, so nothing was added.');
      console.log(`Added ${result.items} sample items and ${result.cookbook} sample cookbook entries.`);
      break;
    }

    case 'backup': {
      const db = openDb(config.dbPath);
      const dir = path.join(path.dirname(config.dbPath), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const file = path.join(dir, `cotton-${stamp}.db`);
      db.prepare('VACUUM INTO ?').run(file);
      console.log(`Backup written to ${file}`);
      break;
    }

    default:
      console.log(`Usage:
  npm run create-admin            Create an admin account (asks for username and password)
  npm run create-user -- <name> --role staff|viewer|admin
  npm run reset-password -- <name>
  npm run list-users
  npm run seed-demo               Load sample inventory and cookbook entries into an empty database
  npm run backup                  Copy the database to data/backups/`);
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
