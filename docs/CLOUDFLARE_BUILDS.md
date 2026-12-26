# Compile and test on Cloudflare Workers Builds

Cloudflare runs `pnpm run ci:build` (Hardhat compile and test) on each push.
It deploys nothing and needs no keys.

## Connect it (once, in the Cloudflare dashboard)

1. **Workers & Pages** > create a "Hello World" Worker named `tolani-ci`.
   The name must match `wrangler.jsonc`.
2. Open it, then **Settings** > **Builds** > **Connect**, and pick this repository.
3. Use these settings:

   | Setting | Value |
   |---|---|
   | Git branch | `master` |
   | Build command | `pnpm run ci:build` |
   | Deploy command | `echo "Checks only: nothing to deploy"` |
   | Preview command (non-production branches) | the same `echo` command |
   | Builds for non-production branches | enabled |
   | Build variable | `NODE_VERSION` = `20` (matches `ci.yml`) |

Replace both default commands. `wrangler deploy` is not wanted here.

## Do not add keys

Do not add private keys, mnemonics or other signing secrets as build variables.
A build runs whatever the pushed branch says to run, so it could read them.
Deploys, mints and admin changes are signed outside CI, by the multisig or
through the Governor and Timelock.

## Not covered

Coverage, formatting, Slither, TAES conformance and CodeQL still run only on
GitHub Actions.
