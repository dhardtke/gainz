# Deployment

## Running a build

```sh
bun run build                 # dist/gainz.js + dist/gainz.js.map + dist/bun-version
scp dist/gainz.js* server:/opt/gainz/
bun run hash-password         # prompts twice, prints an argon2id hash
PORT=8080 GAINZ_DB=/var/lib/gainz/gainz.sqlite GAINZ_PASSWORD_HASH='<hash>' bun /opt/gainz/gainz.js
```

The target needs only Bun 1.4 or newer. Migrations apply on start, and `GAINZ_DEV` is ignored. The
session cookie is `Secure`, so put an HTTPS reverse proxy in front; `http://localhost` works
without one. See "Authentication" and "Single-file build" in `docs/backend.md`.

## Container image

Pushes to `main` that change the build (see "How CI works") publish
`ghcr.io/dhardtke/gainz:<version>`, `:<sha>` and `:latest`. `<version>` is the UTC build date and the workflow's run number, such as `2026.11.28.143`:
it only ever grows, so Renovate in the server repository can tell a newer image from an older one
and opens the pull request that moves the server's pinned tag and digest. It is separated by dots
only, because Renovate treats anything after a `-` as a variant name and never updates across
variants. The
`image` job copies the `check` job's `gainz.js` onto `oven/bun:<version>-distroless`
(`deploy/Dockerfile`), with the version taken from the build's `bun-version`. Nothing is compiled
again, and the image has no shell or package manager. It runs as uid 65532 and keeps the database at
`/data/gainz.sqlite`, so mount a directory that uid can write. On NixOS:

```nix
virtualisation.oci-containers.containers.gainz = {
  image = "ghcr.io/dhardtke/gainz:<version>@sha256:<digest>";
  volumes = [ "/var/lib/gainz:/data" ];             # chown 65532:65532
  environment.PORT = "3000";
  environmentFiles = [ "/var/lib/gainz/gainz.env" ]; # GAINZ_PASSWORD_HASH=<hash>, unquoted
  extraOptions = [ "--network=host" ];
};
```

Use host networking: the login throttle trusts `X-Forwarded-For` only from loopback (see "Reverse
proxy" below), and behind a bridge network the proxy connects from the bridge's address instead.
If the package is private, the server needs `podman login ghcr.io` with a `read:packages` token.

## How CI works

Every push to `main` runs `.github/workflows/ci.yml`. The `check` job runs format, lint, typecheck,
tests and the build on GitHub and uploads `dist/`, which the `image` job publishes. The `image` job
is skipped unless the push changed something the build reads: `src/` other than `*.test.ts`,
`package.json`, `bun.lock`, `bunfig.toml`, `tsconfig.json` or `.bun-version`. A push whose previous
head is unknown, such as a force push, always publishes, and so does a manual run on `main`
(_Actions → CI → Run workflow_). Pull requests get the `check` job only. Actions are pinned to
commit SHAs, and CI's Bun comes from `.bun-version`.

## Reverse proxy

The HTTPS reverse proxy must connect over loopback and append the client's address to
`X-Forwarded-For` (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`; Caddy
does it on its own). The login throttle keys on the last entry, and trusts the header only from
`127.0.0.1` or `::1`; without it, every client shares one throttle again. gainz sends its own
`Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options` and `Referrer-Policy`; the
proxy adds `Strict-Transport-Security`, since only it knows the site is served over HTTPS.

## Changing the password

Replace `GAINZ_PASSWORD_HASH` with a new hash from `bun run hash-password` and restart gainz; this
logs every device out. `curl -s http://127.0.0.1:3000/api/health` answers `"auth":true` once a hash
is set.
