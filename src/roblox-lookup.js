const API_TIMEOUT_MS = 10_000;

async function fetchJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) {
    if (response.status === 429) {
      throw new Error('Roblox is rate-limiting lookups. Try again shortly.');
    }
    throw new Error(`Roblox lookup failed (HTTP ${response.status}).`);
  }
  return response.json();
}

async function lookupRobloxUser(username, { fetchImpl = globalThis.fetch } = {}) {
  const normalizedUsername = String(username || '').trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(normalizedUsername)) {
    throw new Error('Enter a Roblox username of 3 to 20 letters, numbers, or underscores.');
  }

  const result = await fetchJson(fetchImpl, 'https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [normalizedUsername], excludeBannedUsers: false }),
  });
  const match = result.data?.[0];
  if (!match || !/^\d+$/.test(String(match.id))) return null;

  const userId = String(match.id);
  const [profile, followers, friends] = await Promise.all([
    fetchJson(fetchImpl, `https://users.roblox.com/v1/users/${userId}`),
    fetchJson(fetchImpl, `https://friends.roblox.com/v1/users/${userId}/followers/count`),
    fetchJson(fetchImpl, `https://friends.roblox.com/v1/users/${userId}/friends/count`),
  ]);
  if (String(profile.id) !== userId) {
    throw new Error('Roblox returned inconsistent account details. Try again.');
  }

  return {
    id: userId,
    username: String(profile.name || match.name || normalizedUsername).slice(0, 100),
    displayName: String(profile.displayName || match.displayName || '').slice(0, 100),
    description: String(profile.description || '').slice(0, 1000),
    createdAt: String(profile.created || ''),
    isBanned: Boolean(profile.isBanned),
    hasVerifiedBadge: Boolean(profile.hasVerifiedBadge),
    followers: Number.isInteger(followers.count) ? followers.count : null,
    friends: Number.isInteger(friends.count) ? friends.count : null,
  };
}

module.exports = { lookupRobloxUser };
