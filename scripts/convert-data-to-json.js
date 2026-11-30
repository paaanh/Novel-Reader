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

function getFilesByExtension(extension) {
  return fs.readdirSync(dataDir)
    .filter((fileName) => path.extname(fileName).toLowerCase() === extension)
    .sort((a, b) => a.localeCompare(b, 'vi'));
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function textFromHtml(html) {
  return decodeXml(String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function stripControlChars(value) {
  return String(value || '')
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function getPdbRecordOffsets(buffer) {
  const recordCount = buffer.readUInt16BE(76);
  const offsets = [];

  for (let index = 0; index < recordCount; index += 1) {
    offsets.push(buffer.readUInt32BE(78 + index * 8));
  }

  offsets.push(buffer.length);
  return offsets;
}

function decompressPalmDocRecord(input, output) {
  for (let index = 0; index < input.length; index += 1) {
    const byte = input[index];

    if (byte >= 1 && byte <= 8) {
      for (let count = 0; count < byte && index + 1 < input.length; count += 1) {
        output.push(input[index += 1]);
      }
    } else if (byte <= 0x7f) {
      output.push(byte);
    } else if (byte <= 0xbf) {
      const next = input[index += 1];
      const token = ((byte & 0x3f) << 8) | next;
      const distance = token >> 3;
      const length = (token & 7) + 3;
      const start = output.length - distance;

      for (let count = 0; count < length; count += 1) {
        output.push(output[start + count]);
      }
    } else {
      output.push(32, byte ^ 0x80);
    }
  }
}

function decodeAzw3Text(filePath) {
  const buffer = fs.readFileSync(filePath);
  const offsets = getPdbRecordOffsets(buffer);
  const palmHeaderOffset = offsets[0];
  const compression = buffer.readUInt16BE(palmHeaderOffset);
  const textRecordCount = buffer.readUInt16BE(palmHeaderOffset + 8);
  const encryption = buffer.readUInt16BE(palmHeaderOffset + 12);
  const mobiHeader = buffer.subarray(palmHeaderOffset + 16, palmHeaderOffset + 20).toString('latin1');
  const encoding = buffer.readUInt32BE(palmHeaderOffset + 28);

  if (mobiHeader !== 'MOBI') throw new Error('Invalid AZW3: MOBI header not found');
  if (encryption !== 0) throw new Error('Encrypted AZW3 files are not supported');
  if (compression !== 1 && compression !== 2) throw new Error(`Unsupported AZW3 compression ${compression}`);

  const output = [];
  for (let index = 1; index <= textRecordCount; index += 1) {
    const record = buffer.subarray(offsets[index], offsets[index + 1]);
    if (compression === 2) decompressPalmDocRecord(record, output);
    else output.push(...record);
  }

  return Buffer.from(output).toString(encoding === 65001 ? 'utf8' : 'latin1');
}

function sanitizeAzw3ChapterHtml(html) {
  let content = stripControlChars(html)
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?(?:html|body)\b[^>]*>/gi, '')
    .replace(/\s(?:on\w+|style)\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/\s(?:on\w+|style)\s*=\s*[^\s>]+/gi, '')
    .trim();

  if (!/<p\b|<div\b|<h[1-6]\b|<br\b/i.test(content)) {
    const paragraphs = textFromHtml(content).split(/\n{2,}/).filter(Boolean);
    content = paragraphs.length ? paragraphs.map((item) => `<p>${decodeXml(item)}</p>`).join('') : '';
  }

  return content || '<p>(Khong co noi dung)</p>';
}

function parseAzw3(fileName) {
  const filePath = path.join(dataDir, fileName);
  const text = decodeAzw3Text(filePath);
  const headingPattern = /<h[1-6]\b[^>]*>\s*Chương\s+(\d+)\s*[:：.-]?\s*([\s\S]*?)<\/h[1-6]>/gi;
  const matches = [...text.matchAll(headingPattern)];

  if (!matches.length) {
    throw new Error(`No chapter headings found in ${fileName}`);
  }

  const chapters = matches.map((match, index) => {
    const next = matches[index + 1];
    let end = next ? next.index : text.length;
    const nextDocument = next ? text.lastIndexOf('<?xml', next.index) : -1;
    if (nextDocument > match.index) end = nextDocument;

    const originalNumber = match[1];
    const titleSuffix = textFromHtml(match[2]);
    const title = titleSuffix ? `Ch\u01b0\u01a1ng ${originalNumber}: ${titleSuffix}` : `Ch\u01b0\u01a1ng ${originalNumber}`;

    return {
      number: String(index + 1),
      title,
      html: sanitizeAzw3ChapterHtml(text.slice(match.index, end)),
    };
  }).filter((chapter) => textFromHtml(chapter.html).length >= 10);

  return {
    title: path.basename(fileName, path.extname(fileName)),
    chapters,
  };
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
    const convertedIds = new Set();
    const convertedSourceTitles = new Set();

    const library = await requestJson(baseUrl, '/api/novels');
    const convertedEntries = [];

    function nextFileName(baseName, sourceTitle) {
      const preferredFileName = `${baseName}.json`;
      const reusableEntry = existingEntries.find((entry) => (
        entry.id === baseName
        || path.basename(entry.file || '') === preferredFileName
        || (sourceTitle && entry.title === sourceTitle)
      ));

      if (reusableEntry && reusableEntry.file) {
        const reusableFileName = path.basename(reusableEntry.file);
        usedNames.add(reusableFileName);
        return reusableFileName;
      }

      return uniqueFileName(baseName, usedNames);
    }

    function convertNovel(novel, sourceTitle, sourceFile) {
      const baseName = slugify(sourceTitle || novel.title || novel.id) || slugify(novel.id);
      const fileName = nextFileName(baseName, sourceTitle);
      const jsonId = path.basename(fileName, '.json');
      const cleaned = cleanNovel(novel, jsonId);

      fs.writeFileSync(path.join(dataDir, fileName), JSON.stringify(cleaned, null, 2));
      convertedEntries.push(manifestEntry(cleaned, fileName));
      existingIds.add(jsonId);
      convertedIds.add(jsonId);
      if (sourceTitle) convertedSourceTitles.add(sourceTitle);

      if (sourceFile && sourceFile.startsWith('data/')) {
        const originalPath = path.join(root, sourceFile);
        if (fs.existsSync(originalPath)) {
          archiveOriginal(originalPath);
        }
      }

      console.log(`Converted ${sourceTitle || novel.title} -> data/${fileName}`);
    }

    for (const item of library.novels || []) {
      if (item.type === 'json') continue;

      const novel = await requestJson(baseUrl, `/api/novels/${encodeURIComponent(item.id)}`);
      convertNovel(novel, item.title || novel.title || item.id, item.file);
    }

    for (const fileName of getFilesByExtension('.azw3')) {
      const sourceTitle = path.basename(fileName, path.extname(fileName));
      const novel = parseAzw3(fileName);
      convertNovel(novel, sourceTitle, `data/${fileName}`);
    }

    const nextManifest = {
      novels: [
        ...existingEntries.filter((entry) => (
          existingIds.has(entry.id)
          && !convertedIds.has(entry.id)
          && !convertedSourceTitles.has(entry.title)
        )),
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
