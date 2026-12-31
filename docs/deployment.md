# Dagobert deployment

Run from the target checkout (the script does not pull changes or switch branches).
Use Node.js 24+ and npm. Production also needs PM2 under the user that owns the existing app process.

- **Production:** Run ./run.sh --production. It reads .env by default. If your Lightsail checkout stores its app configuration only in .env.local, use ./run.sh --production --env-file .env.local.
- **Development:** Run ./run.sh --development. It reads .env.development.local by default and starts Next.js on port 3082 in the foreground. Use a separate development database; prefer a separate checkout if running beside production. The script rejects a matching database in the usual local production dotenv files, but cannot detect another hostname pointing to the same database.
- Add --check to validate configuration and tooling only. It does not install dependencies, connect to the database, run migrations, build or restart the app.

The selected file must define DATABASE_URL (PostgreSQL) and SECRET_KEY (the existing signing key in production). Use literal dotenv values, not shell commands or variable expansions. For authenticated Binance features, set both BAPI_KEY and BAPI_SEC; Paper Test does not require either. Keep environment files out of Git. The script passes those values to its child processes. If using PM2 persistence, protect its files as they can contain process environment variables.

Before a production deployment, take a database backup and verify that the selected file targets the intended database. Both modes install locked dependencies, check database connectivity with a read-only query and apply checked-in Prisma migrations using migrate deploy. Production builds before migration, then starts or restarts PM2 app and restarts dagobert-paper if it is already registered for this checkout. The script does not run test suites, modify systemd services or save PM2 state. It refuses to restart same-named PM2 processes belonging to another checkout.

Production also starts or restarts the `dagobert-backtest-candles` worker in PM2.
For development, run `npm run backtest-candles:worker` with the same database
configuration as the web app. Use `-- --once` to process at most one queued update.
The first update downloads Binance Spot 1-minute history into the separate
`backtest_minute_candles` table. It discards minute candles older than the requested
rolling two-year window for that pair. Backtest and Paper Test execute new positions on closed minute prices. Strategy
indicators still use the configured strategy timeframe. The paper worker fetches and
stores missing runtime minutes once per pair and removes minute rows older than
the rolling window. It polls once a minute and reads bid/ask only while
pre-upgrade positions remain open, preserving their exit price rules. Restart a
separately managed Paper Test worker when deploying this change.

The production deploy also starts a `dagobert-strategy-training` worker. It
runs one training job at a time and checkpoints each candidate in PostgreSQL.
For development, run `npm run strategy-training:worker` against the same
database as the app. A run uses the saved strategy version and fixed backtest
settings selected at launch. Round winners are ranked by net profit, with
closed trade count breaking ties. The best candidate seen so far is the parent
for the next round.
