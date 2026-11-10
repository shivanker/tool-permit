# tool-permit web app

The phone UI (a PWA) for tool-permit: React, TypeScript and Vite.

```sh
npm ci
npm run dev     # UI on http://localhost:5173; /api goes to the core
npm run lint
npm test        # display logic (Node's test runner) and the request card (Vitest, in jsdom)
npm run build   # type-check, then write static files to dist/
```

The dev server forwards `/api` to the core at `http://127.0.0.1:7300`. Set `TOOL_PERMIT_CORE_URL` to change it.
