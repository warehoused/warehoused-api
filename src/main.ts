import { createApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const { app, close } = await createApp(config);
await app.listen(config.port, config.host);
console.log(`Warehoused API on http://localhost:${config.port} (docs at /docs)`);

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    void close().finally(() => process.exit(0));
  });
}
