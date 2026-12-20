import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { Storage } from './storage.ts';
import { AuthStore, authPath, base32, matchingStep } from './auth.ts';
import { readConfig } from './config.ts';

const action = process.argv[2] ?? 'enroll';
const config = readConfig();
const key = process.env.POCKETPC_WORKSPACE_KEY ?? config?.workspaceKey;
if (!key || !/^[A-Za-z0-9_-]{24,128}$/.test(key)) throw new Error('Run PocketPC setup and save a workspace key first.');
if (!['enroll','rotate'].includes(action)) throw new Error('Use npm run auth -- enroll or rotate.');
const filename = authPath();
if (existsSync(filename) && action !== 'rotate') throw new Error('Authenticator already enrolled. Use rotate to replace it.');
if (!existsSync(filename) && action === 'rotate') throw new Error('There is no authenticator to rotate.');
const rl = createInterface({ input: stdin, output: stdout });
let storage: Storage | undefined;
try {
  // Exclusive lease: refuse enrollment or rotation while the normal server is running.
  storage = new Storage(process.env.POCKETPC_DB ?? fileURLToPath(new URL('./.pocketpc/state.sqlite', import.meta.url)), new Map());
  if (action === 'rotate' && (await rl.question('This revokes existing authenticator sessions and recovery codes. Type ROTATE to continue: ')).trim() !== 'ROTATE') {
    console.log('Cancelled.');
  } else {
    const secret = randomBytes(20);
    console.log('In your authenticator app, add a time-based account named PocketPC with this private setup key:');
    console.log(base32(secret));
    console.log('Six digits, 30 seconds, SHA-1. Keep the setup key private.');
    const code = (await rl.question('Enter the current six-digit code to confirm enrollment: ')).trim();
    const step = matchingStep(secret, code);
    if (step === null) throw new Error('Code did not match; no authenticator changes saved.');
    const recovery = AuthStore.provision(filename, secret, step);
    storage.db.exec("INSERT INTO sync_preferences VALUES ('auth-required', '1') ON CONFLICT(key) DO UPDATE SET value='1'");
    secret.fill(0);
    console.log('Authenticator enrolled. Store these one-time recovery codes privately, away from the PC and phone:');
    for (const value of recovery) console.log(value);
    console.log('Next sign-in requires the workspace key plus an authenticator or recovery code. Wait for a fresh code.');
    console.log('On a network, trusted HTTPS is required. For local-only testing use 127.0.0.1.');
  }
} finally { storage?.close(); rl.close(); }
