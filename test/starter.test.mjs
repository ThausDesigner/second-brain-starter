import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { scaffold, profiles, modes } from '../lib/template.mjs';
import { collectSnapshot, backup, restore, safePath, validateRepo, assertPrivateRepository, updateFromSite } from '../lib/runtime.mjs';
import { slugify, buildMeetingMarkdown, saveMeetingNote, startMeetingsServer } from '../lib/meetings.mjs';
import { slugifyTask, createAgentWorktree, removeAgentWorktree, listGitRepos, listThreads, startAgentsServer } from '../lib/agents.mjs';

const temp = await fs.mkdtemp(join(tmpdir(), 'second-brain-tests-'));
process.env.SECOND_BRAIN_BACKUP_ROOT = join(temp, 'local-backups');
test.after(async () => { await fs.rm(temp, { recursive: true, force: true }); });

test('all six profiles generate English files and independent identities without personal history', async () => {
  const ids = new Set();
  for (const profile of Object.keys(profiles)) {
    const destination = join(temp, profile);
    await scaffold(destination, { profile, name: 'Example User', focus: 'Finish one meaningful project' });
    const config = JSON.parse(await fs.readFile(join(destination, 'brain.config.json')));
    assert.equal(config.profile, profile);
    assert.equal(config.language, 'en');
    assert.equal(config.githubRepo, null);
    ids.add(config.id);
    assert.match(await fs.readFile(join(destination, '_knowledge/about-me.md'), 'utf8'), /Example User/);
    assert.match(await fs.readFile(join(destination, '_knowledge/goals.md'), 'utf8'), /Finish one meaningful project/);
    assert.match(await fs.readFile(join(destination, 'AGENTS.md'), 'utf8'), /fully customizable/);
    assert.equal((await fs.readdir(join(destination, '_system/workflows'))).length, 9);
    assert.equal((await fs.readdir(join(destination, '_templates'))).length, 7);
    assert.deepEqual((await fs.readdir(join(destination, '_sync/threads'))).sort(), ['README.md', 'completed'].sort());
    const names = (await collectSnapshot(destination)).map(file => file.path);
    assert.ok(names.includes('index.html'));
    assert.ok(names.includes('_system/scripts/runtime.mjs'));
    assert.ok(names.includes('_system/meetings/meetings.html'));
    assert.ok(names.includes('_system/agents/agents.html'));
    assert.ok(names.includes('_meetings/README.md'));
    assert.ok(!names.some(name => name.startsWith('.obsidian/')));
    await assert.rejects(fs.access(join(destination, '.obsidian')));
  }
  assert.equal(ids.size, 6);
});

test('generation refuses nonempty destinations and preserves their contents', async () => {
  const destination = join(temp, 'existing');
  await fs.mkdir(destination);
  await fs.writeFile(join(destination, 'important.md'), 'keep this');
  await assert.rejects(scaffold(destination), /new or empty/);
  assert.equal(await fs.readFile(join(destination, 'important.md'), 'utf8'), 'keep this');
  assert.deepEqual(await fs.readdir(destination), ['important.md']);
});

