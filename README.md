# HoaSonTaiKhoi

Web reader for local novel data in `data/`.

## Local

```bash
npm install
npm start
```

Open:

```txt
http://localhost:8080
```

## Render

Use the included `render.yaml`, or create a Web Service manually:

```txt
Build Command: npm install
Start Command: npm start
```

The server reads Render's `PORT` automatically.

## Vercel

The included `vercel.json` routes `/api/*` to `api/index.js`.

The app fetches novel metadata first, then loads one chapter at a time so large
novel files do not need to be sent to the browser in one response.
