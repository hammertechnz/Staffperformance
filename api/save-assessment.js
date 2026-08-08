import crypto from 'node:crypto';

const ALLOWED_EMPLOYEES = new Set([
  '王师傅',
  '尹师傅',
  '赵师傅',
  '邱师傅',
  '小王师傅',
]);

const RECORDS_REPOSITORY = 'hammertechnz/Staffperformance-records';
const MIN_SUBMISSION_INTERVAL_MS = 60_000;
const MAX_MARKDOWN_BYTES = 250_000;

function json(response, status, body) {
  response.status(status).setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  return response.json(body);
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function authenticateEmployee(employeeName, pin) {
  let staffPins;
  try {
    staffPins = JSON.parse(process.env.STAFF_PINS_JSON || '{}');
  } catch {
    throw new Error('STAFF_PINS_JSON 配置格式错误');
  }
  const expectedPin = String(staffPins[employeeName] || '');
  return /^\d{6}$/.test(pin) && /^\d{6}$/.test(expectedPin) && safeEqual(pin, expectedPin);
}

function aucklandTimeParts(date) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Auckland',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return Object.fromEntries(
    formatter.formatToParts(date).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
  );
}

function recordNames(employeeName, date) {
  const parts = aucklandTimeParts(date);
  const timestamp = `${parts.year}-${parts.month}-${parts.day}_${parts.hour}${parts.minute}`;
  const encodedEmployee = encodeURIComponent(employeeName);
  return {
    filename: `${employeeName}+${timestamp}.md`,
    recordPath: `assessments/${parts.year}/${parts.month}/${employeeName}+${timestamp}.md`,
    lockPath: `.submission-locks/${encodedEmployee}.json`,
  };
}

async function githubRequest(path, options = {}) {
  const token = process.env.GITHUB_RECORDS_TOKEN;
  if (!token) throw new Error('GITHUB_RECORDS_TOKEN 尚未配置');
  return fetch(`https://api.github.com/repos/${RECORDS_REPOSITORY}/contents/${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
}

async function readSubmissionLock(lockPath) {
  const response = await githubRequest(lockPath);
  if (response.status === 404) return { sha: null, submittedAt: 0 };
  if (!response.ok) throw new Error('无法读取提交限制记录');
  const data = await response.json();
  const content = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
  return { sha: data.sha, submittedAt: Number(content.submittedAt) || 0 };
}

async function writeGitHubFile(path, content, message, sha = null) {
  const body = {
    message,
    content: Buffer.from(content, 'utf8').toString('base64'),
    branch: 'main',
  };
  if (sha) body.sha = sha;
  const response = await githubRequest(path, { method: 'PUT', body: JSON.stringify(body) });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || 'GitHub 保存失败');
  }
}

export default async function handler(request, response) {
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    return json(response, 405, { error: '仅支持 POST 请求' });
  }

  try {
    const { employeeName, pin, markdown } = request.body || {};
    if (!ALLOWED_EMPLOYEES.has(employeeName)) return json(response, 400, { error: '员工选项无效' });
    if (!authenticateEmployee(employeeName, String(pin || ''))) return json(response, 401, { error: '员工或 PIN 不正确' });
    if (typeof markdown !== 'string' || !markdown.trim()) return json(response, 400, { error: '评估结果为空' });
    if (Buffer.byteLength(markdown, 'utf8') > MAX_MARKDOWN_BYTES) return json(response, 413, { error: '评估结果过大' });

    const now = new Date();
    const names = recordNames(employeeName, now);
    const lock = await readSubmissionLock(names.lockPath);
    const remainingMs = MIN_SUBMISSION_INTERVAL_MS - (now.getTime() - lock.submittedAt);
    if (remainingMs > 0) {
      return json(response, 429, { error: `提交过于频繁，请等待 ${Math.ceil(remainingMs / 1000)} 秒` });
    }

    await writeGitHubFile(names.recordPath, markdown, `Add assessment for ${employeeName}`);
    await writeGitHubFile(
      names.lockPath,
      JSON.stringify({ employeeName, submittedAt: now.getTime() }),
      `Update submission time for ${employeeName}`,
      lock.sha,
    );

    return json(response, 201, { ok: true, filename: names.filename });
  } catch (error) {
    console.error('save-assessment failed', error);
    return json(response, 500, { error: '服务器保存失败，请联系管理员' });
  }
}
