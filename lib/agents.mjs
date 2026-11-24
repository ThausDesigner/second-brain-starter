import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import { spawnSync, spawn } from 'node:child_process';
import { resolve, join, relative, isAbsolute, basename } from 'node:path';
import { homedir } from 'node:os';

const allowedAgents = new Set(['claude', 'codex', 'gemini', 'agy']);

export function slugifyTask(text) {
  const clean = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || 'task';
}

export function validateAgent(agent) {
  const clean = String(agent || '').trim().toLowerCase();
  if (!allowedAgents.has(clean)) throw new Error('Unknown agent. Use claude, codex, gemini or agy.');
  return clean;
}

export function validateName(name, label = 'name') {
  const clean = String(name || '').trim();
  if (!clean || clean.startsWith('-') || clean.startsWith('.') || /[\\/:*?"<>|]|\.\./.test(clean)) {
    throw new Error(`Invalid ${label}.`);
  }
  return clean;
}

function runGit(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    shell: false,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim()
  };
}

export function defaultWorktreeRoot() {
  return resolve(process.env.SECOND_BRAIN_WORKTREE_ROOT || join(homedir(), '.second-brain-worktrees'));
}

export function parseWorktrees(porcelain) {
  const items = [];
  let current = null;
  for (const rawLine of String(porcelain || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) { items.push(current); current = null; }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) items.push(current);
      current = { path: line.slice(9).trim(), branch: '', head: '', detached: false };
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice(5).trim().slice(0, 8);
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    } else if (current && line === 'detached') {
      current.detached = true;
    }
  }
  if (current) items.push(current);
  return items;
}

export async function listThreads(vaultRoot, threadsDir) {
  const dir = resolve(vaultRoot, threadsDir);
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const threads = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.toLowerCase() === 'readme.md') continue;
      const fullPath = join(dir, entry.name);
      const raw = await fs.readFile(fullPath, 'utf8');
      const titleMatch = raw.match(/^#\s+(.+)$/m);
      const ownerMatch = raw.match(/^(?:in_use_by|em_uso_por):\s*(.*)$/m);
      const statusMatch = raw.match(/^status:\s*(.*)$/m);
      const updatedMatch = raw.match(/^(?:updated|atualizado):\s*(.*)$/m);
      threads.push({
        file: entry.name,
        relativePath: `${threadsDir.replaceAll('\\', '/')}/${entry.name}`,
        title: (titleMatch?.[1] || entry.name.replace(/\.md$/, '')).trim(),
        owner: (ownerMatch?.[1] || '').trim(),
        status: (statusMatch?.[1] || 'active').trim(),
        updated: (updatedMatch?.[1] || '').trim()
      });
    }
    return threads.sort((a, b) => b.updated.localeCompare(a.updated) || a.file.localeCompare(b.file));
  } catch {
    return [];
  }
}

export async function listGitRepos(projectsDir) {
  if (!projectsDir) return [];
  const root = resolve(projectsDir);
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const repos = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue;
      const repoPath = join(root, entry.name);
      try {
        await fs.access(join(repoPath, '.git'));
      } catch {
        continue;
      }
      const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
      const statusRes = runGit(['status', '--porcelain'], repoPath);
      const wtRes = runGit(['worktree', 'list', '--porcelain'], repoPath);
      const dirtyCount = statusRes.stdout ? statusRes.stdout.split(/\r?\n/).filter(Boolean).length : 0;
      repos.push({
        name: entry.name,
        path: repoPath,
        branch: branchRes.ok ? branchRes.stdout : 'unknown',
        dirtyCount,
        worktrees: wtRes.ok ? parseWorktrees(wtRes.stdout) : []
      });
    }
    return repos.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export async function createAgentWorktree({ projectsDir, worktreeRoot = defaultWorktreeRoot(), repoName, agent, task, baseBranch = '' }) {
  const safeRepo = validateName(repoName, 'repository');
  const safeAgent = validateAgent(agent);
  const slug = slugifyTask(task);
  const repoPath = resolve(projectsDir, safeRepo);
  const relRepo = relative(resolve(projectsDir), repoPath);
  if (!relRepo || relRepo.startsWith('..') || isAbsolute(relRepo)) {
    throw new Error('Repository escapes projects directory.');
  }
  await fs.access(join(repoPath, '.git'));

  const wtBase = resolve(worktreeRoot, safeRepo);
  await fs.mkdir(wtBase, { recursive: true });
  const branchName = `agent/${safeAgent}-${slug}`;
  const wtPath = join(wtBase, `${safeAgent}-${slug}`);

  try {
    await fs.access(wtPath);
    throw new Error(`Worktree already exists: ${wtPath}`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const args = ['worktree', 'add', '-b', branchName, wtPath];
  if (baseBranch) {
    const cleanBase = validateName(baseBranch, 'base branch');
    args.push(cleanBase);
  }
  const res = runGit(args, repoPath);
  if (!res.ok) {
    throw new Error(res.stderr || 'Failed to create git worktree.');
  }
  return { repo: safeRepo, agent: safeAgent, branch: branchName, path: wtPath };
}

export async function removeAgentWorktree({ projectsDir, worktreeRoot = defaultWorktreeRoot(), repoName, worktreePath }) {
  const safeRepo = validateName(repoName, 'repository');
  const repoPath = resolve(projectsDir, safeRepo);
  const target = resolve(worktreePath || '');
  const rel = relative(resolve(worktreeRoot), target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Only managed agent worktrees inside worktreeRoot can be removed.');
  }
  const res = runGit(['worktree', 'remove', '--force', target], repoPath);
  if (!res.ok) throw new Error(res.stderr || 'Failed to remove worktree.');
  return { ok: true, removed: target };
}

export function buildLaunchCommand({ worktreePath, agent, threadPath = '' }) {
  const safeAgent = validateAgent(agent);
  const prompt = threadPath
    ? `Read AGENTS.md and continue thread ${threadPath}.`
    : 'Read AGENTS.md and inspect the current worktree status.';
  const cdCmd = `cd "${worktreePath}"`;
  if (safeAgent === 'claude') return `${cdCmd} && claude "${prompt}"`;
  if (safeAgent === 'codex') return `${cdCmd} && codex "${prompt}"`;
  if (safeAgent === 'agy') return `${cdCmd} && agy`;
  return `${cdCmd} && gemini`;
}

function isAllowedInspectPath(targetPath, projectsDir, worktreeRoot) {
  const target = resolve(targetPath || '');
  for (const base of [projectsDir, worktreeRoot].filter(Boolean)) {
    const rel = relative(resolve(base), target);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return target;
  }
  throw new Error('Path is outside allowed project and worktree roots.');
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limitBytes) { rejectBody(new Error('Body too large.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { rejectBody(new Error('Invalid JSON payload.')); }
    });
    req.on('error', rejectBody);
  });
}

