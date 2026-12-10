import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseEnv } from '../config/env.js';
import { createPool } from '../database/pool.js';
import { TEAMS, parseTeam } from './authorization.js';
import { issueApiKey, revokeApiKey } from './key-store.js';

const USAGE = `Usage:
  npm run keys:create -- --team <${TEAMS.join('|')}> --name "<label>"
  npm run keys:revoke -- --key-id <uuid>

"create" prints the raw API key to stdout ONCE (ids go to stderr). It cannot be shown again.`;

/** Operator tool for provisioning keys. The only place a raw key is ever printed. */
async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      team: { type: 'string' },
      name: { type: 'string' },
      'key-id': { type: 'string' },
    },
  });
  const command = positionals[0];
  const pool = createPool(parseEnv().DATABASE_URL);
  try {
    if (command === 'create') {
      const team = parseTeam(values.team);
      const name = values.name?.trim();
      if (!team || !name) throw new Error(USAGE);
      const issued = await issueApiKey(pool, { name, team });
      process.stderr.write(`client_id=${issued.clientId}\nkey_id=${issued.keyId}\n`);
      process.stdout.write(`${issued.apiKey}\n`);
    } else if (command === 'revoke') {
      const keyId = values['key-id'];
      if (!keyId) throw new Error(USAGE);
      const revoked = await revokeApiKey(pool, keyId);
      process.stderr.write(revoked ? 'revoked\n' : 'no active key with that id\n');
      if (!revoked) process.exitCode = 1;
    } else {
      throw new Error(USAGE);
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'key command failed'}\n`);
    process.exit(1);
  });
}
