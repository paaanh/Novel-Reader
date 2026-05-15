const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dataDir = path.join(root, 'data');
const outputPath = path.join(dataDir, 'chang_re_manh_nhat_lich_su.json');
const partialPath = `${outputPath}.partial`;

const ORIGIN = 'https://changremanhnhatlichsu.com';
const NOVEL_SLUG = 'chang-re-manh-nhat-lich-su';
const START_URL = `${ORIGIN}/${NOVEL_SLUG}/chuong-1-chuyen-kiep`;
const CHAPTER_LIST_URL = `${ORIGIN}/api/chapter-list`;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY || 8);
const MAX_RETRIES = Number(process.env.CRAWL_RETRIES || 3);

const replacements = {
  'VHJ1eeG7h25GdWxsLnZu': 'www.tvtruyen.com',
  'VHJ1eeG7h24gRnVsbC52bg==': 'TruyenTV',
  'dHJ1eWVuZnVsbC52bg==': 'TruyenTV',
  'dHJ1eeG7h24gxJHGsOG7o2MgbOG6pXkgdOG7qyB3ZWJzaXRlIHR1bmcgaG9hbmg=': 'TruyenTV',
  'dHJ1eWVuIGN1YSB0dWkgLuKdpG5ldA==': 'TruyenTV',
  'dCByIHUgeSBlIG4gYyB1IO+9gSB0IHUgaSAuIHYgbg==': 'TruyenTV',
  'dHJ1eWVuY3VhdHVp': '',
  'dHLvvZV5ZW4gY3VhIHR1aQ==': '',
  'QWR2ZXJ0aXNlbWVudA==': '',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeBase64(value) {
  return Buffer.from(value, 'base64').toString('utf8');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

  return String(value || '')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (match, name) => entities[name.toLowerCase()] || match);
}

function textFromHtml(html) {
  return decodeHtmlEntities(String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function sanitizeContent(html) {
  let content = String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>/gi, '')
    .replace(/<\/?a\b[^>]*>/gi, '')
    .replace(/\s(?:on\w+|style|class|id)\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/\s(?:on\w+|style|class|id)\s*=\s*[^\s>]+/gi, '');

  for (const [encoded, replacement] of Object.entries(replacements)) {
    const decoded = decodeBase64(encoded);
    content = content.replace(new RegExp(escapeRegExp(decoded), 'gi'), replacement);
  }

  content = content
    .replace(/<div>\s*/i, '')
    .replace(/\s*<\/div>\s*$/i, '')
    .replace(/<br\s*\/?>/gi, '</p><p>')
    .replace(/<p>\s*<\/p>/gi, '')
    .trim();

  return content || '<p>(Khong co noi dung)</p>';
}

async function fetchText(url, options = {}) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        headers: {
          'User-Agent': USER_AGENT,
          Referer: START_URL,
          ...options.headers,
        },
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) {
        await sleep(400 * attempt);
      }
    }
  }

  throw lastError;
}

async function fetchJson(url, options = {}) {
  return JSON.parse(await fetchText(url, options));
}

async function getChapterList() {
  const chapters = await fetchJson(CHAPTER_LIST_URL, {
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });

  return chapters
    .filter((chapter) => Number(chapter.chapterNum) > 0)
    .sort((a, b) => Number(a.chapterNum) - Number(b.chapterNum));
}

function getCdnUrl(chapter) {
  const cdnId = chapter.cdnId || 2;
  return `https://cdn-${cdnId}.cscldsck.com/chapters/${NOVEL_SLUG}/${chapter.chapterSlug}/0`;
}

async function fetchChapter(chapter) {
  const html = await fetchText(getCdnUrl(chapter), {
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });
  const cleanHtml = sanitizeContent(html);
  const text = textFromHtml(cleanHtml);

  if (text.length < 20) {
    throw new Error(`Chapter ${chapter.chapterNum} has too little content`);
  }

  return {
    number: String(chapter.chapterNum),
    title: chapter.chapterName,
    html: cleanHtml,
  };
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

async function main() {
  fs.mkdirSync(dataDir, { recursive: true });
  const chapterList = await getChapterList();
  const chapters = loadPartial();
  const remaining = chapterList.filter((chapter) => !chapters.has(String(chapter.chapterNum)));

  console.log(`Found ${chapterList.length} chapters, ${remaining.length} remaining.`);

  let completed = chapters.size;
  await runPool(remaining, async (chapter) => {
    const parsed = await fetchChapter(chapter);
    chapters.set(parsed.number, parsed);
    completed += 1;

    if (completed % 25 === 0 || completed === chapterList.length) {
      savePartial(chapters);
      console.log(`Downloaded ${completed}/${chapterList.length}`);
    }
  });

  const sortedChapters = [...chapters.values()].sort((a, b) => Number(a.number) - Number(b.number));
  const novel = {
    id: 'chang_re_manh_nhat_lich_su',
    title: 'Chàng Rể Mạnh Nhất Lịch Sử',
    type: 'json',
    chapters: sortedChapters,
  };

  fs.writeFileSync(outputPath, JSON.stringify(novel, null, 2));
  if (fs.existsSync(partialPath)) fs.unlinkSync(partialPath);
  console.log(`Saved ${sortedChapters.length} chapters to ${path.relative(root, outputPath)}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
