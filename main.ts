// Second Tide entrypoint: hello -> batches of slot events -> orders.
// The shim in vendor/ owns the wire; strategy.ts decides each batch.
// One fresh strategy instance per run, so state never leaks between runs.
import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy } from './strategy.ts';

await runBot(makeStrategy());
