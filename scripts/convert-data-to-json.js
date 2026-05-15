const fs = require('fs');
const http = require('http');
const path = require('path');

const handler = require('../server');

const root = path.join(__dirname, '..');
const dataDir = path.join(root, 'data');
const originalsDir = path.join(dataDir, 'originals');
const manifestPath = path.join(dataDir, 'manifest.json');

function stripDiacritics(value) {
  return String(value || '')
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function slugify(value) {
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 90);
}

function uniqueFileName(baseName, usedNames) {
  let fileName = `${baseName}.json`;
  let index = 2;

  while (usedNames.has(fileName) || fs.existsSync(path.join(dataDir, fileName))) {
    fileName = `${baseName}_${index}.json`;
    index += 1;
  }

  usedNames.add(fileName);
  return fileName;
}

function cleanNovel(novel, id) {
  return {
    id,
    title: novel.title,
    chapters: novel.chapters.map((chapter) => ({
      number: String(chapter.number),
      title: chapter.title,
      html: chapter.html,
    })),
  };
}

function manifestEntry(novel, fileName) {
  const firstChapter = novel.chapters[0];
  const lastChapter = novel.chapters[novel.chapters.length - 1];

  return {
    id: novel.id,
    title: novel.title,
    file: `data/${fileName}`,
    chapterCount: novel.chapters.length,
    firstChapter: firstChapter ? String(firstChapter.number) : '?',
    lastChapter: lastChapter ? String(lastChapter.number) : '?',
  };
}

function requestJson(baseUrl, pathname) {
  return fetch(`${baseUrl}${pathname}`).then(async (response) => {
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${pathname} failed with HTTP ${response.status}: ${text}`);
    }
    return JSON.parse(text);
  });
}

function startServer() {
  const server = http.createServer(handler);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

function archiveOriginal(filePath) {
  fs.mkdirSync(originalsDir, { recursive: true });
  const targetPath = path.join(originalsDir, path.basename(filePath));
  if (fs.existsSync(targetPath)) return;
  fs.renameSync(filePath, targetPath);
}

async function main() {
  const server = await startServer();
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const existingEntries = manifest.novels || [];
    const existingIds = new Set(existingEntries.map((entry) => entry.id));
    const usedNames = new Set(existingEntries.map((entry) => path.basename(entry.file || '')));

    const library = await requestJson(baseUrl, '/api/novels');
    const convertedEntries = [];

    for (const item of library.novels || []) {
      if (item.type === 'json') continue;

      const novel = await requestJson(baseUrl, `/api/novels/${encodeURIComponent(item.id)}`);
      const baseName = slugify(novel.title || item.title || item.id) || slugify(item.id);
      const fileName = uniqueFileName(baseName, usedNames);
      const jsonId = path.basename(fileName, '.json');
      const cleaned = cleanNovel(novel, jsonId);

      fs.writeFileSync(path.join(dataDir, fileName), JSON.stringify(cleaned, null, 2));
      convertedEntries.push(manifestEntry(cleaned, fileName));
      existingIds.add(jsonId);

      if (item.file && item.file.startsWith('data/')) {
        const originalPath = path.join(root, item.file);
        if (fs.existsSync(originalPath)) {
          archiveOriginal(originalPath);
        }
      }

      console.log(`Converted ${item.title} -> data/${fileName}`);
    }

    const nextManifest = {
      novels: [
        ...existingEntries.filter((entry) => existingIds.has(entry.id)),
        ...convertedEntries,
      ],
    };

    fs.writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2));
    console.log(`Updated manifest with ${convertedEntries.length} converted novels.`);
  } finally {
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
