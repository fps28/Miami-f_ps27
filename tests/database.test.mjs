import { test } from 'node:test';
import { strict as a } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { randomUUID } from 'node:crypto';

test('Database permissions, cycles, day boundaries, replacement, transition and news limits', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
    grant usage on schema auth to authenticated;
  `);
  await db.exec(await readFile('supabase/migrations/202611270001_svodka.sql', 'utf8'));
  const [admin, editor, member] = [randomUUID(),randomUUID(),randomUUID()];
  for (const [id, role] of [[admin,'admin'],[editor,'editor'],[member,'member']]) {
    await db.query('insert into auth.users values ($1)', [id]);
    await db.query('insert into profiles(id,display_name,role) values($1,$2,$2)', [id,role]);
  }
  const ids = [];
  for (const name of ['A','B','C','D','E']) ids.push((await db.query('insert into people(name) values($1) returning id',[name])).rows[0].id);
  const login = async (uid, role = 'authenticated') => {
    await db.exec('reset role');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)", [uid]);
    await db.exec('set role ' + role);
  };
  const start = new Date(Date.now() + 86400000 * 3);
  start.setUTCHours(19,0,0,0);
  const roster = ids.slice(0,4);
  const plan = async (params = [start.toISOString(),30,roster,'new',false,null,null]) =>
    (await db.query('select plan($1,$2,$3,$4,$5,$6,$7) as result', params)).rows[0].result;

  await t.test('anon and participant cannot edit, self-promote or read blocked tables', async () => {
    await login('', 'anon');
    await a.rejects(db.query('select * from shifts'), /permission denied/);
    await login(member);
    await a.rejects(plan(), /Недостаточно прав/);
    await a.rejects(db.query("update profiles set role='admin'"), /permission denied/);
    await a.rejects(db.query("select admin('editor', jsonb_build_object('id',$1::uuid))", [member]), /Недостаточно прав/);
    await a.rejects(db.query('select instruction from agents'), /permission denied/);
  });
  let shifts;
  await t.test('30-day preview, exactly 180 intervals, 16-hour rotation and idempotent publication', async () => {
    await login(editor);
    const preview = await plan();
    a.equal(preview.rows.length, 180);
    a.deepEqual(preview.rows.slice(0,5).map(x => x.name), ['A','B','C','D','A']);
    a.equal(Date.parse(preview.rows[4].starts) - Date.parse(preview.rows[0].starts), 57600000);
    const request = randomUUID();
    const args = [start.toISOString(),30,roster,'new',false,preview.revision,request];
    await plan(args);
    await plan(args);
    await a.rejects(plan([...args.slice(0,6),randomUUID()]), /Рассчитайте заново/);
    shifts = (await db.query('select * from shifts order by starts')).rows;
    a.equal(shifts.length,180);
    const midnight = new Date(start.getTime() + 7200000).toISOString();
    const matches = await db.query('select id from shifts where starts<$1 and ends>$1',[midnight]);
    a.equal(matches.rows[0].id, shifts[0].id);
  });
  await t.test('outside roster replacement and reversal preserve cycle; correction preserves coverage', async () => {
    const shift = shifts[0];
    const before = { starts: shift.starts, ends: shift.ends, person: shift.person_id, replacement: null };
    await db.query("select change_shift($1,'replace',$2,$3)", [shift.id, ids[4], before]);
    const { rows: [replacement] } = await db.query('select * from replacements where shift_id=$1',[shift.id]);
    a.equal(replacement.substitute_id,ids[4]);
    a.deepEqual((await db.query('select * from shifts order by starts')).rows,shifts);
    await db.query("select change_shift($1,'revoke',null,$2)", [shift.id, {...before,replacement:replacement.id}]);
    a.ok((await db.query('select revoked_at from replacements')).rows[0].revoked_at);
    const second = shifts[1];
    const middle = new Date(Date.parse(second.starts) + 3600000).toISOString();
    await db.query("select change_shift($1,'edit',$2,$3,$4,$5)", [
      second.id, ids[4], { starts: second.starts, ends: second.ends, person: second.person_id }, middle, second.ends,
    ]);
    const pieces = (await db.query('select person_id from shifts where starts >= $1 and ends <= $2 order by starts', [second.starts,second.ends])).rows;
    a.deepEqual(pieces.map(x => x.person_id),[ids[1],ids[4]]);
  });
  await t.test('transition needs confirmation, cuts assignment and preserves audit', async () => {
    const cutAt = new Date(start.getTime() + 3600000).toISOString();
    const next = [ids[4],ids[1],ids[2],ids[3]];
    const transition = [cutAt,7,next,'new',false,null,null];
    const preview = await plan(transition);
    a.equal(preview.cut,true);
    a.ok(preview.overlap > 0);
    const request = randomUUID();
    await a.rejects(plan([...transition.slice(0,5),preview.revision,request]), /Подтвердите/);
    await plan([cutAt,7,next,'new',true,preview.revision,request]);
    const at = (await db.query('select person_id from shifts where not cancelled and starts <= $1 and ends > $1',[cutAt])).rows;
    a.deepEqual(at.map(x=>x.person_id),[ids[4]]);
    const kinds = (await db.query('select kind from audit order by id')).rows.map(x=>x.kind);
    a.deepEqual(kinds,['publish','replace','revoke','edit','cycle_transition','publish']);
    await db.exec('reset role');
    await a.rejects(db.query('insert into shifts(cycle_id,person_id,starts,ends) select cycle_id,person_id,starts,ends from shifts where not cancelled limit 1'), /exclusion constraint/);
  });
  await t.test('upgrade preserves data and grants schedule RPCs to the active admin only', async () => {
    await login(admin);
    await a.rejects(plan(), /Недостаточно прав/);
    await db.exec('reset role');
    const snapshot = async () => (await db.query(`
      select (select jsonb_agg(to_jsonb(p) order by id) from profiles p) profiles,
             (select jsonb_agg(to_jsonb(s) order by id) from shifts s) shifts,
             (select jsonb_agg(to_jsonb(a) order by id) from audit a) audit
    `)).rows;
    const beforeMigration = await snapshot();
    await db.exec(await readFile('supabase/migrations/202611270002_admin_editor_permissions.sql', 'utf8'));
    a.deepEqual(await snapshot(), beforeMigration);
    await login(admin);
    a.equal((await db.query('select my_role() as role')).rows[0].role, 'admin');
    await a.rejects(db.query("update shifts set cancelled=true"), /permission denied/);
    await a.rejects(db.query("select require_role(array['editor'])"), /permission denied/);
    const params = [null,7,[],'extend',false,null,null];
    const preview = await plan(params);
    a.equal(preview.rows.length, 42);
    await plan([...params.slice(0,5),preview.revision,randomUUID()]);
    const shift = (await db.query('select * from shifts where not cancelled order by starts desc limit 1')).rows[0];
    const replacement = ids.find(id => id !== shift.person_id);
    const before = { starts: shift.starts, ends: shift.ends, person: shift.person_id };
    await db.query("select change_shift($1,'replace',$2,$3)", [shift.id,replacement,before]);
    const rep = (await db.query('select * from replacements where shift_id=$1',[shift.id])).rows[0];
    a.equal(rep.actor,admin);
    await db.query("select change_shift($1,'revoke',null,$2)", [shift.id,{...before,replacement:rep.id}]);
    await db.query("select change_shift($1,'edit',$2,$3,$4,$5)", [shift.id,replacement,before,shift.starts,shift.ends]);
    const entries = (await db.query('select distinct kind from audit where actor=$1 order by kind',[admin])).rows;
    a.deepEqual(entries.map(x => x.kind), ['edit','publish','replace','revoke']);
    await login(editor);
    a.equal((await plan(params)).rows.length,42);
    await a.rejects(db.query("select admin('person', $1)", [{ name: 'Denied' }]), /Недостаточно прав/);
    await login(member);
    await a.rejects(plan(params), /Недостаточно прав/);
    await a.rejects(db.query("select change_shift($1,'revoke',null,$2)", [shift.id,before]), /Недостаточно прав/);
    a.equal((await db.query('select * from audit')).rows.length, 0);
    await db.exec('reset role');
    await db.query('update profiles set active=false where id=$1',[admin]);
    await login(admin);
    await a.rejects(plan(params), /Недостаточно прав/);
    await db.exec('reset role');
    await db.query('update profiles set active=true where id=$1',[admin]);
  });
  await t.test('administrator transfers edit rights; agents are scheduled once per 24 hours', async () => {
    await login(admin);
    await db.query("select admin('editor', jsonb_build_object('id',$1::uuid))",[member]);
    await db.query("select admin('agent',$1)", [{
      name:'Games',topic:'games',instruction:'',mode:'search',enabled:true,keywords:[],excluded:[],sources:[],
    }]);
    await login(editor);
    await a.rejects(plan(), /Недостаточно прав/);
    await a.rejects(db.query('select * from claim_news()'), /permission denied/);
    await login('', 'service_role');
    a.equal((await db.query('select * from claim_news()')).rows.length,1);
    a.equal((await db.query('select * from claim_news()')).rows.length,0);
    await db.query("update agents set last_attempt=now()-interval '24 hours'");
    a.equal((await db.query('select * from claim_news()')).rows.length,1);
    const article = "insert into news(url,source,title,summary,detail,published_at) values('https://test.example/article','RSS','Title','Summary','Detail',now())";
    await db.query(article);
    await a.rejects(db.query(article), /unique constraint/);
  });
});
