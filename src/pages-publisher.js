const DEFAULT_REPOSITORY = 'blacklist-bot/blacklist-bot';
const DATA_PATH = 'docs/blacklist-data.json';
const { createHash } = require('node:crypto');
const { normalizeHttpUrl } = require('./url-validation');

function hashUserId(userId) {
  return createHash('sha256').update(userId).digest('hex');
}

function describeAuthorizationFailure(status, detail, fallbackAttempted) {
  const reason = detail ? `: ${detail}` : '';
  if (status === 401) {
    const tried = fallbackAttempted
      ? 'All configured GitHub credentials were rejected'
      : 'The primary configured GitHub credential was rejected';
    const fallback = fallbackAttempted
      ? ''
      : '; no alternate GITHUB_TOKEN/GH_TOKEN credential was configured in the running process';
    return `${tried} (HTTP 401${reason})${fallback}. Check the token value loaded by the running bot; 401 means GitHub does not recognize that credential, not that Contents permissions are missing.`;
  }
  return `GitHub denied repository access (HTTP 403${reason}). Confirm the token is authorized for this exact repository with Contents read/write permission${detail.toLowerCase().includes('sso') ? ' and organization SSO access' : ''}.`;
}

function createPagesPublisher({
  token = process.env.GITHUB_PAGES_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  fallbackToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
  repository = process.env.PAGES_REPOSITORY || DEFAULT_REPOSITORY,
  branch = process.env.PAGES_BRANCH || 'main',
  fetchImpl = globalThis.fetch,
  logger = console,
} = {}) {
  async function publish(entries, sourceGuildName, removedUserIds = [], addedUserIds = [], attempt = 0) {
    if (!token) {
      logger.warn('GITHUB_PAGES_TOKEN is not configured; public blacklist sync is disabled.');
      return false;
    }

    const [owner, repo] = repository.split('/');
    if (!owner || !repo) {
      logger.error('PAGES_REPOSITORY must be in owner/repository format.');
      return false;
    }

    const endpoint = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${DATA_PATH}`;
    const headersFor = (authToken) => ({
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${authToken}`,
      'X-GitHub-Api-Version': '2022-11-28',
    });
    const currentEntries = entries
      .filter((entry) => /^\d{17,20}$/.test(entry.user_id))
      .map((entry) => ({
        userId: entry.user_id,
        blacklistId: String(entry.blacklist_id || ''),
        username: String(entry.username || '').slice(0, 100),
        robloxUsername: String(entry.roblox_username || '').slice(0, 100),
        addedAt: entry.created_at,
        updatedAt: entry.updated_at || entry.created_at,
        reason: String(entry.reason || '').slice(0, 400),
        proofUrl: normalizeHttpUrl(entry.proof_url),
        proofImageUrl: normalizeHttpUrl(entry.proof_image_url),
        proofImageType: String(entry.proof_image_type || '').slice(0, 100),
      }));
    const removedHashes = new Set(removedUserIds.map(hashUserId));
    const addedHashes = new Set(addedUserIds.map(hashUserId));
    const publicData = {
      sourceGuildName: sourceGuildName || 'Relay. Blacklists',
      generatedAt: new Date().toISOString(),
      removedUserHashes: [],
      entries: [],
    };

    try {
      let activeToken = token;
      let fallbackAttempted = false;
      let currentResponse = await fetchImpl(`${endpoint}?ref=${encodeURIComponent(branch)}`, {
        headers: headersFor(activeToken),
      });
      if (currentResponse.status === 401 && fallbackToken && fallbackToken !== activeToken) {
        logger.warn('The primary configured GitHub token was rejected; retrying with GITHUB_TOKEN/GH_TOKEN.');
        activeToken = fallbackToken;
        fallbackAttempted = true;
        currentResponse = await fetchImpl(`${endpoint}?ref=${encodeURIComponent(branch)}`, {
          headers: headersFor(activeToken),
        });
      }
      let sha;
      if (currentResponse.ok) {
        const currentFile = await currentResponse.json();
        sha = currentFile.sha;
        try {
          const currentData = JSON.parse(Buffer.from(currentFile.content, 'base64').toString('utf8'));
          for (const hash of currentData.removedUserHashes || []) {
            if (/^[a-f0-9]{64}$/.test(hash)) removedHashes.add(hash);
          }
          for (const hash of addedHashes) removedHashes.delete(hash);
          if (Array.isArray(currentData.entries)) {
            for (const entry of currentData.entries) {
              if (/^\d{17,20}$/.test(entry.userId) && !removedHashes.has(hashUserId(entry.userId))) {
                publicData.entries.push({
                  userId: entry.userId,
                  blacklistId: String(entry.blacklistId || ''),
                  username: String(entry.username || '').slice(0, 100),
                  robloxUsername: String(entry.robloxUsername || '').slice(0, 100),
                  addedAt: String(entry.addedAt || ''),
                  updatedAt: String(entry.updatedAt || entry.addedAt || ''),
                  reason: String(entry.reason || '').slice(0, 400),
                  proofUrl: normalizeHttpUrl(entry.proofUrl),
                  proofImageUrl: normalizeHttpUrl(entry.proofImageUrl),
                  proofImageType: String(entry.proofImageType || '').slice(0, 100),
                });
              }
            }
          }
        } catch (error) {
          logger.error('Existing public blacklist snapshot is unreadable; refusing to overwrite it:', error.message);
          return false;
        }
      } else if (currentResponse.status !== 404) {
        let detail = '';
        try {
          detail = (await currentResponse.json()).message || '';
        } catch {}
        const authorizationFailure = currentResponse.status === 401 || currentResponse.status === 403
          ? ` ${describeAuthorizationFailure(currentResponse.status, detail, fallbackAttempted)}`
          : '';
        logger.error(`Could not read Pages data file (HTTP ${currentResponse.status})${detail ? `: ${detail}` : ''}.${authorizationFailure}`);
        return false;
      }

      publicData.removedUserHashes = [...removedHashes].sort();
      const mergedEntries = new Map(publicData.entries.map((entry) => [entry.userId, entry]));
      for (const entry of currentEntries) {
        if (!removedHashes.has(hashUserId(entry.userId))) mergedEntries.set(entry.userId, entry);
      }
      publicData.entries = [...mergedEntries.values()]
        .sort((left, right) => String(right.addedAt).localeCompare(String(left.addedAt)));

      const body = {
        message: 'Update public blacklist snapshot',
        content: Buffer.from(JSON.stringify(publicData, null, 2)).toString('base64'),
        branch,
        ...(sha ? { sha } : {}),
      };
      const updateResponse = await fetchImpl(endpoint, {
        method: 'PUT',
        headers: { ...headersFor(activeToken), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!updateResponse.ok) {
        if (updateResponse.status === 409 && attempt < 2) {
          logger.warn('Pages data changed during publish; retrying with the latest snapshot.');
          return publish(entries, sourceGuildName, removedUserIds, addedUserIds, attempt + 1);
        }
        let detail = '';
        try {
          detail = (await updateResponse.json()).message || '';
        } catch {}
        const authorizationFailure = updateResponse.status === 401 || updateResponse.status === 403
          ? ` ${describeAuthorizationFailure(updateResponse.status, detail, fallbackAttempted)}`
          : '';
        logger.error(`Could not publish Pages data (HTTP ${updateResponse.status})${detail ? `: ${detail}` : ''}.${authorizationFailure}`);
        return false;
      }

      const deploymentResponse = await fetchImpl(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/pages.yml/dispatches`,
        {
          method: 'POST',
          headers: { ...headersFor(activeToken), 'Content-Type': 'application/json' },
          body: JSON.stringify({ ref: branch }),
        },
      );
      if (!deploymentResponse.ok) {
        let detail = '';
        try {
          detail = (await deploymentResponse.json()).message || '';
        } catch {}
        logger.error(
          `Snapshot was saved, but Pages deployment could not be triggered (HTTP ${deploymentResponse.status})` +
          `${detail ? `: ${detail}` : ''}. The bot token needs Actions write permission to trigger this workflow.`,
        );
        return false;
      }

      return true;
    } catch (error) {
      logger.error('Could not publish public blacklist data:', error.message);
      return false;
    }
  }

  return { publish };
}

module.exports = { createPagesPublisher };
