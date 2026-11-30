const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const root = __dirname;
const dataDir = path.join(root, 'data');
const port = Number(process.env.PORT || 8080);
const epubCache = new Map();
const txtCache = new Map();

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
}

function safeNovelId(id) {
  return /^[a-zA-Z0-9_+-]+$/.test(id) ? id : '';
}

function getJsonNovels() {
  const manifestPath = path.join(dataDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return [];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return (manifest.novels || []).map((novel) => ({ ...novel, type: 'json' }));
}

function makeEpubId(fileName) {
  return `epub-${Buffer.from(fileName, 'utf8').toString('base64url')}`;
}

function makeTxtId(fileName) {
  return `txt-${Buffer.from(fileName, 'utf8').toString('base64url')}`;
}

function getFilesByExtension(extension) {
  if (!fs.existsSync(dataDir)) return [];
  return fs.readdirSync(dataDir)
    .filter((file) => path.extname(file).toLowerCase() === extension)
    .sort((a, b) => a.localeCompare(b, 'vi'));
}

function getEpubFiles() {
  return getFilesByExtension('.epub');
}

function getTxtFiles() {
  return getFilesByExtension('.txt');
}

function stripExtension(fileName) {
  return path.basename(fileName, path.extname(fileName));
}

function getEpubNovels() {
  return getEpubFiles().map((fileName) => ({
    id: makeEpubId(fileName),
    title: stripExtension(fileName),
    file: `data/${fileName}`,
    type: 'epub',
    chapterCount: '?',
    firstChapter: '1',
    lastChapter: '?',
  }));
}

function getTxtNovels() {
  return getTxtFiles().map((fileName) => {
    try {
      const novel = parseTxt(fileName);
      const firstChapter = novel.chapters[0];
      const lastChapter = novel.chapters[novel.chapters.length - 1];
      return {
        id: novel.id,
        title: novel.title,
        file: `data/${fileName}`,
        type: 'txt',
        chapterCount: novel.chapters.length,
        firstChapter: firstChapter ? firstChapter.number : '?',
        lastChapter: lastChapter ? lastChapter.number : '?',
      };
    } catch {
      return {
        id: makeTxtId(fileName),
        title: stripExtension(fileName),
        file: `data/${fileName}`,
        type: 'txt',
        chapterCount: '?',
        firstChapter: '1',
        lastChapter: '?',
      };
    }
  });
}

function getAllNovels() {
  return [...getJsonNovels(), ...getEpubNovels(), ...getTxtNovels()];
}

function findEpubFileById(id) {
  return getEpubFiles().find((fileName) => makeEpubId(fileName) === id);
}

function findTxtFileById(id) {
  return getTxtFiles().find((fileName) => makeTxtId(fileName) === id);
}

function readUInt64Safe(buffer, offset) {
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('EPUB is too large to parse safely');
  }
  return Number(value);
}

function findEndOfCentralDirectory(buffer) {
  const minOffset = Math.max(0, buffer.length - 0xffff - 22);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error('Invalid EPUB: ZIP directory not found');
}

