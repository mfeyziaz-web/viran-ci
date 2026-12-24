// Production deployment is intentionally blocked until the owner approves
// a dedicated Cloudflare resource plan and an isolated production configuration.
console.error(
  "VIRAN deployment is blocked. No Cloudflare resources may be created or changed until explicit owner approval."
);
console.error(
  "Use 'npm run deploy:dry-run' for a local build-only preview; do not run Wrangler deploy directly."
);
process.exitCode = 1;
