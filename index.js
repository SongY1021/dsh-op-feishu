// Feishu CLI for DSH.
//
// Installs the official `lark-cli` binary for the current platform, registers the
// user's Feishu account with `ctx.cliAccounts` (state, sign-in, and the Plugins
// page controls), and exposes three read-only tools that talk to Feishu group
// chats so a model can reconstruct an event timeline.
//
// Only Node built-ins are imported, so the bundle needs no dependencies.

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';

/* ------------------------------------------------------------------ paths */

const IS_WINDOWS = process.platform === 'win32';
const EXECUTABLE_NAME = IS_WINDOWS ? 'lark-cli.exe' : 'lark-cli';

const PLATFORM = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
const ARCH = { x64: 'amd64', arm64: 'arm64', riscv64: 'riscv64' }[process.arch];

const CLI_VERSION = process.env.DSH_FEISHU_CLI_VERSION ?? '1.0.100';
const DATA_DIR = process.env.DSH_FEISHU_CLI_DIR ?? join(homedir(), '.dsh-feishu-cli');
const BIN_DIR = join(DATA_DIR, 'bin');
const EXECUTABLE = join(BIN_DIR, EXECUTABLE_NAME);

const MIRROR = `https://registry.npmmirror.com/-/binary/lark-cli/v${CLI_VERSION}/`;
const ARCHIVE = `lark-cli-${CLI_VERSION}-${PLATFORM}-${ARCH}${PLATFORM === 'windows' ? '.zip' : '.tar.gz'}`;
const ARCHIVE_URLS = [
  MIRROR + ARCHIVE,
  `https://github.com/larksuite/cli/releases/download/v${CLI_VERSION}/${ARCHIVE}`,
];

/**
 * Scopes requested when signing in.
 *
 * Every scope in this list must also be enabled for the app in the Feishu developer console,
 * so the default covers only what this plugin's tools call: reading a chat's messages as the
 * signed-in user, searching messages, and writing the resulting timeline into a document.
 * Requesting whole domains pulls in about ninety scopes, most of which the plugin never calls.
 */
const DEFAULT_SCOPES = [
  'offline_access',                     // refresh tokens, so a restart does not need a new sign-in
  'im:chat:read',                        // list and search the user's chats
  'im:message:readonly',                 // read one chat's messages
  'im:message.group_msg:get_as_user',    // group messages as the user, which is how a group is read
  'search:message',                      // feishu_message_search
  'docx:document:create',                // feishu_doc_write, creating a document
  'docx:document:readonly',              // locating the insertion point when appending
  'docx:document:write_only',            // feishu_doc_write, appending to a document
];

/**
 * Scopes the Base and task tools need, left out of the default so a timeline session asks for
 * nothing it will not use. Add them through `DSH_FEISHU_SCOPES` once the app has them enabled.
 */
const OPTIONAL_WRITE_SCOPES = ['base:record:create', 'task:task:write'];

/**
 * The `auth login` arguments that request authorization.
 *
 * `DSH_FEISHU_SCOPES` replaces the scope list; `DSH_FEISHU_DOMAINS` asks for whole domains
 * instead, which the CLI expands to every scope it knows for them.
 */
function loginArgs() {
  const domains = process.env.DSH_FEISHU_DOMAINS;
  if (typeof domains === 'string' && domains.trim() !== '') {
    return ['--domain', domains.trim()];
  }
  const scopes = process.env.DSH_FEISHU_SCOPES;
  const list = typeof scopes === 'string' && scopes.trim() !== ''
    ? scopes.trim()
    : DEFAULT_SCOPES.join(',');
  return ['--scope', list];
}

/** Hosts `control.offer()` accepts an authorization link for. Subdomains also match. */
const AUTHORIZATION_HOSTS = ['feishu.cn', 'larksuite.com', 'larkoffice.com'];

/* ------------------------------------------------------------- child procs */

