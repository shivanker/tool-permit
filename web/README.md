# tool-permit web app

The owner's phone app (a PWA) for tool-permit v2: React, TypeScript and Vite.
It talks only to its own origin: `/api/*` (the owner's API, typed in
`src/api.ts`, a copy of `../src/decide/api-types.ts`) and `/api/auth/*`
(Better Auth, passkeys only, through `src/auth.ts`).

```sh
npm ci --ignore-scripts
npm run dev     # app on http://localhost:5173; /api goes to the server on 127.0.0.1:8080
npm run lint
npm test        # display logic (Node's test runner) and the pages (Vitest, in jsdom, fetch faked)
npm run build   # type-check, then write static files to dist/
npm run build -- --outDir ../public --emptyOutDir   # what the server's build does
```

## Pages

| Path | Page |
|---|---|
| `/` | Open calls, newest first |
| `/calls/<id>` | One call: the mail card or the request card, Approve or Deny, Google's form, the outcome |
| `/history` | Calls that have ended |
| `/agents` | Agents, their keys (shown once) and their connections |
| `/connections` | Connections, their tools and rules, the sign-in at Google, the keys of the other kinds |
| `/settings` | Passkeys, notifications on this device, sign-out |
| `/setup#<token>` | First passkey from a setup link, then a backup passkey |
| `/oauth/callback` | Where Google sends the browser back after the sign-in |
| `/login` | Sign-in with a passkey (also shown wherever `/api/me` answers 401) |

## Content security policy

The build has no inline script, inline style, `style` attribute, `eval` or
file from another origin, so it runs under:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self';
connect-src 'self'; manifest-src 'self'; worker-src 'self';
base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

`npm run dev` does not: Vite's development server injects inline scripts.
