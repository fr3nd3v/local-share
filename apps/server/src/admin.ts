import { loadConfig, loadEnv } from './config.js';
import { Store, now } from './db.js';
import { hashPin, parse } from './security.js';
import { pinSchema } from '../../../packages/shared/src/contracts.js';

loadEnv();
const store = new Store(loadConfig().root);
try {
  if (process.argv[2] === 'migrate') process.stdout.write('SQLite migrations applied.\n');
  else if (process.argv[2] === 'recovery') {
    if (process.stdin.isTTY)
      throw new Error(
        'Provide the new PIN through standard input from a private file or secret prompt.',
      );
    let value = '';
    for await (const chunk of process.stdin) {
      value += chunk;
      if (value.length > 32) throw new Error('Invalid PIN length');
    }
    const pin = parse(pinSchema, value.trim());
    const digest = await hashPin(pin);
    store.transaction(() => {
      if (!store.run('UPDATE credentials SET pin_hash=?,updated_at=? WHERE id=1', digest, now()).changes)
        throw new Error('Finish initial setup before recovering the PIN');
      store.run('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL', now());
    });
    process.stdout.write('PIN changed and existing sessions revoked.\n');
  } else throw new Error('Expected migrate or recovery');
} finally {
  store.db.close();
}
