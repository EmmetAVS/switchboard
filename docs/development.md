# Development and review

Use Node.js 26 and the package lockfile. Run the same local checks as CI.

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm test
npm run build
```

The build bundles the Worker with Wrangler in dry-run mode. Tests use SQLite and virtual passkeys. Use `npm test -- threads` to run the tests matching a filename segment. To preview the dashboard after a test build, run `node test/devserver.mjs` and open http://localhost:8787.

The CI workflow uses a read-only repository token and needs no deployment credentials. Keep examples synthetic, exclude secrets and installation data from commits and logs, and record any hosted or provider checks separately. Changes to authorization, data storage, and delivery need independent review.
