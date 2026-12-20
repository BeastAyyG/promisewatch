// GitHub source agent: issues + PRs as promise sources, commits + merged PRs as evidence.
// Uses the public REST API. Set GITHUB_TOKEN to raise rate limits; never required for public repos.
const API = "https://api.github.com";

async function get(path) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "promisewatch" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`${API}${path}`, { headers });
  if (!res.ok) throw new Error(`GitHub ${path} -> ${res.status}`);
  return res.json();
}

export async function fetchRepo(repo) {
  const [issues, pulls, commits] = await Promise.all([
    get(`/repos/${repo}/issues?state=all&per_page=50`),
    get(`/repos/${repo}/pulls?state=all&per_page=50`),
    get(`/repos/${repo}/commits?per_page=50`),
  ]);
  const sources = [
    ...issues.filter((i) => !i.pull_request).map((i) => ({
      id: `issue-${i.number}`, title: i.title, body: i.body ?? "", url: i.html_url,
      author: i.user?.login, updatedAt: i.updated_at,
    })),
    ...pulls.map((p) => ({
      id: `pr-${p.number}`, title: p.title, body: p.body ?? "", url: p.html_url,
      author: p.user?.login, updatedAt: p.updated_at,
    })),
  ];
  const evidence = [
    ...commits.map((c) => ({
      type: "commit", title: c.commit.message.split("\n")[0], url: c.html_url,
      date: c.commit.author?.date,
    })),
    ...pulls.map((p) => ({
      type: "pr", title: p.title, url: p.html_url, merged: Boolean(p.merged_at), date: p.merged_at,
    })),
  ];
  return { sources, evidence };
}