export function startAgentsServer({
  vaultRoot = process.cwd(),
  htmlPath,
  threadsDir = '_sync/threads',
  projectsDir = '',
  worktreeRoot = defaultWorktreeRoot(),
  port = Number(process.env.PORT || 4189)
} = {}) {
  const resolvedVault = resolve(vaultRoot);
  const resolvedHtml = resolve(htmlPath || join(resolvedVault, '_system/agents/agents.html'));
  const resolvedProjects = projectsDir ? resolve(projectsDir) : '';
  const resolvedWtRoot = resolve(worktreeRoot);

  const server = createServer(async (req, res) => {
    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };

    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/agents.html')) {
        const html = await fs.readFile(resolvedHtml, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/info') {
        sendJson(200, {
          mode: 'local-vault',
          vaultName: basename(resolvedVault),
          threadsDir,
          projectsDir: resolvedProjects,
          worktreeRoot: resolvedWtRoot,
          platform: process.platform
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/threads') {
        const items = await listThreads(resolvedVault, threadsDir);
        sendJson(200, { items });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/repos') {
        const items = await listGitRepos(resolvedProjects);
        sendJson(200, { items });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/diff') {
        const target = isAllowedInspectPath(url.searchParams.get('path'), resolvedProjects, resolvedWtRoot);
        const status = runGit(['status', '--short'], target);
        const diff = runGit(['diff', '--no-color'], target);
        const diffText = diff.stdout.length > 150000 ? `${diff.stdout.slice(0, 150000)}\n... [truncated]` : diff.stdout;
        sendJson(200, { path: target, status: status.stdout, diff: diffText });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktree/create') {
        if (!resolvedProjects) throw new Error('No projects directory configured.');
        const body = await readJsonBody(req);
        const created = await createAgentWorktree({
          projectsDir: resolvedProjects,
          worktreeRoot: resolvedWtRoot,
          repoName: body.repo,
          agent: body.agent,
          task: body.task,
          baseBranch: body.baseBranch || ''
        });
        const command = buildLaunchCommand({ worktreePath: created.path, agent: created.agent, threadPath: body.threadPath || '' });
        sendJson(201, { ok: true, ...created, command });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/worktree/remove') {
        if (!resolvedProjects) throw new Error('No projects directory configured.');
        const body = await readJsonBody(req);
        const result = await removeAgentWorktree({
          projectsDir: resolvedProjects,
          worktreeRoot: resolvedWtRoot,
          repoName: body.repo,
          worktreePath: body.worktreePath
        });
        sendJson(200, result);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/launch') {
        const body = await readJsonBody(req);
        const target = isAllowedInspectPath(body.worktreePath, resolvedProjects, resolvedWtRoot);
        const safeAgent = validateAgent(body.agent);
        const command = buildLaunchCommand({ worktreePath: target, agent: safeAgent, threadPath: body.threadPath || '' });
        let launched = false;
        if (process.platform === 'win32') {
          const child = spawn('cmd.exe', ['/c', 'start', '""', 'powershell.exe', '-NoExit', '-Command', `Set-Location -LiteralPath '${target.replaceAll("'", "''")}'`], {
            detached: true,
            stdio: 'ignore',
            shell: false
          });
          child.unref();
          launched = true;
        }
        sendJson(200, { ok: true, launched, command });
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
