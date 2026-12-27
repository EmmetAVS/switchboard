#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extractCandidates, FORMATS, MAX_BYTES } from "./ideas-candidates.mjs";

const PAGE_SIZE = 1000;
const HELP = `Usage: node scripts/ideas-import.mjs --format FORMAT --account ALIAS [--page N] FILE

Formats: ${FORMATS.join(", ")}
Use "-" to read from standard input. Use the same private alias for future exports
from the same account. Choose a different alias for each account.
Use --page N (starting at 1) to emit up to ${PAGE_SIZE} candidates per dashboard file.
The JSON array goes to standard output for local review.`;

function argumentsFor(args) {
  const options = {};
  const fields = new Map([["--format", "format"], ["--account", "account"], ["--page", "page"]]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (fields.has(arg)) {
      const field = fields.get(arg);
      if (options[field] !== undefined || args[i + 1] === undefined || args[i + 1].startsWith("-")) throw new Error("Invalid options");
      options[field] = args[++i];
    } else if ((arg === "-" || !arg.startsWith("-")) && options.file === undefined) {
      options.file = arg;
    } else {
      throw new Error("Invalid options");
    }
  }
  if (!options.file || !FORMATS.includes(options.format) || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(options.account ?? "")) {
    throw new Error("Choose a format, an account alias and one local input");
  }
  if (options.page !== undefined) {
    if (!/^[1-9][0-9]{0,6}$/.test(options.page)) throw new Error("Invalid page number");
    options.page = Number(options.page);
  }
  return options;
}

async function readText(stream) {
  const chunks = [];
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new Error("Input byte limit exceeded");
      chunks.push(chunk);
    }
  } catch (error) {
    if (error.code) throw new Error("Unable to read input");
    throw error;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Error("Input must be valid UTF-8");
  }
}

async function readInput(file) {
  if (file === "-") return readText(process.stdin);
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Input path must be a regular file");
    if (stat.size > MAX_BYTES) throw new Error("Input byte limit exceeded");
    return await readText(handle.createReadStream({ autoClose: false }));
  } catch (error) {
    if (error.code) throw new Error("Unable to open or read the specified local file");
    throw error;
  } finally {
    await handle?.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(HELP + "\n");
    return;
  }
  const { file, page, ...options } = argumentsFor(args);
  const { candidates, omissions } = extractCandidates(await readInput(file), options);
  const pages = Math.max(1, Math.ceil(candidates.length / PAGE_SIZE));
  if (page > pages) throw new Error("Requested page exceeds candidate count");
  const selected = page === undefined ? candidates : candidates.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  process.stderr.write(
    `${candidates.length} candidates, ${omissions.no_candidate} user messages without a candidate, ` +
    `${omissions.other} non-user or hidden entries, ${omissions.invalid} invalid entries or branches, ` +
    `${omissions.duplicate} duplicate candidates.\n`,
  );
  if (page !== undefined) process.stderr.write(`Output page ${page} of ${pages}.\n`);
  else if (pages > 1) process.stderr.write(`Use --page 1 through --page ${pages} for separate dashboard files.\n`);
  process.stdout.write(JSON.stringify(selected, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`Ideas import: ${error.message}\n`);
  process.exitCode = 1;
});
