const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dataDir = path.join(root, 'data');
const outputPath = path.join(dataDir, 'hokage_chi_naruto_tro_ve.json');
const partialPath = `${outputPath}.partial`;
const manifestPath = path.join(dataDir, 'manifest.json');

const ORIGIN = 'https://truyenup.com';
const NOVEL_SLUG = 'hokage-chi-naruto-tro-ve';
const NOVEL_URL = `${ORIGIN}/${NOVEL_SLUG}/`;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 1);
const MAX_RETRIES = Number(process.env.CRAWL_RETRIES || 8);
const REQUEST_DELAY_MS = Number(process.env.CRAWL_DELAY_MS || 1200);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeHtmlEntities(value) {
  const entities = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };

  let decoded = String(value || '');
  for (let index = 0; index < 3; index += 1) {
    const next = decoded
      .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
      .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
      .replace(/&([a-z]+);/gi, (match, name) => entities[name.toLowerCase()] || match);
    if (next === decoded) break;
    decoded = next;
  }

  return decoded;
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function textFromHtml(html) {
  return decodeHtmlEntities(String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function normalizeWhitespace(value) {
  return decodeHtmlEntities(String(value || ''))
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function titleFromHtml(html) {
  const titleMatch = html.match(/<a[^>]+class="chapter-title"[\s\S]*?<\/a>/i);
  const raw = titleMatch ? textFromHtml(titleMatch[0]) : '';
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean) return clean.replace(/^Chương\s+(\d+)/i, 'Chương $1');

  const pageTitle = html.match(/<title>([\s\S]*?)<\/title>/i);
  return pageTitle ? textFromHtml(pageTitle[1]).replace(/\s+-\s+TruyenUp$/i, '') : '';
}

function sanitizeChapterHtml(html) {
  const match = html.match(/<div id="chapter-c"[^>]*>([\s\S]*?)<\/div>/i);
  if (!match) throw new Error('Missing #chapter-c');

  const block = match[1]
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '\n');

  const lines = normalizeWhitespace(block)
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  return lines.length
    ? lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('')
    : '<p>(Khong co noi dung)</p>';
}

async function fetchText(url) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Referer: NOVEL_URL,
        },
      });

      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) {
        const delay = error.message.includes('HTTP 429') ? 5000 * attempt : 700 * attempt;
        await sleep(delay);
      }
    }
  }

  throw lastError;
}

function extractChapterLinks(html) {
  const links = [];
  const pattern = /<a\b[^>]*href="([^"]*\/hokage-chi-naruto-tro-ve\/chuong-(\d+)\/)"[^>]*title="([^"]*)"[^>]*>/gi;
  let match;

  while ((match = pattern.exec(html))) {
    links.push({
      number: Number(match[2]),
      url: match[1],
      title: decodeHtmlEntities(match[3])
        .replace(/^Hokage Chi Naruto Trở Về\s+-\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim(),
    });
  }

  return links;
}

function extractListPages(html) {
  const pages = new Set([NOVEL_URL]);
  const pattern = /href="([^"]*\/hokage-chi-naruto-tro-ve\/trang-(\d+)\/)"/gi;
  let match;

  while ((match = pattern.exec(html))) {
    pages.add(match[1]);
  }

  return [...pages].sort((a, b) => {
    const pageA = Number((a.match(/trang-(\d+)/) || [0, 1])[1]);
    const pageB = Number((b.match(/trang-(\d+)/) || [0, 1])[1]);
    return pageA - pageB;
  });
}

async function getChapterList() {
  const firstPage = await fetchText(NOVEL_URL);
  const pages = extractListPages(firstPage);
  const byNumber = new Map();

  for (const [index, pageUrl] of pages.entries()) {
    const html = index === 0 ? firstPage : await fetchText(pageUrl);
    for (const chapter of extractChapterLinks(html)) {
      byNumber.set(chapter.number, chapter);
    }
  }

  return [...byNumber.values()].sort((a, b) => a.number - b.number);
}

async function fetchChapter(chapter) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const html = await fetchText(chapter.url);
      const chapterHtml = sanitizeChapterHtml(html);
      const title = titleFromHtml(html) || chapter.title || `Chương ${chapter.number}`;

      if (textFromHtml(chapterHtml).length < 20) {
        throw new Error(`Chapter ${chapter.number} has too little content`);
      }

      return {
        number: String(chapter.number),
        title,
        html: chapterHtml,
      };
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) await sleep(700 * attempt);
    }
  }

  throw new Error(`Failed chapter ${chapter.number} (${chapter.url}): ${lastError.message}`);
}

function loadPartial() {
  if (!fs.existsSync(partialPath)) return new Map();
  const existing = JSON.parse(fs.readFileSync(partialPath, 'utf8'));
  return new Map((existing.chapters || []).map((chapter) => [String(chapter.number), chapter]));
}

function savePartial(chapters) {
  const sorted = [...chapters.values()].sort((a, b) => Number(a.number) - Number(b.number));
  fs.writeFileSync(partialPath, JSON.stringify({ chapters: sorted }, null, 2));
}

async function runPool(items, worker) {
  let nextIndex = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex];
      nextIndex += 1;
      await worker(item);
    }
  });
  await Promise.all(workers);
}

function updateManifest(chapterCount) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entry = {
    id: 'hokage_chi_naruto_tro_ve',
    title: 'Hokage Chi Naruto Trở Về',
    file: 'data/hokage_chi_naruto_tro_ve.json',
    chapterCount,
    firstChapter: '1',
    lastChapter: String(chapterCount),
  };

  manifest.novels = [
    ...(manifest.novels || []).filter((novel) => novel.id !== entry.id),
    entry,
  ];

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

async function main() {
  fs.mkdirSync(dataDir, { recursive: true });
  const chapterList = await getChapterList();
  const chapters = loadPartial();
  const remaining = chapterList.filter((chapter) => !chapters.has(String(chapter.number)));

  console.log(`Found ${chapterList.length} chapters, ${remaining.length} remaining.`);

  let completed = chapters.size;
  await runPool(remaining, async (chapter) => {
      const parsed = await fetchChapter(chapter);
      chapters.set(parsed.number, parsed);
      completed += 1;
      await sleep(REQUEST_DELAY_MS);

      if (completed % 25 === 0 || completed === chapterList.length) {
      savePartial(chapters);
      console.log(`Downloaded ${completed}/${chapterList.length}`);
    }
  });

  const sortedChapters = [...chapters.values()].sort((a, b) => Number(a.number) - Number(b.number));
  const novel = {
    id: 'hokage_chi_naruto_tro_ve',
    title: 'Hokage Chi Naruto Trở Về',
    chapters: sortedChapters,
  };

  fs.writeFileSync(outputPath, JSON.stringify(novel, null, 2));
  if (fs.existsSync(partialPath)) fs.unlinkSync(partialPath);
  updateManifest(sortedChapters.length);
  console.log(`Saved ${sortedChapters.length} chapters to ${path.relative(root, outputPath)}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