test('CLI rejects invalid profile before generating files', () => {
  const destination = join(temp, 'invalid-profile');
  const result = spawnSync(process.execPath, ['bin/create-second-brain.mjs', destination, '--yes', '--profile', 'invalid'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown profile/);
});

test('CLI supports a path with spaces, prints real doctor results and works without installations', async () => {
  const destination = join(temp, 'A new brain');
  const result = spawnSync(process.execPath, ['bin/create-second-brain.mjs', destination, '--yes', '--profile', 'custom', '--name', 'Test Person'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Vault: OK/);
  assert.equal(JSON.parse(await fs.readFile(join(destination, 'brain.config.json'))).profile, 'custom');
  const helper = spawnSync(process.execPath, ['_system/scripts/brain.mjs', 'doctor'], { cwd: destination, encoding: 'utf8' });
  assert.equal(helper.status, 0, helper.stderr);
  assert.match(helper.stdout, /verify manually/);
});

test('snapshot excludes media, code folders, hidden config and credential-like files', async () => {
  const destination = join(temp, 'allowlist');
  await scaffold(destination);
  await fs.mkdir(join(destination, 'Projects/source'), { recursive: true });
  await fs.writeFile(join(destination, 'Projects/source/private.md'), 'not a note');
  await fs.writeFile(join(destination, '_knowledge/credentials.json'), '{"demo":true}');
  await fs.writeFile(join(destination, '_knowledge/photo.png'), 'not a real png');
  await fs.writeFile(join(destination, '.env'), 'not a real env');
  const files = (await collectSnapshot(destination)).map(file => file.path);
  assert.ok(!files.some(file => /Projects|credentials|\.png|\.env|\.obsidian/.test(file)));
});

test('snapshot stops for likely secrets and unresolved conflict copies', async () => {
  const destination = join(temp, 'sensitive');
  await scaffold(destination);
  const note = join(destination, '_knowledge/draft.md');
  // Construct a synthetic token at runtime; no real credential is used.
  await fs.writeFile(note, ['ghp', 'X'.repeat(40)].join('_'));
  await assert.rejects(collectSnapshot(destination), /Possible secret/);
  await fs.writeFile(note, 'safe note');
  await fs.writeFile(join(destination, '_knowledge/draft (conflict).md'), 'conflict copy');
  await assert.rejects(collectSnapshot(destination), /Resolve sync conflicts/);
});

test('local Git snapshots restore exact current notes, preserve history and resist vault mixing', async () => {
  const destination = join(temp, 'roundtrip');
  await scaffold(destination, { name: 'Round Trip' });
  const snapshot = await backup({ vault: destination, repo: 'example/roundtrip', localOnly: true });
  assert.ok(!snapshot.startsWith(destination));
  const savedFile = join(destination, '_knowledge/context.md');
  await fs.writeFile(savedFile, 'A real update\n');
  await backup({ vault: destination, repo: 'example/roundtrip', localOnly: true });
  const restored = join(temp, 'restored');
  await restore({ destination: restored, source: snapshot });
  assert.equal(await fs.readFile(join(restored, '_knowledge/context.md'), 'utf8'), 'A real update\n');
  assert.equal(JSON.parse(await fs.readFile(join(restored, 'brain.config.json'))).id, JSON.parse(await fs.readFile(join(destination, 'brain.config.json'))).id);
  // A deleted note is removed from the current manifest, while its Git history remains.
  await fs.unlink(savedFile);
  await backup({ vault: destination, repo: 'example/roundtrip', localOnly: true });
  const restoredLatest = join(temp, 'restored-latest');
  await restore({ destination: restoredLatest, source: snapshot });
  await assert.rejects(fs.access(join(restoredLatest, '_knowledge/context.md')));
  const other = join(temp, 'other-brain');
  await scaffold(other);
  await assert.rejects(backup({ vault: other, repo: 'example/roundtrip', localOnly: true }), /another vault/);
  await assert.rejects(restore({ destination: restored, source: snapshot }), /new or empty/);
});

test('restore validates all hashes before writing a destination', async () => {
  const destination = join(temp, 'integrity');
  await scaffold(destination);
  const snapshot = await backup({ vault: destination, repo: 'example/integrity', localOnly: true });
  await fs.appendFile(join(snapshot, '_knowledge/goals.md'), '\nmodified after snapshot');
  const restored = join(temp, 'damaged-restore');
  await assert.rejects(restore({ destination: restored, source: snapshot }), /integrity/);
  await assert.rejects(fs.access(restored));
});

test('paths and repository identifiers reject traversal, credential URLs and option injection', () => {
  for (const value of ['../escape', '/absolute', '.', '..']) assert.throws(() => safePath(resolve(temp), value), /Unsafe/);
  for (const value of ['https://user:token@github.com/a/b', '--public', '../a', 'a/b.git', 'a/b/c']) assert.throws(() => validateRepo(value), /OWNER\/REPO/);
  assert.equal(validateRepo('someone/my-second-brain'), 'someone/my-second-brain');
});

test('personal backups reject public repositories, forks and archived destinations', () => {
  assert.throws(() => assertPrivateRepository({ private: false, fork: false }), /PRIVATE/);
  assert.throws(() => assertPrivateRepository({ private: true, fork: true }), /PRIVATE/);
  assert.throws(() => assertPrivateRepository({ private: true, fork: false, archived: true }), /archived/);
  assert.doesNotThrow(() => assertPrivateRepository({ private: true, fork: false, archived: false }));
});

test('meeting module saves clean Markdown notes, avoids overwrites and rejects secrets or traversal', async () => {
  const destination = join(temp, 'meetings-vault');
  await scaffold(destination, { profile: 'professional' });
  assert.equal(slugify('Reunião Estratégica: Q4!'), 'reuniao-estrategica-q4');
  const md = buildMeetingMarkdown({ title: 'Discovery Call', date: '2026-11-24', provider: 'gemini/gemini-2.5-flash', summary: 'Aligned scope.' });
  assert.match(md, /tags: \[meeting\]/);
  const first = await saveMeetingNote({ vaultRoot: destination, title: 'Discovery Call', date: '2026-11-24', content: md });
  const second = await saveMeetingNote({ vaultRoot: destination, title: 'Discovery Call', date: '2026-11-24', content: md });
  assert.equal(first.relativePath, '_meetings/2026-11-24-discovery-call.md');
  assert.equal(second.relativePath, '_meetings/2026-11-24-discovery-call-2.md');
  await assert.rejects(saveMeetingNote({ vaultRoot: destination, targetDir: '../escape', title: 'Bad', content: md }), /Invalid|escapes/);
  const leaked = ['AIza', 'A'.repeat(35)].join('');
  await assert.rejects(saveMeetingNote({ vaultRoot: destination, title: 'Secret', content: leaked }), /API key|secret/i);

  const running = await startMeetingsServer({
    vaultRoot: destination,
    htmlPath: join(destination, '_system/meetings/meetings.html'),
    port: 0
  });
  try {
    const infoRes = await fetch(`${running.url}/api/info`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.mode, 'local-vault');
    assert.equal(info.targetDir, '_meetings');
    const saveRes = await fetch(`${running.url}/api/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Server Save', date: '2026-11-24', content: md })
    });
    assert.equal(saveRes.status, 201);
    const saved = await saveRes.json();
    assert.equal(saved.relativePath, '_meetings/2026-11-24-server-save.md');
  } finally {
    running.server.close();
  }
});

test('agents module manages isolated Git worktrees, lists vault threads and blocks unsafe paths', async () => {
  const destination = join(temp, 'agents-vault');
  const projectsDir = join(temp, 'agents-projects');
  const worktreeRoot = join(temp, 'agents-worktrees');
  await scaffold(destination, { profile: 'professional' });
  await fs.writeFile(join(destination, '_sync/threads/demo-thread.md'), '---\nstatus: active\nin_use_by: claude\nupdated: 2026-11-24\n---\n\n# Demo Thread\n');
  const repoDir = join(projectsDir, 'demo-app');
  await fs.mkdir(repoDir, { recursive: true });
  spawnSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await fs.writeFile(join(repoDir, 'README.md'), '# Demo\n');
  spawnSync('git', ['add', 'README.md'], { cwd: repoDir });
  spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'init'], { cwd: repoDir });

  assert.equal(slugifyTask('Fix Login Flow!'), 'fix-login-flow');
  const threads = await listThreads(destination, '_sync/threads');
  assert.equal(threads.length, 1);
  assert.equal(threads[0].owner, 'claude');

  const created = await createAgentWorktree({ projectsDir, worktreeRoot, repoName: 'demo-app', agent: 'codex', task: 'Fix Login' });
  assert.equal(created.branch, 'agent/codex-fix-login');
  const repos = await listGitRepos(projectsDir);
  assert.equal(repos.length, 1);
  assert.ok(repos[0].worktrees.length >= 2);

  await assert.rejects(removeAgentWorktree({ projectsDir, worktreeRoot, repoName: 'demo-app', worktreePath: repoDir }), /worktreeRoot/);
  await removeAgentWorktree({ projectsDir, worktreeRoot, repoName: 'demo-app', worktreePath: created.path });

  const srv = await startAgentsServer({
    vaultRoot: destination,
    htmlPath: join(destination, '_system/agents/agents.html'),
    threadsDir: '_sync/threads',
    projectsDir,
    worktreeRoot,
    port: 0
  });
  try {
    const info = await (await fetch(`${srv.url}/api/info`)).json();
    assert.equal(info.mode, 'local-vault');
    const apiThreads = await (await fetch(`${srv.url}/api/threads`)).json();
    assert.equal(apiThreads.items.length, 1);
  } finally {
    srv.server.close();
  }
});

test('updateFromSite verifies SHA-256, updates system files and preserves personal notes', async () => {
  const pkgRun = spawnSync(process.execPath, ['scripts/package.mjs'], { encoding: 'utf8' });
  assert.equal(pkgRun.status, 0, pkgRun.stderr);

  const distDir = resolve('dist');
  const server = createServer(async (req, res) => {
    const file = req.url === '/release.json' ? 'release.json' : req.url === '/second-brain-starter.zip' ? 'second-brain-starter.zip' : null;
    if (!file) { res.writeHead(404).end(); return; }
    res.writeHead(200).end(await fs.readFile(join(distDir, file)));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  try {
    const vault = join(temp, 'update-vault');
    await scaffold(vault, { name: 'Original Owner', profile: 'business' });
    await fs.writeFile(join(vault, '_knowledge/about-me.md'), '# My private bio\nKeep me intact.\n');
    await fs.writeFile(join(vault, 'AGENTS.md'), '# Custom rules\nDo not overwrite.\n');
    await fs.unlink(join(vault, '_system/agents/agents.html'));
    await fs.unlink(join(vault, '_templates/meeting.md'));
    await fs.writeFile(join(vault, 'index.html'), '<!-- outdated -->');

    const dry = await updateFromSite({ vault, siteUrl: url, dryRun: true });
    assert.ok(dry.updated.includes('index.html'));
    assert.ok(dry.updated.includes('_system/agents/agents.html'));
    assert.ok(dry.added.includes('_templates/meeting.md'));
    assert.equal(await fs.readFile(join(vault, 'index.html'), 'utf8'), '<!-- outdated -->');

    const applied = await updateFromSite({ vault, siteUrl: url, dryRun: false });
    assert.equal(applied.version, '1.4.0');
    assert.match(await fs.readFile(join(vault, '_system/agents/agents.html'), 'utf8'), /Second Brain Agents/);
    assert.match(await fs.readFile(join(vault, '_templates/meeting.md'), 'utf8'), /## Summary/);
    assert.equal(await fs.readFile(join(vault, '_knowledge/about-me.md'), 'utf8'), '# My private bio\nKeep me intact.\n');
    assert.equal(await fs.readFile(join(vault, 'AGENTS.md'), 'utf8'), '# Custom rules\nDo not overwrite.\n');
  } finally {
    server.close();
  }
});

test('operating modes (local, local-ephemeral, remote) configure AGENTS.md, brain.config.json and silent auto-sync scripts', async () => {
  for (const mode of Object.keys(modes)) {
    const destination = join(temp, `mode-${mode}`);
    await scaffold(destination, { profile: 'custom', mode, name: 'Mode Tester' });
    const config = JSON.parse(await fs.readFile(join(destination, 'brain.config.json'), 'utf8'));
    assert.equal(config.mode, mode);
    const agentsMd = await fs.readFile(join(destination, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, new RegExp(`Operating mode: .*\\(\`${mode}\`\\)`));
    await fs.access(join(destination, '_system/scripts/auto-sync-brain.ps1'));
    await fs.access(join(destination, '_system/scripts/auto-sync-brain.vbs'));
    await fs.access(join(destination, '_system/scripts/install-auto-sync.ps1'));
  }
  const invalidResult = spawnSync(process.execPath, ['bin/create-second-brain.mjs', join(temp, 'invalid-mode'), '--yes', '--mode', 'invalid'], { encoding: 'utf8' });
  assert.equal(invalidResult.status, 1);
  assert.match(invalidResult.stderr, /Unknown mode/);
});