function parseZipEntries(buffer) {
  const eocd = findEndOfCentralDirectory(buffer);
  let entryCount = buffer.readUInt16LE(eocd + 10);
  let centralOffset = buffer.readUInt32LE(eocd + 16);

  const maybeZip64Locator = eocd >= 20 && buffer.readUInt32LE(eocd - 20) === 0x07064b50 ? eocd - 20 : -1;
  if (entryCount === 0xffff || centralOffset === 0xffffffff || maybeZip64Locator !== -1) {
    if (maybeZip64Locator === -1) throw new Error('Unsupported ZIP64 EPUB');
    const zip64Offset = readUInt64Safe(buffer, maybeZip64Locator + 8);
    if (buffer.readUInt32LE(zip64Offset) !== 0x06064b50) throw new Error('Invalid ZIP64 EPUB');
    entryCount = readUInt64Safe(buffer, zip64Offset + 32);
    centralOffset = readUInt64Safe(buffer, zip64Offset + 48);
  }

  const entries = new Map();
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid EPUB: bad ZIP entry');

    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameBuffer = buffer.subarray(nameStart, nameStart + fileNameLength);
    const name = flags & 0x0800 ? nameBuffer.toString('utf8') : nameBuffer.toString('latin1');

    entries.set(name.replace(/\\/g, '/'), { method, compressedSize, localOffset });
    offset = nameStart + fileNameLength + extraLength + commentLength;
  }

  return {
    has(name) {
      return entries.has(name);
    },
    read(name) {
      const entry = entries.get(name);
      if (!entry) throw new Error(`Missing EPUB file: ${name}`);
      if (buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) throw new Error(`Invalid EPUB file: ${name}`);

      const fileNameLength = buffer.readUInt16LE(entry.localOffset + 26);
      const extraLength = buffer.readUInt16LE(entry.localOffset + 28);
      const dataStart = entry.localOffset + 30 + fileNameLength + extraLength;
      const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);

      if (entry.method === 0) return compressed;
      if (entry.method === 8) return zlib.inflateRawSync(compressed);
      throw new Error(`Unsupported EPUB compression method ${entry.method} in ${name}`);
    },
  };
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseAttributes(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*(['"])(.*?)\2/gs)) {
    attrs[match[1]] = decodeXml(match[3]);
  }
  return attrs;
}

function dirnamePosix(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  return index === -1 ? '' : normalized.slice(0, index);
}

function resolvePosix(baseDir, href) {
  const raw = String(href || '').split('#')[0];
  const parts = `${baseDir ? `${baseDir}/` : ''}${raw}`.split('/');
  const resolved = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return resolved.join('/');
}

function textFromHtml(html) {
  return decodeXml(String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function isEpubChapterTitle(value) {
  return /\b(chuong|chapter)\s*\d+\b/i.test(normalizeText(value));
}

function isEpubChapterFile(fileName) {
  return /^(c|chapter)\d+\.(xhtml|html?|xml)$/i.test(fileName)
    || /^\d+\.(xhtml|html?|xml)$/i.test(fileName)
    || /^part\d+_split_\d+\.(xhtml|html?|xml)$/i.test(fileName)
    || /^\d+_\d+(?:\.\d+)?_[\w-]+\.(xhtml|html?|xml)$/i.test(fileName);
}

function isSeparatorLine(value) {
  return /^[=\-]{8,}\s*$/.test(String(value || '').trim());
}

function parseTxtChapterHeading(value) {
  const match = String(value || '').trim().match(/^Ch\S*\s+(\d+)\s*(?::|-|\.|,)?\s*(.*)$/i);
  if (!match) return null;
  return {
    number: match[1],
    title: match[2].trim() || `Chương ${match[1]}`,
  };
}

function isUrlLine(value) {
  return /^https?:\/\//i.test(String(value || '').trim());
}

function nextNonEmptyLine(lines, start) {
  for (let index = start; index < lines.length; index += 1) {
    if (lines[index].trim()) return index;
  }
  return -1;
}

function findTxtMarkers(lines) {
  const markers = [];
  for (let index = 0; index < lines.length; index += 1) {
    const heading = parseTxtChapterHeading(lines[index]);
    if (!heading) continue;

    const urlIndex = nextNonEmptyLine(lines, index + 1);
    const separatorIndex = urlIndex === -1 ? -1 : nextNonEmptyLine(lines, urlIndex + 1);
    if (urlIndex === -1 || separatorIndex === -1) continue;
    if (!isUrlLine(lines[urlIndex]) || !isSeparatorLine(lines[separatorIndex])) continue;

    markers.push({
      ...heading,
      source: lines[urlIndex].trim(),
      start: separatorIndex + 1,
      headerIndex: index,
    });
  }
  return markers;
}

function txtParagraphsToHtml(lines) {
  const paragraphs = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (isSeparatorLine(line) || isUrlLine(line)) continue;
    paragraphs.push(line);
  }

  return paragraphs.length
    ? paragraphs.map((item) => `<p>${escapeHtml(item)}</p>`).join('')
    : '<p>(Không có nội dung)</p>';
}

function parseTxt(fileName) {
  const fullPath = path.join(dataDir, fileName);
  const stat = fs.statSync(fullPath);
  const cacheKey = `${fullPath}:${stat.mtimeMs}:${stat.size}`;
  if (txtCache.has(cacheKey)) return txtCache.get(cacheKey);

  const text = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const titleLine = lines.find((line) => {
    const trimmed = line.trim();
    return trimmed && !isUrlLine(trimmed) && !isSeparatorLine(trimmed);
  });
  const markers = findTxtMarkers(lines);

  const chapters = markers.map((marker, index) => {
    const nextMarker = markers[index + 1];
    const end = nextMarker ? nextMarker.headerIndex : lines.length;
    let contentLines = lines.slice(marker.start, end);
    const firstContentLine = nextNonEmptyLine(contentLines, 0);
    if (firstContentLine !== -1) {
      const firstHeading = parseTxtChapterHeading(contentLines[firstContentLine]);
      if (firstHeading && firstHeading.number === marker.number) {
        contentLines = [
          ...contentLines.slice(0, firstContentLine),
          ...contentLines.slice(firstContentLine + 1),
        ];
      }
    }

    return {
      number: marker.number,
      title: marker.title,
      html: txtParagraphsToHtml(contentLines),
      source: marker.source,
    };
  });

  if (!chapters.length) {
    chapters.push({
      number: '1',
      title: titleLine || stripExtension(fileName),
      html: txtParagraphsToHtml(lines),
      source: fileName,
    });
  }

  const novel = {
    id: makeTxtId(fileName),
    title: titleLine || stripExtension(fileName),
    source: fileName,
    type: 'txt',
    chapters,
  };

  txtCache.clear();
  txtCache.set(cacheKey, novel);
  return novel;
}

function getTagContent(html, tagName) {
  const match = String(html || '').match(new RegExp(`<(?:[\\w.-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${tagName}>`, 'i'));
  return match ? decodeXml(match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()) : '';
}

function getEpubChapterTitle(html) {
  const heading = String(html || '').match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
  if (heading) return textFromHtml(heading[1]);

  const titleBlock = String(html || '').match(/<[^>]+\bclass\s*=\s*(['"])[^'"]*\btitle\b[^'"]*\1[^>]*>([\s\S]*?)<\/[^>]+>/i);
  if (titleBlock) return textFromHtml(titleBlock[2]);

  return getTagContent(html, 'title');
}

function sanitizeChapterHtml(html) {
  const bodyMatch = String(html || '').match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  let content = bodyMatch ? bodyMatch[1] : html;
  content = content
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s(?:on\w+|style)\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/\s(?:on\w+|style)\s*=\s*[^\s>]+/gi, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .trim();

  if (!/<p\b|<div\b|<h[1-6]\b|<br\b/i.test(content)) {
    const paragraphs = textFromHtml(content).split(/\n{2,}/).filter(Boolean);
    return paragraphs.length ? paragraphs.map((item) => `<p>${decodeXml(item)}</p>`).join('') : '<p>(Không có nội dung)</p>';
  }

  return content || '<p>(Không có nội dung)</p>';
}

function isSkippableEpubItem(item, chapterPath, chapterTitle, hasStartedChapters) {
  const id = normalizeText(item.id || '');
  const href = normalizeText(item.href || '');
  const source = normalizeText(chapterPath || '');
  const title = normalizeText(chapterTitle || '');
  const basename = source.split('/').pop() || '';
  const key = `${id} ${href} ${basename}`;

  if (/(^|[-_])(cover|jacket|titlepage|toc|nav|introduction|intro|copyright|dedication)([-_.]|$)/i.test(key)) {
    return true;
  }

  if (/\b(muc luc|table of contents|contents)\b/i.test(title)) return true;
  if (!hasStartedChapters && !isEpubChapterTitle(chapterTitle) && !isEpubChapterFile(basename)) return true;

  return false;
}

function parseEpub(fileName) {
  const fullPath = path.join(dataDir, fileName);
  const stat = fs.statSync(fullPath);
  const cacheKey = `${fullPath}:${stat.mtimeMs}:${stat.size}`;
  if (epubCache.has(cacheKey)) return epubCache.get(cacheKey);

  const zip = parseZipEntries(fs.readFileSync(fullPath));
  const containerXml = zip.read('META-INF/container.xml').toString('utf8');
  const rootfileMatch = containerXml.match(/<rootfile\b[^>]*>/i);
  if (!rootfileMatch) throw new Error('Invalid EPUB: rootfile not found');

  const opfPath = parseAttributes(rootfileMatch[0])['full-path'];
  const opfDir = dirnamePosix(opfPath);
  const opf = zip.read(opfPath).toString('utf8');
  const title = getTagContent(opf, 'title') || stripExtension(fileName);

  const manifest = new Map();
  for (const match of opf.matchAll(/<item\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    if (attrs.id && attrs.href) manifest.set(attrs.id, attrs);
  }

  const chapters = [];
  for (const match of opf.matchAll(/<itemref\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    const item = manifest.get(attrs.idref);
    if (!item || !item.href) continue;

    const chapterPath = resolvePosix(opfDir, item.href);
    if (!zip.has(chapterPath) || !/\.(xhtml|html?|xml)$/i.test(chapterPath)) continue;

    const rawHtml = zip.read(chapterPath).toString('utf8');
    const chapterTitle = getEpubChapterTitle(rawHtml);
    const html = sanitizeChapterHtml(rawHtml);
    if (textFromHtml(html).length < 10) continue;

    if (isSkippableEpubItem(item, chapterPath, chapterTitle, chapters.length > 0)) {
      continue;
    }

    chapters.push({
      number: String(chapters.length + 1),
      title: chapterTitle || `Chương ${chapters.length + 1}`,
      html,
      source: chapterPath,
    });
  }

  const novel = {
    id: makeEpubId(fileName),
    title,
    source: fileName,
    type: 'epub',
    chapters,
  };

  epubCache.clear();
  epubCache.set(cacheKey, novel);
  return novel;
}

function serveApi(req, res, pathname) {
  if (pathname === '/api/novels') {
    return send(res, 200, JSON.stringify({ novels: getAllNovels() }));
  }

  const match = pathname.match(/^\/api\/novels\/([^/]+)$/);
  if (!match) return false;

  const id = safeNovelId(decodeURIComponent(match[1]));
  if (!id) return send(res, 400, JSON.stringify({ error: 'Invalid novel id' }));

  const url = new URL(req.url, `http://${req.headers.host}`);
  const chapter = url.searchParams.get('chapter');
  const metaOnly = url.searchParams.get('meta') === '1';
  let novel;

  const epubFile = findEpubFileById(id);
  const txtFile = findTxtFileById(id);
  if (epubFile) {
    novel = parseEpub(epubFile);
  } else if (txtFile) {
    novel = parseTxt(txtFile);
  } else {
    const file = `${id}.json`;
    const fullPath = path.join(dataDir, file);
    if (!fs.existsSync(fullPath)) {
      return send(res, 404, JSON.stringify({ error: 'Novel not found' }));
    }
    novel = readJson(file);
  }

  if (chapter) {
    const found = novel.chapters.find((item) => String(item.number) === chapter);
    if (!found) return send(res, 404, JSON.stringify({ error: 'Chapter not found' }));
    return send(res, 200, JSON.stringify({ ...novel, chapters: [found] }));
  }

  if (metaOnly) {
    const chapters = novel.chapters.map(({ html, ...chapterInfo }) => chapterInfo);
    return send(res, 200, JSON.stringify({ ...novel, chapters }));
  }

  return send(res, 200, JSON.stringify(novel));
}

function serveStatic(req, res, pathname) {
  const filePath = pathname === '/' || pathname === '/index' ? '/index.html' : pathname;
  const fullPath = path.normalize(path.join(root, filePath));

  if (!fullPath.startsWith(root) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  }

  const ext = path.extname(fullPath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.epub': 'application/epub+zip',
  };
  send(res, 200, fs.readFileSync(fullPath), types[ext] || 'application/octet-stream');
}

function requestHandler(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) {
      const handled = serveApi(req, res, url.pathname);
      if (handled === false) send(res, 404, JSON.stringify({ error: 'API route not found' }));
      return;
    }

    serveStatic(req, res, url.pathname);
  } catch (error) {
    send(res, 500, JSON.stringify({ error: error.message }));
  }
}

if (require.main === module) {
  const server = http.createServer(requestHandler);

  server.listen(port, () => {
    console.log(`Novel reader running at http://localhost:${port}`);
  });
}

module.exports = requestHandler;
