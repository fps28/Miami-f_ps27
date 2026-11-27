let handler: (request: Request) => Promise<Response>;
let requests: { method: string; path: string; body: string | null }[];
let agents: object[];
let broken: boolean;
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
    if (broken) return new Response('', { status: 503 });
    const date = new Date().toUTCString();
    return new Response(`<rss><channel><title>Игры</title><item><title>Выпущено обновление</title><description>Разработчик сообщил об обновлении.</description><link>https://feed.example/article?utm_source=rss</link><pubDate>${date}</pubDate></item></channel></rss>`);
  }
  if (url.hostname !== 'db.example') throw new Error('Unexpected destination');
  if (url.pathname.endsWith('/rpc/claim_news')) return Response.json(agents);
  if (url.pathname.endsWith('/sources')) return Response.json([{ kind: 'rss', url: 'https://feed.example/rss' }]);
  if (url.pathname.endsWith('/news_runs') && request.method === 'POST') return Response.json({ id: 1 }, { status: 201 });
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

  broken = true;
  const failure = await run('fixture-secret');
  check((await failure.json()).success === 0, 'Source failure reported');
  check(requests.some(r => r.path.endsWith('/news_runs') && r.method === 'PATCH' && JSON.parse(r.body!).status === 'error'), 'Failure written to diagnostics');
  check(!requests.some(r => r.path.endsWith('/news')), 'Failed source publishes nothing');

  requests = [];
  broken = false;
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
