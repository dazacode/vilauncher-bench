// A minimal GitHub REST and GraphQL client on fetch.

export function client(token, { api = 'https://api.github.com', fetchImpl = fetch } = {}) {
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'vilauncher-bench-ingest',
  };
  async function request(method, path, body) {
    const response = await fetchImpl(`${api}${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 204) return null;
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  async function graphql(query, variables) {
    const out = await request('POST', '/graphql', { query, variables });
    if (out.errors?.length) throw new Error(`GraphQL: ${out.errors.map((e) => e.message).join('; ')}`);
    return out.data;
  }
  /** Every page of a list endpoint. */
  async function list(path) {
    const items = [];
    for (let page = 1; page <= 50; page += 1) {
      const sep = path.includes('?') ? '&' : '?';
      const batch = await request('GET', `${path}${sep}per_page=100&page=${page}`);
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }
  return { request, graphql, list };
}
