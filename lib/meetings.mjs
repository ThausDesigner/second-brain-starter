import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import { resolve, join, relative, isAbsolute, basename } from 'node:path';

const secretPattern = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bAKIA[A-Z0-9]{16}\b|\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}|\bAIza[0-9A-Za-z_-]{35}\b|\bgsk_[A-Za-z0-9]{20,}/;

export function slugify(text) {
  const clean = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return clean || 'meeting';
}

export function normalizeDate(input) {
  const raw = String(input || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  return new Date().toISOString().slice(0, 10);
}

export function safeSubdir(base, sub) {
  const clean = String(sub || '_meetings').trim().replaceAll('\\', '/');
  if (!clean || clean.startsWith('/') || clean.includes('..') || clean.startsWith('.')) {
    throw new Error('Invalid target directory.');
  }
  const resolvedBase = resolve(base);
  const target = resolve(resolvedBase, clean);
  const rel = relative(resolvedBase, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Target directory escapes vault.');
  }
  return { target, rel: rel.replaceAll('\\', '/') };
}

export function buildMeetingMarkdown({
  title = 'Untitled meeting',
  date,
  provider = 'manual',
  language = 'auto',
  summary = '',
  decisions = '',
  actionItems = '',
  openQuestions = '',
  notes = '',
  transcript = ''
} = {}) {
  const day = normalizeDate(date);
  const safeTitle = String(title || 'Untitled meeting').replace(/[\r\n]+/g, ' ').trim() || 'Untitled meeting';
  const section = (heading, body, fallback) => `## ${heading}\n\n${(body || '').trim() || fallback}`;

  return [
    '---',
    'tags: [meeting]',
    'status: active',
    `provider: ${String(provider || 'manual').replace(/[\r\n]+/g, '')}`,
    `language: ${String(language || 'auto').replace(/[\r\n]+/g, '')}`,
    `created: ${day}`,
    `updated: ${day}`,
    '---',
    '',
    `# ${safeTitle}`,
    '',
    section('Summary', summary, '_No summary generated._'),
    '',
    section('Key decisions', decisions, '- None recorded.'),
    '',
    section('Action items', actionItems, '- [ ] None recorded.'),
    '',
    section('Open questions', openQuestions, '- None recorded.'),
    '',
    section('My notes', notes, '_No manual notes added during the call._'),
    '',
    section('Transcript', transcript, '_No transcript available._'),
    ''
  ].join('\n');
}

export async function saveMeetingNote({ vaultRoot, targetDir = '_meetings', title, content, date }) {
  if (!content || typeof content !== 'string' || !content.trim()) {
    throw new Error('Meeting content cannot be empty.');
  }
  if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
    throw new Error('Meeting note exceeds 2 MiB limit.');
  }
  if (secretPattern.test(content)) {
    throw new Error('Possible API key or secret detected in note content. Remove it before saving.');
  }
  const { target, rel } = safeSubdir(vaultRoot, targetDir);
  await fs.mkdir(target, { recursive: true });
  const day = normalizeDate(date);
  const slug = slugify(title);

  for (let index = 1; index <= 99; index += 1) {
    const filename = index === 1 ? `${day}-${slug}.md` : `${day}-${slug}-${index}.md`;
    const fullPath = join(target, filename);
    try {
      await fs.writeFile(fullPath, content.endsWith('\n') ? content : `${content}\n`, { flag: 'wx', encoding: 'utf8' });
      return { filename, relativePath: `${rel}/${filename}`, fullPath };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Could not allocate a unique filename.');
}

async function listRecentMeetings(vaultRoot, targetDir) {
  try {
    const { target, rel } = safeSubdir(vaultRoot, targetDir);
    const entries = await fs.readdir(target, { withFileTypes: true });
    const notes = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.toLowerCase() === 'readme.md') continue;
      const stat = await fs.stat(join(target, entry.name));
      notes.push({ name: entry.name, relativePath: `${rel}/${entry.name}`, updatedAt: stat.mtime.toISOString() });
    }
    return notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 20);
  } catch {
    return [];
  }
}

function readJsonBody(req, limitBytes = 3 * 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limitBytes) {
        rejectBody(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        rejectBody(new Error('Invalid JSON payload.'));
      }
    });
    req.on('error', rejectBody);
  });
}

export function startMeetingsServer({
  vaultRoot = process.cwd(),
  htmlPath,
  targetDir = process.env.SECOND_BRAIN_MEETINGS_DIR || '_meetings',
  port = Number(process.env.PORT || 4188)
} = {}) {
  const resolvedVault = resolve(vaultRoot);
  const resolvedHtml = resolve(htmlPath || join(resolvedVault, '_system/meetings/meetings.html'));
  safeSubdir(resolvedVault, targetDir);

  const server = createServer(async (req, res) => {
    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };

    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/meetings.html')) {
        const html = await fs.readFile(resolvedHtml, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/info') {
        const { rel } = safeSubdir(resolvedVault, targetDir);
        sendJson(200, { mode: 'local-vault', vaultName: basename(resolvedVault), targetDir: rel });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/meetings') {
        const items = await listRecentMeetings(resolvedVault, targetDir);
        sendJson(200, { items });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/save') {
        const payload = await readJsonBody(req);
        const saved = await saveMeetingNote({
          vaultRoot: resolvedVault,
          targetDir,
          title: payload.title,
          content: payload.content,
          date: payload.date
        });
        sendJson(201, { ok: true, filename: saved.filename, relativePath: saved.relativePath });
        return;
      }
      sendJson(404, { error: 'Not found' });
    } catch (error) {
      sendJson(400, { error: error.message || 'Request failed' });
    }
  });

  return new Promise((resolveServer, rejectServer) => {
    server.on('error', rejectServer);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      resolveServer({ server, port: address.port, url: `http://127.0.0.1:${address.port}` });
    });
  });
}
