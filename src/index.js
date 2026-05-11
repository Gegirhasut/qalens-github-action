const core = require('@actions/core');
const github = require('@actions/github');

const POLL_INTERVAL_MS = 5000;
const TIMEOUT_MS = 120000;

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch (err) {
    body = { raw: text };
  }
  if (!response.ok) {
    const message = body && body.message ? body.message : text || response.statusText;
    throw new Error(`Request to ${url} failed (${response.status}): ${message}`);
  }
  return body;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startAnalysis(apiUrl, apiKey, prUrl) {
  return request(`${apiUrl}/api/v1/analyze`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url: prUrl }),
  });
}

async function pollAnalysis(apiUrl, apiKey, analysisId) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await request(`${apiUrl}/api/v1/analyses/${analysisId}`, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
    });
    if (result.status === 'success' || result.status === 'failed') {
      return result;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

function formatChecklist(checklist) {
  if (!Array.isArray(checklist) || checklist.length === 0) {
    return '_No checklist items returned._';
  }

  const groups = new Map();
  for (const item of checklist) {
    const priority = item.priority || 'other';
    if (!groups.has(priority)) groups.set(priority, []);
    groups.get(priority).push(item);
  }

  const order = ['critical', 'high', 'medium', 'low', 'other'];
  const sortedKeys = [...groups.keys()].sort((a, b) => {
    const ai = order.indexOf(a);
    const bi = order.indexOf(b);
    return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
  });

  const lines = [];
  for (const key of sortedKeys) {
    const title = key.charAt(0).toUpperCase() + key.slice(1);
    lines.push(`### ${title}`);
    for (const item of groups.get(key)) {
      const text = item.text || item.title || item.description || '';
      lines.push(`- [ ] ${text}`);
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}

function buildComment(result) {
  const risk = result.risk || 'unknown';
  const confidence = result.confidence || 'unknown';
  const checklist = result.checklist || [];
  const shareUrl = result.share_url || '';
  const checklistMd = formatChecklist(checklist);

  return [
    '## 🔍 QALens Analysis',
    '',
    `**Risk:** ${risk} · **Confidence:** ${confidence}`,
    '',
    `**QA Checklist (${checklist.length} items)**`,
    '',
    checklistMd,
    '',
    `[View full checklist →](${shareUrl})`,
  ].join('\n');
}

async function postComment(body) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error('GITHUB_TOKEN environment variable is required to post a comment.');
  }
  const octokit = github.getOctokit(token);
  const { owner, repo } = github.context.repo;
  const issueNumber = github.context.payload.pull_request.number;
  await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: issueNumber,
    body,
  });
}

async function run() {
  try {
    const apiKey = core.getInput('api-key', { required: true });
    const apiUrl = (core.getInput('api-url') || 'https://qalens.ai').replace(/\/$/, '');

    const pr = github.context.payload.pull_request;
    if (!pr) {
      core.setFailed('This action must be run on a pull_request event.');
      return;
    }
    const prUrl = pr.html_url;

    core.info(`Starting QALens analysis for ${prUrl}`);
    const started = await startAnalysis(apiUrl, apiKey, prUrl);
    const analysisId = started.analysis_id || started.id;
    if (!analysisId) {
      throw new Error('QALens did not return an analysis_id.');
    }
    core.info(`Analysis started: ${analysisId}`);

    const result = await pollAnalysis(apiUrl, apiKey, analysisId);

    if (!result) {
      core.warning('QALens analysis timed out after 120 seconds.');
      await postComment('## 🔍 QALens Analysis\n\nAnalysis failed: timed out after 120 seconds.');
      return;
    }

    if (result.status === 'failed') {
      core.warning('QALens analysis failed.');
      const reason = result.error || result.message || 'unknown error';
      await postComment(`## 🔍 QALens Analysis\n\nAnalysis failed: ${reason}`);
      return;
    }

    await postComment(buildComment(result));
    core.info('Comment posted successfully.');
  } catch (err) {
    core.warning(`QALens action error: ${err.message}`);
    try {
      await postComment(`## 🔍 QALens Analysis\n\nAnalysis failed: ${err.message}`);
    } catch (commentErr) {
      core.warning(`Failed to post failure comment: ${commentErr.message}`);
    }
  }
}

run();
