import { createClient } from 'npm:@supabase/supabase-js@2.95.3';

const site = new URL(Deno.env.get('APP_URL') ?? 'http://localhost:5173');
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const headers = {
  'Access-Control-Allow-Origin': site.origin,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
  'Vary': 'Origin',
};
const response = (data: object, status: number) => Response.json(data, { status, headers });

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return response({ error: 'Method' }, 405);
  const token = req.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return response({ error: 'Войдите в аккаунт' }, 401);
  const { data: result } = await supabase.auth.getUser(token);
  if (!result.user) return response({ error: 'Войдите в аккаунт' }, 401);
  const { data: profile } = await supabase.from('profiles').select('role,active').eq('id', result.user.id).maybeSingle();
  if (!profile?.active || profile.role !== 'admin') return response({ error: 'Недостаточно прав' }, 403);

  const body = await req.json().catch(() => null);
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !name || name.length > 100) {
    return response({ error: 'Проверьте почту и имя' }, 400);
  }
  const { count, error: countError } = await supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('active', true);
  if (countError || count === null) return response({ error: 'Не удалось проверить лимит' }, 503);
  if (count >= 10) return response({ error: 'Достигнут лимит в 10 аккаунтов' }, 409);
  const { data, error } = await supabase.auth.admin.generateLink({
    type: 'invite', email, options: { redirectTo: new URL('/?invite=1', site).toString(), data: { display_name: name } },
  });
  if (error || !data?.user || !data.properties.action_link) return response({ error: 'Не удалось создать приглашение. Проверьте, существует ли аккаунт.' }, 409);
  const { error: profileError } = await supabase.from('profiles').upsert({ id: data.user.id, display_name: name }, { onConflict: 'id', ignoreDuplicates: true });
  if (profileError) return response({ error: 'Не удалось выдать доступ. Проверьте лимит и состояние профиля.' }, 409);
  return response({ url: data.properties.action_link }, 200);
});
