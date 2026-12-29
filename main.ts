// Steady Crypto Compass sandbox entrypoint.
//
// The grading sandbox has no network and no secrets, so this file does the
// one job it is allowed to do: hand the signed bind receipt to the grader.
// It validates that PREDICTED.json parses and carries a handle, an order and
// a receipt before copying it to the output directory, so a malformed bind
// fails loudly here instead of silently at scoring time. The live strategy
// itself runs outside the sandbox from node/bot.mjs.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const bindPath = join(sourceDir, 'PREDICTED.json');

let bind: { handle?: unknown; order?: unknown; receipt?: unknown };
try {
  bind = JSON.parse(readFileSync(bindPath, 'utf8'));
} catch (error) {
  console.error(`PREDICTED.json unreadable at ${bindPath}: ${(error as Error).message}`);
  process.exit(1);
}
if (typeof bind.handle !== 'string' || !bind.order || !bind.receipt) {
  console.error('PREDICTED.json must carry handle, order and receipt');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(bindPath, join(outputDir, 'PREDICTED.json'));
console.log(`bind receipt for @${bind.handle} copied to ${join(outputDir, 'PREDICTED.json')}`);
