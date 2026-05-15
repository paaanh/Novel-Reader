# HoaSonTaiKhoi

Web reader for local novel data in `data/`.

## Local

```bash
npm install
npm run dev
```

Open:

```txt
http://localhost:5173
```

For local API responses while using Vite, run the API server in another terminal:

```bash
npm run dev:api
```

Vite proxies `/api/*` to `http://localhost:8080`.

## Render

Use the included `render.yaml`, or create a Web Service manually:

```txt
Build Command: npm install
Start Command: npm start
```

The server reads Render's `PORT` automatically.

## Vercel

The included `vercel.json` builds the Vite app to `dist` and routes `/api/*`
to `api/index.js`.

The app fetches novel metadata first, then loads one chapter at a time so large
novel files do not need to be sent to the browser in one response.