function execCapture(argv, { signal, timeoutMs = 120_000, cwd, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      argv[0],
      argv.slice(1),
      {
        cwd: cwd ?? tmpdir(),
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        timeout: timeoutMs,
        signal,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const exitCode = typeof error?.code === 'number' ? error.code : error ? null : 0;
        resolve({ exitCode, stdout: stdout ?? '', stderr: stderr ?? '', error });
      },
    );
    // Always close stdin: `--content -` reads it, and a command that ignores it must not wait.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

/* -------------------------------------------------------------- downloads */

function timeoutSignal(signal, ms) {
  const timer = AbortSignal.timeout(ms);
  return signal === undefined ? timer : AbortSignal.any([signal, timer]);
}

const DOWNLOAD_TIMEOUT_MS = 900_000;

let curlPath;

/** Finds a `curl` on PATH once; it handles proxies and IPv6 fallback better than fetch. */
async function findCurl(signal) {
  if (curlPath !== undefined) return curlPath;
  for (const candidate of IS_WINDOWS ? ['curl.exe', 'curl'] : ['curl']) {
    const probe = await execCapture([candidate, '--version'], { signal, timeoutMs: 15_000 });
    if (probe.exitCode === 0) {
      curlPath = candidate;
      return curlPath;
    }
  }
  curlPath = null;
  return curlPath;
}

/** Streams one URL to a file, preferring curl and falling back to fetch. */
async function downloadTo(url, destination, signal) {
  const curl = await findCurl(signal);
  if (curl !== null) {
    const result = await execCapture(
      [curl, '--fail', '--silent', '--show-error', '--location', '--retry', '2',
        '--connect-timeout', '20', '--max-time', '900', '--output', destination, url],
      { signal, timeoutMs: DOWNLOAD_TIMEOUT_MS + 60_000 },
    );
    if (result.exitCode === 0 && existsSync(destination)) return;
    await rm(destination, { force: true });
  }
  const response = await fetch(url, { redirect: 'follow', signal: timeoutSignal(signal, DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  await writeFile(destination, Buffer.from(await response.arrayBuffer()));
}

function checksumFor(text, fileName) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const at = trimmed.indexOf('  ');
    if (at === -1) continue;
    const hash = trimmed.slice(0, at).trim();
    const name = trimmed.slice(at + 2).trim();
    if (name === fileName) return hash.toLowerCase();
  }
  return undefined;
}

/** Extracts one file from a ZIP central directory without external tools. */
function readZipEntry(buffer, wanted) {
  let end = -1;
  const floor = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= floor; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end === -1) throw new Error('zip: central directory not found');

  const entries = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < entries; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('zip: bad central directory entry');
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    if (name === wanted || name.endsWith(`/${wanted}`)) {
      if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('zip: bad local header');
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const payload = buffer.subarray(start, start + compressedSize);
      if (method === 0) return Buffer.from(payload);
      if (method === 8) return inflateRawSync(payload);
      throw new Error(`zip: unsupported compression method ${method}`);
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return undefined;
}

/** Extracts one file from an uncompressed tar stream. */
function readTarEntry(buffer, wanted) {
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header[0] === 0) break;
    const name = header.toString('utf8', 0, 100).replace(/\0[\s\S]*$/, '').trim();
    const size = Number.parseInt(header.toString('utf8', 124, 136).replace(/\0[\s\S]*$/, '').trim(), 8) || 0;
    if (name === wanted || name.endsWith(`/${wanted}`)) {
      return Buffer.from(buffer.subarray(offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

async function installCli(signal) {
  if (PLATFORM === undefined || ARCH === undefined) {
    throw new Error(`unsupported platform ${process.platform}-${process.arch}`);
  }

  const scratch = join(tmpdir(), `dsh-feishu-cli-${process.pid}-${Date.now()}`);
  await mkdir(scratch, { recursive: true });
  try {
    const checksumsPath = join(scratch, 'checksums.txt');
    await downloadTo(MIRROR + 'checksums.txt', checksumsPath, signal);
    const expected = checksumFor(await readFile(checksumsPath, 'utf8'), ARCHIVE);
    if (expected === undefined) throw new Error(`no checksum published for ${ARCHIVE}`);

    const archivePath = join(scratch, ARCHIVE);
    let failure;
    let downloaded = false;
    for (const url of ARCHIVE_URLS) {
      try {
        await downloadTo(url, archivePath, signal);
        downloaded = true;
        break;
      } catch (error) {
        failure = error;
      }
    }
    if (!downloaded) throw failure ?? new Error(`could not download ${ARCHIVE}`);

    const archive = await readFile(archivePath);
    const actual = createHash('sha256').update(archive).digest('hex');
    if (actual !== expected) {
      throw new Error(`checksum mismatch for ${ARCHIVE}: expected ${expected}, got ${actual}`);
    }

    const binary =
      ARCHIVE.endsWith('.zip')
        ? readZipEntry(archive, EXECUTABLE_NAME)
        : readTarEntry(gunzipSync(archive), EXECUTABLE_NAME);
    if (binary === undefined || binary.length === 0) {
      throw new Error(`${ARCHIVE} did not contain ${EXECUTABLE_NAME}`);
    }

    await mkdir(BIN_DIR, { recursive: true });
    await rm(EXECUTABLE, { force: true });
    await writeFile(EXECUTABLE, binary);
    if (!IS_WINDOWS) await chmod(EXECUTABLE, 0o755);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------- CLI helpers */

function parseJson(text) {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) return undefined;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}

/** Runs lark-cli outside the CLI-account executor, for tool calls. */
async function runCli(args, { signal, timeoutMs, input } = {}) {
  if (!existsSync(EXECUTABLE)) {
    throw new Error(
      'lark-cli is not installed yet. Open Settings > Plugins, find Feishu CLI, and click "Install CLI" on its account.',
    );
  }
  const result = await execCapture([EXECUTABLE, ...args], { signal, timeoutMs, input });
  if (result.exitCode !== 0) {
    const detail = parseCliJson(result);
    const hint = detail?.error?.hint ?? detail?.error?.message;
    const tail = (result.stderr || result.stdout || '').trim().split('\n').slice(-6).join('\n');
    throw new Error(`lark-cli ${args.slice(0, 2).join(' ')} failed (exit ${result.exitCode})${hint ? `: ${hint}` : ''}${tail ? `\n${tail}` : ''}`);
  }
  return result.stdout;
}

/** Bounded text for a failed projection, so the model can still read something. */
function excerpt(text, limit = 4000) {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}\n…[truncated]`;
}

/** The first https link in CLI output, which is how a created document comes back. */
function firstUrl(text) {
  const match = /https:\/\/[^\s"'<>)\]]+/.exec(text);
  return match === null ? undefined : match[0];
}

/* --------------------------------------------------------- setup without UI */

/**
 * Reads the JSON a command printed, from stdout or stderr.
 *
 * lark-cli writes its `--json` error payload to stderr on Windows, so parsing stdout alone
 * silently turned every failure into "not signed in".
 */
function parseCliJson(result) {
  return parseJson(result?.stdout ?? '') ?? parseJson(result?.stderr ?? '');
}

/** The `error` object lark-cli prints, when it printed one. */
function cliError(result) {
  return parseCliJson(result)?.error;
}

/**
 * Maps `lark-cli auth status --json` to one account state.
 *
 * The payload has two shapes: a configured CLI answers with `identities`, while an
 * unconfigured one answers `{ ok: false, error }`. A ready bot identity alone is not a
 * sign-in, because these tools read with the user's own identity.
 */
function readStatus(result) {
  const parsed = parseCliJson(result);
  const error = parsed?.error;
  if (error !== undefined) {
    return error.subtype === 'not_configured'
      ? { state: 'not-configured', detail: error.hint ?? error.message }
      : { state: 'signed-out', detail: error.hint ?? error.message };
  }

  const identities = parsed?.identities;
  if (identities !== undefined) {
    const user = identities.user;
    const ready = user?.status === 'ready' || user?.available === true;
    if (ready) {
      const who = user.name ?? user.user_name ?? user.userName ?? user.open_id;
      return { state: 'signed-in', who: typeof who === 'string' && who !== '' ? who : undefined };
    }
    return {
      state: 'signed-out',
      detail: user?.message ?? parsed?.note ?? 'No user identity: run lark-cli auth login.',
    };
  }

  // Neither shape: fall back to the exit code, which is 3 for "not configured".
  return result?.exitCode === 3
    ? { state: 'not-configured', detail: excerpt(result.stderr || result.stdout, 400) }
    : { state: 'unknown', detail: excerpt(result.stdout + result.stderr, 400) };
}

/** Parses `lark-cli auth status --json` into a small state. */
async function authState(signal) {
  if (!existsSync(EXECUTABLE)) return { state: 'not-installed' };
  const result = await execCapture([EXECUTABLE, 'auth', 'status', '--json'], { signal, timeoutMs: 60_000 });
  return readStatus(result);
}

/**
 * A browser step that outlives one tool call: `config init --new` and `auth login`
 * both block until the user finishes, so the tool returns the URL and a later call
 * reads the outcome.
 */
const browserSteps = { configure: undefined, login: undefined };

/** Every child a browser step started and has not exited, so unload can stop them. */
const liveChildren = new Set();

function startBrowserStep(argv) {
  const child = spawn(EXECUTABLE, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const record = { child, url: undefined, output: '', exited: false, exitCode: null };
  liveChildren.add(child);
  const absorb = (chunk) => {
    const text = String(chunk);
    record.output += text;
    const found = /https:\/\/[^\s"'<>]+/.exec(text);
    if (found !== null && record.url === undefined) record.url = found[0].replace(/[),.;]+$/, '');
  };
  child.stdout?.on('data', absorb);
  child.stderr?.on('data', absorb);
  child.on('exit', (code) => {
    record.exited = true;
    record.exitCode = code;
    liveChildren.delete(child);
  });
  return record;
}

/**
 * Stops every browser step still running and forgets its state.
 *
 * A `config init --new` or `auth login` waits in the browser for up to ten minutes, so without
 * this a disabled or removed plugin would leave those children running on the machine.
 */
function stopBrowserSteps() {
  const stopped = [];
  for (const [kind, record] of Object.entries(browserSteps)) {
    if (record === undefined) continue;
    browserSteps[kind] = undefined;
    if (!record.exited) stopped.push(kind);
  }
  for (const child of liveChildren) child.kill();
  liveChildren.clear();
  return stopped;
}

function waitFor(predicate, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() - started >= timeoutMs) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

/** Collects the first array of objects that carry any of `keys`. */
function findRecords(value, keys, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    if (value.some((item) => item !== null && typeof item === 'object' && keys.some((key) => key in item))) {
      return value;
    }
    for (const item of value) {
      const found = findRecords(item, keys, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const item of Object.values(value)) {
    const found = findRecords(item, keys, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/* ------------------------------------------------------------------ account */

const ACCOUNT = {
  unchecked: { state: 'unchecked' },
  unavailable: { state: 'unavailable' },
  unconfigured: { state: 'unconfigured' },
  signedOut: { state: 'signedOut' },
  ready: (who) => ({ state: 'ready', who }),
};

/** The last failure the CLI-account runtime swallowed, shown on the account so it is diagnosable. */
let lastFailure;

const dictionaries = {
  en: {
    title: 'Feishu account',
    hint: 'The Feishu account lark-cli keeps on this machine. Installing the CLI, creating the Feishu app, and signing in each run from here.',
    activateTitle: 'Feishu CLI',
    activateBody: 'Installs lark-cli, initializes app credentials, and signs you in so DSH can read the group chats you can already see.',
    connect: 'Connect',
    install: 'Install CLI',
    configure: 'Initialize',
    login: 'Sign in',
    check: 'Check',
    retry: 'Retry',
    failed: 'The last attempt failed',
    connected: 'Signed in',
    connectedAs: 'Signed in as {who}',
    unconfigured: 'Not initialized yet',
    unconfiguredHint: 'Initializing opens a Feishu page in your browser to set up app credentials. It creates a new app by default; to use an existing one, run lark-cli config init --app-id <id> --app-secret-stdin first and this step will be skipped.',
    signedOut: 'Not signed in',
    signedOutHint: 'Signing in opens a Feishu page in your browser and authorizes the scopes as your own account.',
    unavailable: 'lark-cli not installed',
    unavailableHint: 'Install downloads lark-cli for this platform (about 50 MB) and verifies its published checksum. It takes a few minutes, so leave the page on this account until it finishes.',
    unchecked: 'Not checked yet',
  },
  zh: {
    title: '飞书账号',
    hint: 'lark-cli 在本机保管的飞书账号。安装 CLI、初始化应用凭证和登录都在这里完成。',
    activateTitle: '飞书 CLI',
    activateBody: '安装 lark-cli、初始化应用凭证并登录，让 DSH 读取你本来就能看到的群聊。',
    connect: '连接',
    install: '安装 CLI',
    configure: '初始化',
    login: '登录',
    check: '检查',
    retry: '重试',
    failed: '上一次操作失败',
    connected: '已登录',
    connectedAs: '已登录：{who}',
    unconfigured: '尚未初始化',
    unconfiguredHint: '初始化会在浏览器打开飞书页面配置应用凭证，默认新建一个应用；想复用已有应用，先执行 lark-cli config init --app-id <id> --app-secret-stdin，这一步会自动跳过。',
    signedOut: '尚未登录',
    signedOutHint: '登录会在浏览器打开飞书页面，并以你本人身份授权。',
    unavailable: 'lark-cli 未安装',
    unavailableHint: '「安装 CLI」会下载当前平台的 lark-cli（约 50 MB）并校验官方 SHA-256，需要几分钟，期间请不要关闭这个页面。',
    unchecked: '尚未检查',
  },
};

function offerLink(control, line) {
  const match = /https:\/\/[^\s"'<>]+/.exec(line);
  if (match === null) return;
  control.offer(match[0].replace(/[),.;]+$/, ''));
}

/* -------------------------------------------------------------------- tools */

function textResult(text) {
  return [{ type: 'text', text }];
}

const tools = [
  {
    name: 'feishu_chats',
    description:
      'Find Feishu groups the signed-in user belongs to, returning each group name with its chat_id. Use it to turn a group name into the chat_id that feishu_messages needs.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Group name keyword. Omit to list the groups the user is in, most recently active first.' },
        limit: { type: 'integer', description: 'Maximum groups to return, 1-50. Defaults to 20.' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 60_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
      const common = ['--format', 'json', '--page-size', String(limit)];
      const argsCli =
        typeof args.query === 'string' && args.query.trim() !== ''
          ? ['im', '+chat-search', '--query', args.query.trim(), ...common]
          : ['im', '+chat-list', ...common];
      const stdout = await runCli(argsCli, { signal: exec.signal });

      const parsed = parseJson(stdout);
      const records = parsed === undefined ? undefined : findRecords(parsed, ['chat_id', 'name']);
      if (records === undefined) return excerpt(stdout);

      const rows = records.slice(0, limit).map((item) => {
        const name = item.name ?? item.chat_name ?? item.title ?? '(unnamed)';
        const chatId = item.chat_id ?? item.chatId ?? item.id ?? '';
        const mode = item.chat_mode ?? item.chat_type;
        return `- ${name}  chat_id=${chatId}${mode === undefined ? '' : `  (${mode})`}`;
      });
      if (rows.length === 0) return `No Feishu groups matched${typeof args.query === 'string' ? ` "${args.query}"` : ''}.`;
      return `${rows.length} group(s):\n${rows.join('\n')}`;
    },
  },
  {
    name: 'feishu_messages',
    description:
      'Read a Feishu group chat in chronological order as compact Markdown, with sender and time on each message. This is the raw material for an event timeline: quote message times verbatim and attribute each step to its sender, and say so when the messages do not settle a question instead of inferring it.',
    parameters: {
      type: 'object',
      properties: {
        chat_id: { type: 'string', description: 'Group chat_id from feishu_chats, such as oc_xxxx.' },
        start: { type: 'string', description: 'Inclusive start, ISO 8601 with a timezone offset, such as 2026-03-24T00:00:00+08:00.' },
        end: { type: 'string', description: 'Inclusive end, ISO 8601 with a timezone offset.' },
        pages: { type: 'integer', description: 'Pages of 50 messages to fetch, 1-20. Defaults to 4; raise it only when the window is still cut off.' },
      },
      required: ['chat_id'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 180_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const pages = Math.min(Math.max(args.pages ?? 4, 1), 20);
      const argv = [
        'im', '+chat-messages-list',
        '--chat-id', args.chat_id,
        '--order', 'asc',
        '--concise',
        '--no-reactions',
        '--page-all',
        '--page-limit', String(pages),
        '--page-size', '50',
      ];
      if (typeof args.start === 'string' && args.start !== '') argv.push('--start', args.start);
      if (typeof args.end === 'string' && args.end !== '') argv.push('--end', args.end);
      const stdout = await runCli(argv, { signal: exec.signal, timeoutMs: 170_000 });
      const text = stdout.trim();
      return text === '' ? 'The chat has no messages in that window.' : excerpt(text, 60_000);
    },
  },
  {
    name: 'feishu_message_search',
    description:
      'Search messages across Feishu chats by keyword, sender, or time range, newest first. Use it when the incident group is unknown or the discussion spans several chats.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword to search for.' },
        chat_id: { type: 'string', description: 'Limit to one group chat_id.' },
        start: { type: 'string', description: 'Inclusive start, ISO 8601 with a timezone offset.' },
        end: { type: 'string', description: 'Inclusive end, ISO 8601 with a timezone offset.' },
        pages: { type: 'integer', description: 'Search pages of 20 results to fetch, 1-10. Defaults to 3.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 180_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const pages = Math.min(Math.max(args.pages ?? 3, 1), 10);
      const argv = [
        'im', '+messages-search',
        '--query', args.query,
        '--format', 'json',
        '--no-reactions',
        '--page-all',
        '--page-limit', String(pages),
        '--page-size', '20',
      ];
      if (typeof args.chat_id === 'string' && args.chat_id !== '') argv.push('--chat-id', args.chat_id);
      if (typeof args.start === 'string' && args.start !== '') argv.push('--start', args.start);
      if (typeof args.end === 'string' && args.end !== '') argv.push('--end', args.end);
      const stdout = await runCli(argv, { signal: exec.signal, timeoutMs: 170_000 });
      return excerpt(stdout, 60_000);
    },
  },
  {
    name: 'feishu_setup',
    description:
      'Set up the Feishu CLI when the Plugins page is not available: report the current state, download lark-cli, initialize app credentials, and sign in. A browser step returns an authorization URL to show the user; call the same action again after they finish it.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'install', 'configure', 'login'],
          description:
            'status reports what is ready; install downloads lark-cli; configure initializes app credentials and returns a URL; login authorizes the account and returns a URL or the outcome of the URL it returned before.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 900_000,
    async execute(args, exec) {
      if (args.action === 'install') {
        if (existsSync(EXECUTABLE)) return `lark-cli is already installed at ${EXECUTABLE}.`;
        await installCli(exec.signal);
        return `Installed lark-cli ${CLI_VERSION} at ${EXECUTABLE}.`;
      }

      if (args.action === 'status') {
        const state = await authState(exec.signal);
        if (state.state === 'not-installed') return 'lark-cli is not installed yet. Use action=install.';
        if (state.state === 'not-configured') return 'lark-cli is installed but its app credentials are not initialized yet. Use action=configure.';
        if (state.state === 'signed-in') return `Signed in to Feishu${state.who === undefined ? '' : ` as ${state.who}`}. feishu_chats, feishu_messages, and feishu_message_search are ready.`;
        if (state.state === 'signed-out') return 'lark-cli is installed and its app credentials are initialized, but nobody is signed in. Use action=login.';
        return `Could not read the Feishu account state: ${state.detail ?? 'unknown error'}`;
      }

      const kind = args.action === 'configure' ? 'configure' : 'login';
      const label = kind === 'configure' ? 'Feishu initialization' : 'Feishu sign-in';
      const step = browserSteps[kind];

      if (step !== undefined) {
        if (!step.exited) {
          await waitFor(() => step.exited || step.url !== undefined, 20_000);
        }
        if (step.exited) {
          browserSteps[kind] = undefined;
          if (step.exitCode === 0) {
            const state = await authState(exec.signal);
            return kind === 'configure'
              ? 'App credentials are initialized. Next: action=login to authorize your account.'
              : `Signed in${state.who === undefined ? '' : ` as ${state.who}`}. feishu_chats, feishu_messages, and feishu_message_search are ready.`;
          }
          return `${label} failed (exit ${step.exitCode}).\n${excerpt(step.output, 1500)}`;
        }
        if (step.url !== undefined) {
          return `${label} is waiting for you to finish in the browser. Open ${step.url} and complete it, then call action=${kind} again.`;
        }
        return `${label} is still starting; call action=${kind} again in a few seconds.`;
      }

      if (!existsSync(EXECUTABLE)) return 'lark-cli is not installed yet. Use action=install first.';

      if (kind === 'login') {
        const state = await authState(exec.signal);
        if (state.state === 'signed-in') return `Already signed in${state.who === undefined ? '' : ` as ${state.who}`}.`;
        if (state.state === 'not-configured') return 'App credentials are not initialized yet. Use action=configure first.';
      }

      const argv = kind === 'configure'
        ? ['config', 'init', '--new']
        : ['auth', 'login', ...loginArgs()];
      browserSteps[kind] = startBrowserStep(argv);
      await waitFor(() => browserSteps[kind].exited || browserSteps[kind].url !== undefined, 20_000);

      const started = browserSteps[kind];
      if (started.exited) {
        browserSteps[kind] = undefined;
        if (started.exitCode === 0) {
          return kind === 'configure'
            ? 'App credentials are initialized. Next: action=login to authorize your account.'
            : 'Signed in. feishu_chats, feishu_messages, and feishu_message_search are ready.';
        }
        return `${label} failed (exit ${started.exitCode}).\n${excerpt(started.output, 1500)}`;
      }
      return started.url === undefined
        ? `${label} started but printed no URL yet; call action=${kind} again in a few seconds.`
        : `Open ${started.url} in a browser to complete ${label}, then call action=${kind} again.`;
    },
  },
  {
    name: 'feishu_app_list',
    description:
      'List the Feishu apps lark-cli has configured on this machine, marking the active one and whether each has a signed-in user. Use it before feishu_app_use to learn the exact app name.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 120_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const stdout = await runCli(['profile', 'list'], { signal: exec.signal, timeoutMs: 60_000 });
      const apps = parseJson(stdout);
      if (!Array.isArray(apps)) return `Could not read the app list:\n${excerpt(stdout, 1200)}`;
      if (apps.length === 0) {
        return 'No Feishu app is configured yet. Initialize one with feishu_setup action=configure, or add an existing app with feishu_app_add.';
      }

      const active = apps.find((app) => app.active === true) ?? apps.find((app) => app.effective === true);
      const state = await authState(exec.signal);
      const signedIn = state.state === 'signed-in'
        ? `signed in${state.who === undefined ? '' : ` as ${state.who}`}`
        : state.state === 'not-configured'
          ? 'not initialized'
          : 'no user signed in';

      const rows = apps.map((app) => {
        const marks = [app.active === true ? 'active' : undefined, app.brand].filter(Boolean).join(', ');
        const user = typeof app.user === 'string' && app.user !== '' ? ` user=${app.user}` : '';
        const token = typeof app.tokenStatus === 'string' && app.tokenStatus !== '' ? ` token=${app.tokenStatus}` : '';
        return `- ${app.name ?? app.appId}  (${app.appId}${marks === '' ? '' : `, ${marks}`})${user}${token}`;
      });

      return [
        `${apps.length} app(s); active: ${active?.name ?? active?.appId ?? 'none'}`,
        rows.join('\n'),
        `Active app sign-in: ${signedIn}.`,
        'Switch with feishu_app_use.',
      ].join('\n');
    },
  },
  {
    name: 'feishu_app_use',
    description:
      'Switch lark-cli to another configured Feishu app. The change is machine-wide, so later calls and the Plugins page account use the new app. Passing "-" toggles back to the previous app.',
    parameters: {
      type: 'object',
      properties: {
        app: {
          type: 'string',
          description: 'Profile name or app ID from feishu_app_list, or "-" to toggle back to the previous app.',
        },
      },
      required: ['app'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const target = args.app.trim();
      if (target === '') throw new Error('feishu_app_use: app is empty.');
      await runCli(['profile', 'use', target], { signal: exec.signal, timeoutMs: 60_000 });

      const state = await authState(exec.signal);
      const status = state.state === 'not-configured'
        ? 'This app has no user signed in yet: call feishu_setup action=login.'
        : state.state === 'signed-in'
          ? `Signed in${state.who === undefined ? '' : ` as ${state.who}`}.`
          : 'No user signed in for this app yet: call feishu_setup action=login.';
      return `Switched to ${target}.\n${status}`;
    },
  },
  {
    name: 'feishu_app_add',
    description:
      'Add an existing Feishu app by App ID and App Secret, which is how you reuse a company-issued app instead of creating one. Both values are stored by lark-cli in ~/.lark-cli/config.json. The result is added as its own profile, so the current app keeps its sign-in. Use app_secret_env instead of app_secret to keep the secret out of the conversation log.',
    parameters: {
      type: 'object',
      properties: {
        app_id: { type: 'string', description: 'App ID from the Feishu developer console, such as cli_xxxxxxxx.' },
        name: {
          type: 'string',
          description: 'Profile name to store it under. Defaults to the app ID, which is what lark-cli itself uses.',
        },
        app_secret: {
          type: 'string',
          description: 'App Secret. It is recorded in this conversation; prefer app_secret_env when the secret is sensitive.',
        },
        app_secret_env: {
          type: 'string',
          description: 'Name of an environment variable that holds the App Secret. Takes precedence over app_secret and keeps the value out of the log.',
        },
        brand: {
          type: 'string',
          enum: ['feishu', 'lark'],
          description: 'Which platform the app belongs to. Defaults to feishu.',
        },
        use: {
          type: 'boolean',
          description: 'Switch to the new app right away. Defaults to false, which leaves the current app active.',
        },
      },
      required: ['app_id'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const appId = args.app_id.trim();
      if (appId === '') throw new Error('feishu_app_add: app_id is empty.');
      if (!/^cli_[A-Za-z0-9]+$/.test(appId)) {
        throw new Error(`feishu_app_add: "${appId}" does not look like a Feishu App ID (expected cli_...).`);
      }

      const envName = typeof args.app_secret_env === 'string' ? args.app_secret_env.trim() : '';
      const inline = typeof args.app_secret === 'string' ? args.app_secret : '';
      const secret = envName !== '' ? (process.env[envName] ?? '') : inline;
      if (secret === '') {
        throw new Error(
          envName !== ''
            ? `feishu_app_add: environment variable ${envName} is empty or not set.`
            : 'feishu_app_add: give app_secret, or app_secret_env naming an environment variable that holds it.',
        );
      }

      const name = typeof args.name === 'string' && args.name.trim() !== '' ? args.name.trim() : appId;
      const argv = ['profile', 'add', '--name', name, '--app-id', appId, '--app-secret-stdin'];
      if (args.brand === 'lark') argv.push('--brand', 'lark');
      if (args.use === true) argv.push('--use');
      await runCli(argv, { signal: exec.signal, timeoutMs: 60_000, input: secret });

      const where = envName !== '' ? `the value of ${envName}` : 'the secret you passed';
      return [
        `Added app ${appId} as profile "${name}" using ${where}.`,
        args.use === true
          ? 'It is now the active app. Next: feishu_setup action=login to authorize your account for it.'
          : 'The active app is unchanged. Switch with feishu_app_use, then sign in with feishu_setup action=login.',
      ].join('\n');
    },
  },
  {
    name: 'feishu_doc_write',
    description:
      'Write Markdown into Feishu: create a new document, or append to an existing one. Every call asks the user to confirm before anything is written.',
    parameters: {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'Document body as Markdown, such as a finished event timeline.' },
        title: { type: 'string', description: 'Title for a new document. Ignored when appending.' },
        document: {
          type: 'string',
          description: 'Existing document URL or token to append to. Omit to create a new document in the user\'s own space.',
        },
      },
      required: ['markdown'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 180_000,
    async execute(args, exec) {
      const document = typeof args.document === 'string' ? args.document.trim() : '';
      if (document !== '') {
        const stdout = await runCli(
          ['docs', '+update', '--doc', document, '--command', 'append', '--doc-format', 'markdown', '--content', '-'],
          { signal: exec.signal, timeoutMs: 170_000, input: args.markdown },
        );
        const url = firstUrl(stdout);
        return `Appended ${args.markdown.length} characters to ${url ?? document}.`;
      }

      const argv = ['docs', '+create', '--doc-format', 'markdown', '--content', '-'];
      if (typeof args.title === 'string' && args.title.trim() !== '') argv.push('--title', args.title.trim());
      const stdout = await runCli(argv, { signal: exec.signal, timeoutMs: 170_000, input: args.markdown });
      const url = firstUrl(stdout);
      return `Created a Feishu document${url === undefined ? '' : `: ${url}`}\n${url === undefined ? excerpt(stdout, 800) : ''}`.trim();
    },
  },
  {
    name: 'feishu_base_append',
    description:
      'Append rows to a Feishu Base table, such as one row per timeline event. Every call asks the user to confirm before anything is written.',
    parameters: {
      type: 'object',
      properties: {
        base_token: { type: 'string', description: 'Base token, from the Base URL after /base/.' },
        table_id: { type: 'string', description: 'Table ID (tbl...) or table name.' },
        records: {
          type: 'array',
          description: 'Rows to create, each mapping field name to value. At most 200 rows per call.',
          items: { type: 'object' },
        },
      },
      required: ['base_token', 'table_id', 'records'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const records = args.records.filter((row) => row !== null && typeof row === 'object');
      if (records.length === 0) throw new Error('feishu_base_append: records is empty, nothing to write.');
      const stdout = await runCli(
        ['base', '+record-batch-create', '--base-token', args.base_token, '--table-id', args.table_id,
          '--json', JSON.stringify({ create_records: records.slice(0, 200) })],
        { signal: exec.signal, timeoutMs: 110_000 },
      );
      const created = findRecords(parseJson(stdout), ['record_id', 'id']);
      const count = created === undefined ? records.length : created.length;
      return `Created ${count} record(s) in ${args.table_id}.\n${excerpt(stdout, 1500)}`;
    },
  },
  {
    name: 'feishu_task_create',
    description:
      'Create a Feishu task, such as one follow-up per timeline action item. Every call asks the user to confirm before anything is written.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Task title.' },
        description: { type: 'string', description: 'Task body, in plain text.' },
        due: { type: 'string', description: 'Due date as YYYY-MM-DD, an ISO 8601 timestamp, or a relative form such as +2d.' },
        assignee: { type: 'string', description: 'Assignee open_id (ou_...). Omit to keep the task unassigned.' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => textResult(value) },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const argv = ['task', '+create', '--summary', args.summary];
      if (typeof args.description === 'string' && args.description !== '') argv.push('--description', args.description);
      if (typeof args.due === 'string' && args.due !== '') argv.push('--due', args.due);
      if (typeof args.assignee === 'string' && args.assignee !== '') argv.push('--assignee', args.assignee);
      const stdout = await runCli(argv, { signal: exec.signal, timeoutMs: 110_000 });
      const created = findRecords(parseJson(stdout), ['task_id', 'guid']);
      const id = created?.[0]?.task_id ?? created?.[0]?.guid ?? created?.[0]?.id;
      return `Created task "${args.summary}"${typeof id === 'string' ? ` (${id})` : ''}.\n${excerpt(stdout, 1200)}`;
    },
  },
];

/* --------------------------------------------------------------------- plugin */

export const inject = ['tools'];
export const name = 'dsh-op-feishu';

/** Tools that change something; each call is confirmed by the user before dispatch. */
const WRITE_TOOLS = new Set([
  'feishu_doc_write', 'feishu_base_append', 'feishu_task_create', 'feishu_app_use', 'feishu_app_add',
]);

/**
 * Describes the pending write in both the model-facing and the display language, so the
 * approval prompt names exactly what the user is about to create.
 */
function describeWrite(name, args) {
  const value = args !== null && typeof args === 'object' ? args : {};
  if (name === 'feishu_app_use') {
    const target = typeof value.app === 'string' && value.app !== '' ? value.app : 'another app';
    return {
      en: target === '-'
        ? 'Switch lark-cli back to the previously active Feishu app. Every later call uses that app.'
        : `Switch lark-cli to the Feishu app "${target}". Every later call, including the Plugins page account, uses that app.`,
      zh: target === '-'
        ? '将把 lark-cli 切回上一个飞书应用，之后所有调用都使用它。'
        : `将把 lark-cli 切换到飞书应用「${target}」，之后所有调用（包括插件页的账号）都使用它。`,
    };
  }
  if (name === 'feishu_app_add') {
    const appId = typeof value.app_id === 'string' && value.app_id !== '' ? value.app_id : 'unknown app';
    const profile = typeof value.name === 'string' && value.name !== '' ? value.name : appId;
    const usingEnv = typeof value.app_secret_env === 'string' && value.app_secret_env !== '';
    const switches = value.use === true;
    return {
      en: `Add the Feishu app ${appId} as profile "${profile}" using ${usingEnv ? `the secret in environment variable ${value.app_secret_env}` : 'the App Secret you passed'}${switches ? ', and switch to it' : ''}.`,
      zh: `将把飞书应用 ${appId} 添加为配置「${profile}」，密钥取自${usingEnv ? `环境变量 ${value.app_secret_env}` : '你提供的 App Secret'}${switches ? '，并切换过去' : ''}。`,
    };
  }
  if (name === 'feishu_doc_write') {
    const body = typeof value.markdown === 'string' ? value.markdown : '';
    const title = typeof value.title === 'string' && value.title !== '' ? value.title : 'untitled';
    const document = typeof value.document === 'string' && value.document !== '' ? value.document : '';
    const lines = body === '' ? 0 : body.split('\n').length;
    return document === ''
      ? {
        en: `Create a Feishu document titled "${title}" with ${String(body.length)} characters (${String(lines)} lines) in your own space.`,
        zh: `将在你的飞书空间新建文档「${title}」，正文 ${String(body.length)} 字（${String(lines)} 行）。`,
      }
      : {
        en: `Append ${String(body.length)} characters (${String(lines)} lines) to the Feishu document ${document}.`,
        zh: `将向飞书文档 ${document} 末尾追加 ${String(body.length)} 字（${String(lines)} 行）。`,
      };
  }
  if (name === 'feishu_base_append') {
    const rows = Array.isArray(value.records) ? value.records.length : 0;
    const table = typeof value.table_id === 'string' ? value.table_id : 'unknown table';
    return {
      en: `Create ${String(rows)} record(s) in the Feishu Base table ${table}.`,
      zh: `将在飞书多维表格 ${table} 中新增 ${String(rows)} 条记录。`,
    };
  }
  const summary = typeof value.summary === 'string' ? value.summary : 'untitled task';
  const extra = [
    typeof value.assignee === 'string' && value.assignee !== '' ? `assigned to ${value.assignee}` : '',
    typeof value.due === 'string' && value.due !== '' ? `due ${value.due}` : '',
  ].filter(Boolean).join(', ');
  return {
    en: `Create the Feishu task "${summary}"${extra === '' ? '' : ` (${extra})`}.`,
    zh: `将新建飞书任务「${summary}」${extra === '' ? '' : `（${extra}）`}。`,
  };
}

export function apply(ctx) {
  /** Maps one `auth status --json` result to the account the page shows. */
  const interpret = (result) => {
    const state = readStatus(result);
    if (state.state === 'signed-in') return ACCOUNT.ready(state.who);
    if (state.state === 'not-configured') return ACCOUNT.unconfigured;
    return { ...ACCOUNT.signedOut, detail: state.detail };
  };

  /** Turns a failed command into the reason the page shows, using the CLI's own error text. */
  const failureOf = (result, fallback) => {
    const error = cliError(result);
    const reason = error?.hint ?? error?.message ?? fallback;
    return `${reason}${error?.subtype === undefined ? '' : ` [${error.type ?? 'error'}/${error.subtype}]`}`;
  };

  const requireInstalled = () => {
    if (existsSync(EXECUTABLE)) return;
    throw new Error(`lark-cli is not installed yet: press "Install CLI" on this account, or run feishu_setup with action=install. Missing: ${EXECUTABLE}`);
  };

  /** Carries out one account operation; the caller records a failure so the page can show it. */
  const runOperation = async (kind, control, signal) => {
    if (kind === 'install') {
      if (!existsSync(EXECUTABLE)) {
        control.stage('installing');
        await installCli(signal);
      }
      const result = await control.run('status', ['auth', 'status', '--json'], signal);
      control.publish(interpret(result));
      return;
    }

    if (kind === 'status') {
      requireInstalled();
      const result = await control.run('status', ['auth', 'status', '--json'], signal);
      control.publish(interpret(result));
      return;
    }

    if (kind === 'configure') {
      requireInstalled();
      control.stage('configuring');
      // `config init` has no --json flag: passing one exits 2 with invalid_argument.
      const result = await control.run('configure', ['config', 'init', '--new'], signal, {
        awaitsUser: true,
        onLine: (_stream, line) => offerLink(control, line),
      });
      // A browser step that the user cancelled or that failed must not look like a fresh app.
      if (result.exitCode !== 0) {
        control.publish(ACCOUNT.unconfigured);
        throw new Error(failureOf(result, `config init exited ${String(result.exitCode)}`));
      }
      // Re-read the truth rather than assuming the app is configured now.
      const after = await control.run('status', ['auth', 'status', '--json'], signal);
      control.publish(interpret(after));
      return;
    }

    if (kind === 'login') {
      requireInstalled();
      // `auth login` exits immediately with not_configured when no app exists, and the page would
      // otherwise report a sign-in that never happened.
      const before = await control.run('status', ['auth', 'status', '--json'], signal);
      const state = interpret(before);
      if (state.state === 'unconfigured') {
        control.publish(state);
        throw new Error('App credentials are not initialized yet: press "Initialize" first.');
      }
      control.stage('signingIn');
      const result = await control.run(
        'login',
        ['auth', 'login', ...loginArgs(), '--json'],
        signal,
        { awaitsUser: true, onLine: (_stream, line) => offerLink(control, line) },
      );
      if (result.exitCode !== 0) {
        const after = await control.run('status', ['auth', 'status', '--json'], signal);
        control.publish(interpret(after));
        throw new Error(failureOf(result, `auth login exited ${String(result.exitCode)}`));
      }
      const parsed = parseCliJson(result);
      const who = parsed?.data?.user_name ?? parsed?.data?.name ?? parsed?.data?.user?.name;
      control.publish(ACCOUNT.ready(typeof who === 'string' && who !== '' ? who : undefined));
      return;
    }

    throw new Error(`dsh-op-feishu: unknown operation ${String(kind)}`);
  };

  const registration = {
    name: 'feishu',
    packageName: 'dsh-op-feishu',
    cli: {
      product: 'Feishu',
      program: 'lark-cli',
      executable: EXECUTABLE,
    },
    prepare: {
      phase: 'installing',
      unprepared: ACCOUNT.unavailable,
      ready: () => existsSync(EXECUTABLE),
      // A check runs on its own when the page opens, so it must stay instant: the download is the
      // explicit `install` operation. Throwing here leaves the account `unprepared`, which is what
      // shows the install button.
      run: async () => {
        throw new Error('lark-cli is not installed yet: press "Install CLI" on this account.');
      },
    },
    account: ACCOUNT.unchecked,
    check: 'status',
    cancellable: ['installing', 'configuring', 'signingIn'],
    authorizationHosts: AUTHORIZATION_HOSTS,
    async perform(kind, control, signal) {
      try {
        await runOperation(kind, control, signal);
        lastFailure = undefined;
      } catch (error) {
        // The runtime reports only "failed" to the page; keep the reason where present() can read it.
        lastFailure = excerpt(String(error?.message ?? error), 500);
        ctx.logger?.error?.('dsh-op-feishu: %s operation failed: %s', kind, lastFailure);
        throw error;
      }
    },
    dictionaries,
    operations: (text) => [
      { kind: 'install' },
      { kind: 'status' },
      { kind: 'configure' },
      { kind: 'login' },
    ],
    copy: (text) => ({
      title: text('title'),
      hint: text('hint'),
      activation: {
        title: text('activateTitle'),
        body: text('activateBody'),
        connect: text('connect'),
      },
    }),
    present: (view, text) => {
      const account = view.account ?? ACCOUNT.unchecked;
      const start = (operation) => ({ kind: 'start', operation });
      const notes = [];
      if (typeof account.detail === 'string' && account.detail !== '') notes.push({ text: account.detail });
      if (lastFailure !== undefined) notes.push({ text: lastFailure });
      const display = (() => {
      switch (account.state) {
        case 'ready':
          return {
            phase: 'connected',
            status: typeof account.who === 'string' && account.who !== ''
              ? text('connectedAs', { who: account.who })
              : text('connected'),
            buttons: [{ label: text('check'), command: start('status'), variant: 'ghost' }],
            notes,
          };
        case 'unconfigured':
          return {
            phase: 'disconnected',
            status: text('unconfigured'),
            buttons: [{ label: text('configure'), command: start('configure'), variant: 'primary' }],
            notes: [{ text: text('unconfiguredHint') }, ...notes],
          };
        case 'signedOut':
          return {
            phase: 'disconnected',
            status: text('signedOut'),
            buttons: [{ label: text('login'), command: start('login'), variant: 'primary' }],
            notes: [{ text: text('signedOutHint') }, ...notes],
          };
        case 'unavailable':
          return {
            phase: 'unavailable',
            status: text('unavailable'),
            buttons: [{ label: text('install'), command: start('install'), variant: 'primary' }],
            notes: [{ text: text('unavailableHint') }, ...notes],
          };
        default:
          return {
            phase: 'disconnected',
            status: text('unchecked'),
            buttons: [{ label: text('connect'), command: start('status'), variant: 'primary' }],
            notes,
          };
      }
      })();
      return lastFailure === undefined ? display : { ...display, failure: { text: text('failed') } };
    },
  };

  // Profiles without `cliAccounts` keep `feishu_setup`, which does the same work from a tool call.
  ctx.inject(['cliAccounts'], (scope) => {
    scope.cliAccounts.register(registration);
  });

  // A write tool never runs unchecked: the platform approval flow asks the user first, and a
  // deployment without approvals turns the decision into a denial instead of a silent write.
  ctx.on('tools/pre-execute', (exec, next) => {
    if (!WRITE_TOOLS.has(exec.name)) return next();
    const described = describeWrite(exec.name, exec.arguments);
    return Promise.resolve({
      kind: 'ask',
      reason: described.en,
      displayReason: described,
    });
  });

  for (const tool of tools) {
    ctx.tools.register(tool);
  }

  // Disabling or removing the plugin must not leave a browser step running on the machine.
  ctx.effect(() => () => {
    const stopped = stopBrowserSteps();
    if (stopped.length > 0) {
      ctx.logger?.info?.('dsh-op-feishu: stopped browser step(s) %s', stopped.join(', '));
    }
  });
}

// Exported so the installer can be exercised without a running Harness.
export { DEFAULT_SCOPES, OPTIONAL_WRITE_SCOPES, installCli, readTarEntry, readZipEntry, EXECUTABLE };
