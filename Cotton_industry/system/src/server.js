import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const app = createApp(config);

const userCount = app.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
const loopback = ['127.0.0.1', '::1', 'localhost'].includes(config.host);

app.server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use. Set another with PORT=3001 (or stop the other program).`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

app.server.listen(config.port, config.host, () => {
  const where = config.host === '0.0.0.0' || config.host === '::' ? 'localhost' : config.host;
  console.log('Whitefield Cotton system is running');
  console.log(`  Public website : http://${where}:${config.port}/`);
  console.log(`  Staff system   : http://${where}:${config.port}/app/`);
  console.log(`  Database       : ${config.dbPath}`);
  if (userCount === 0) {
    console.log('\nNo user accounts yet. Stop the server and run:  npm run create-admin');
  }
  if (!loopback && !config.secureCookies) {
    console.log('\nWARNING: listening on the network without Secure cookies. Serve it over HTTPS and set NODE_ENV=production.');
  }
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await app.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
