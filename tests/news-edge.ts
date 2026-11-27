let handler: (request: Request) => Promise<Response>;
let requests: { method: string; path: string; body: string | null }[];
let agents: object[];
let feed: 'broken' | 'large' | 'oversize' | 'redirect' | 'timeout';
let manualState = 'claimed';
const agentId = '00000000-0000-4000-a000-000000000001';
const actorId = '00000000-0000-4000-a000-000000000002';
Object.assign(Deno, { serve: (next: typeof handler) => { handler = next; } });

Deno.env.set('SUPABASE_URL', 'https://db.example');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'fixture');
Deno.env.set('NEWS_CRON_SECRET', 'fixture-secret');
Deno.env.set('RSS_ALLOWED_HOSTS', 'feed.example');

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const body = request.body ? await request.text() : null;
  requests.push({ method: request.method, path: url.hostname + url.pathname, body });
  if (url.hostname === 'feed.example') {
    if (feed === 'broken') return new Response('', { status: 503 });
    if (feed === 'redirect') return Response.redirect('https://unexpected.example');
    if (feed === 'timeout') throw new DOMException('timed out', 'TimeoutError');
    if (feed === 'oversize') return new Response(new Uint8Array(5_000_001));
    const date = new Date().toUTCString();
    return new Response(`<rss><channel><title>Игры</title><item><title>Выпущено обновление</title><description>Разработчик сообщил об обновлении.</description><link>https://feed.example/article?utm_source=rss</link><pubDate>${date}</pubDate></item><!--${'x'.repeat(700_000)}--></channel></rss>`);
  }
  if (url.hostname !== 'db.example') throw new Error('Unexpected destination');
  if (url.pathname.endsWith('/auth/v1/user')) {
    if (request.headers.get('Authorization') !== 'Bearer user-token') return Response.json({}, { status: 401 });
    return Response.json({ id: actorId, aud: 'authenticated' });
  }
  if (url.pathname.endsWith('/rpc/claim_news_job')) {
    const params = JSON.parse(body ?? '{}');
    const state = params.p_agent ? manualState : 'claimed';
    return Response.json({ state, retry_after: 15, jobs: agents.map(agent => ({ agent, run_id: '1' })) });
  }
  if (url.pathname.endsWith('/rpc/finish_news_job')) return Response.json(true);
  if (url.pathname.endsWith('/sources')) return Response.json([{ kind: 'rss', url: 'https://feed.example/rss' }]);
  if (url.pathname.endsWith('/news') && request.method === 'GET') return Response.json([]);
  if (url.pathname.endsWith('/news') && request.method === 'POST') return Response.json({ id: 'article' }, { status: 201 });
  return new Response(null, { status: 204 });
};

await import('../supabase/functions/news/index.ts');

function check(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}

Deno.test('daily worker records HTTP failures and publishes only actual RSS text', async () => {
  const agent = { id: 'agent', topic: 'игры', instruction: '', mode: 'sources', keywords: [], excluded: [] };
  requests = [];
  agents = [agent];
  const run = (secret: string) => handler(new Request('https://db.example/functions/v1/news', {
    method: 'POST', headers: { 'X-Svodka-Cron': secret },
  }));
  check((await run('invalid')).status === 401 && requests.length === 0, 'Authorization rejected before database access');

  feed = 'broken';
  const failure = await run('fixture-secret');
  check((await failure.json()).success === 0, 'Source failure reported');
  check(requests.some(r => r.path.endsWith('/rpc/finish_news_job') && JSON.parse(r.body!).p_detail.includes('HTTP 503')), 'Failure written to diagnostics');
  check(!requests.some(r => r.path.endsWith('/news')), 'Failed source publishes nothing');

  requests = [];
  feed = 'large';
  const success = await run('fixture-secret');
  check((await success.json()).success === 1, 'Valid RSS run succeeded');
  const write = requests.find(r => r.path.endsWith('/news') && r.method === 'POST');
  check(Boolean(write?.body), 'Article was published');
  const item = JSON.parse(write!.body!);
  check(item.url === 'https://feed.example/article' && item.summary === 'Разработчик сообщил об обновлении.' && item.limited, 'Published source content and canonical URL');
  check(requests.some(r => r.path.endsWith('/news_categories') && r.method === 'POST'), 'Article linked to category');

  requests = [];
  agents = [];
  check((await (await run('fixture-secret')).json()).run === 0 && requests.length === 1, 'No due agent means no source requests');
});

Deno.test('manual requests validate the JWT, return lock status and report RSS limits', async () => {
  agents = [{ id: agentId, topic: 'игры', instruction: '', mode: 'sources', keywords: [], excluded: [] }];
  const manual = (token = 'user-token') => handler(new Request('https://db.example/functions/v1/news/manual', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify({ agent_id: agentId }),
  }));
  requests = [];
  check((await manual('bad-token')).status === 401, 'Invalid JWT returns 401');
  check(!requests.some(r => r.path.includes('/rpc/')), 'Invalid JWT never reaches the claim');
  for (const [state, code] of [['forbidden', 403], ['busy', 409], ['limited', 429]] as const) {
    requests = [];
    manualState = state;
    const answer = await manual();
    check(answer.status === code && answer.headers.has('Access-Control-Allow-Origin'), 'Manual error is readable from browser');
    const claim = requests.find(r => r.path.endsWith('/rpc/claim_news_job'));
    check(JSON.parse(claim?.body ?? '{}').p_actor === actorId, 'Claim uses verified user ID');
    check(!requests.some(r => r.path.startsWith('feed.example')), 'Rejected claim skips RSS');
  }
  manualState = 'claimed';
  for (const [caseName,text] of [['oversize','лимит размера'], ['redirect','перенаправляет'], ['timeout','12 с']] as const) {
    feed = caseName;
    const result = await (await manual()).json();
    check(result.status === 'error' && result.detail.includes(text), 'Expected diagnostic: ' + text);
  }
  feed = 'large';
  check((await (await manual()).json()).status === 'success', 'A feed above the old size limit works');
});
