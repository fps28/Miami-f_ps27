import { StrictMode, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Session } from '@supabase/supabase-js';
import { db, unwrap, message } from './api';
import { today, addDay, bounds, localInstant, localInput, format, range } from './time';
import './style.css';

type Person = { id: string; name: string };
type Profile = { id: string; display_name: string; role: 'admin' | 'editor' | 'member'; active: boolean };
type Replacement = { id: string; substitute_id: string; revoked_at: string | null };
type Shift = { id: string; person_id: string; starts: string; ends: string; replacements: Replacement[] };
type Agent = { id: string; name: string; topic: string; last_success: string | null };
type News = { id: string; url: string; source: string; title: string; summary: string; detail: string; published_at: string; discovered: boolean; limited: boolean; news_categories: { agent_id: string }[] };
type Preview = { cycle_minutes: number; rows: { starts: string; ends: string; name: string }[]; revision: number; overlap: number; cut: boolean; cut_end: string | null };
type Source = { kind: 'rss' | 'telegram'; url: string };
type AgentForm = { id?: string; name: string; topic: string; instruction: string; mode: 'sources' | 'search' | 'mixed'; enabled: boolean; keywords: string[]; excluded: string[]; sources: Source[] };
const blankAgent: AgentForm = { name: '', topic: '', instruction: '', mode: 'sources', enabled: false, keywords: [], excluded: [], sources: [] };
const client = () => {
  if (!db) throw new Error('Подключение к базе ещё не настроено');
  return db;
};
const roles = { admin: 'Администратор', editor: 'Редактор нарядов', member: 'Участник' };
const tabs = ['Главная', 'Наряды', 'Новости', 'Настройки'] as const;
type Tab = typeof tabs[number];

function useLoad<T>(read: () => Promise<T>, deps: unknown[]) {
  const [result, setResult] = useState<{ data?: T; error?: string }>({});
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let active = true;
    setResult({});
    read().then(data => { if (active) setResult({ data }); }, error => { if (active) setResult({ error: message(error) }); });
    return () => { active = false; };
  }, [...deps, version]);
  return { ...result, reload: () => setVersion(v => v + 1) };
}
function State<T>({ result, children }: { result: ReturnType<typeof useLoad<T>>; children: (value: T) => ReactNode }) {
  if (result.error) return <div className="panel"><p role="alert">{result.error}</p><button onClick={result.reload}>Повторить</button></div>;
  if (result.data === undefined) return <p className="muted" role="status">Загрузка…</p>;
  return children(result.data);
}
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(task: () => Promise<unknown>) {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (!navigator.onLine) throw new Error('Подключитесь к интернету и повторите действие');
      await task();
    } catch (error) { setError(message(error)); }
    finally { setBusy(false); }
  }
  return { run, busy, notice: error && <p className="error" role="alert">{error}</p> };
}
function Login({ invite }: { invite: boolean }) {
  const action = useAction();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  return <main className="login"><Brand/><form className="panel stack" onSubmit={e => {
    e.preventDefault();
    void action.run(async () => { await unwrap(client().auth.signInWithPassword({ email: email.trim(), password })); });
  }}>
    <h1>Вход в «Сводку»</h1>
    <p className="muted">{invite ? 'Откройте действующую ссылку-приглашение или войдите в аккаунт.' : 'Вход для участников коллектива. За приглашением обратитесь к администратору.'}</p>
    <label>Электронная почта<input type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)}/></label>
    <label>Пароль<input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)}/></label>
    {action.notice}<button className="primary" disabled={action.busy}>Войти</button>
  </form></main>;
}
function SetPassword({ done }: { done: () => void }) {
  const [password, setPassword] = useState('');
  const action = useAction();
  return <main className="login"><Brand/><form className="panel stack" onSubmit={e => {
    e.preventDefault();
    void action.run(async () => { await unwrap(client().auth.updateUser({ password })); done(); });
  }}>
    <h1>Установите пароль</h1><label>Новый пароль<input required minLength={12} autoComplete="new-password" type="password" value={password} onChange={e => setPassword(e.target.value)}/></label>
    {action.notice}<button className="primary" disabled={action.busy}>Сохранить пароль</button>
    <button type="button" onClick={() => void action.run(async () => { await client().auth.signOut(); done(); })}>Выйти</button>
  </form></main>;
}
function Brand() {
  return <div className="brand"><img src="/logo.svg" alt=""/><span>Сводка</span></div>;
}

function App() {
  const [session, setSession] = useState<Session | null>();
  const [authError, setAuthError] = useState('');
  const [online, setOnline] = useState(navigator.onLine);
  const [invite, setInvite] = useState(sessionStorage.getItem('svodka-invite') === '1' || new URLSearchParams(location.search).has('invite'));
  useEffect(() => {
    if (new URLSearchParams(location.search).has('invite')) sessionStorage.setItem('svodka-invite', '1');
    if (!db) return;
    const sync = () => setOnline(navigator.onLine);
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    const { data } = db.auth.onAuthStateChange((_event, next) => setSession(next));
    db.auth.getSession().then(({ error }) => { if (error) { setAuthError(error.message); setSession(null); } });
    return () => { data.subscription.unsubscribe(); window.removeEventListener('online', sync); window.removeEventListener('offline', sync); };
  }, []);
  if (!db) return <main className="login"><Brand/><p className="panel">Для входа требуется подключить Supabase. Инструкция находится в README проекта.</p></main>;
  return <>
    {!online && <div className="offline" role="status">Нет соединения. Общие данные появятся после подключения.</div>}
    {authError && <p className="error" role="alert">{authError}</p>}
    {session === undefined ? <main><p>Проверяем вход…</p></main> : !online ? <main><Brand/></main> :
      session === null ? <Login invite={invite}/> : invite ? <SetPassword done={() => {
        sessionStorage.removeItem('svodka-invite'); history.replaceState(null, '', '/'); setInvite(false);
      }}/> : <Account key={session.user.id} session={session}/>}
  </>;
}

function Account({ session }: { session: Session }) {
  const bootstrap = useLoad(async () => {
    const profile = await unwrap(client().from('profiles').select('*').eq('id', session.user.id).maybeSingle<Profile>());
    if (!profile) return null;
    const [settings, people] = await Promise.all([
      unwrap(client().from('settings').select('zone').single<{ zone: string }>()),
      unwrap(client().from('people').select('*').order('name').returns<Person[]>()),
    ]);
    if (!settings) throw new Error('Часовой пояс недоступен');
    return { profile, zone: settings.zone, people: people ?? [] };
  }, [session.user.id]);
  return <State result={bootstrap}>{data => data ?
    <Dashboard {...data} email={session.user.email ?? ''} refresh={bootstrap.reload}/> :
    <main className="panel"><h1>Доступ закрыт</h1><p>Попросите администратора проверить ваше приглашение.</p><button onClick={() => void client().auth.signOut()}>Выйти</button></main>
  }</State>;
}

function Dashboard({ profile, email, zone, people, refresh }: { profile: Profile; email: string; zone: string; people: Person[]; refresh: () => void }) {
  const [tab, setTab] = useState<Tab>('Главная');
  const [selectedDay, setDay] = useState<string>();
  const [currentDay, setCurrentDay] = useState(() => today(zone));
  useEffect(() => {
    const update = () => setCurrentDay(today(zone));
    update();
    const timer = setInterval(update, 10000);
    return () => clearInterval(timer);
  }, [zone]);
  const day = selectedDay ?? currentDay;
  const chooseDay = (value: string) => setDay(value === currentDay ? undefined : value);
  const [theme, setTheme] = useState(localStorage.getItem('svodka-theme') ?? 'system');
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('svodka-theme', theme);
  }, [theme]);
  return <>
    <main className="screen">
      {tab === 'Главная' && <><Brand/><Schedule day={day} setDay={chooseDay} zone={zone} people={people} editor={false} home/>
        <div className="row"><button onClick={() => setTab('Наряды')}>Календарь нарядов</button><button onClick={() => setTab('Новости')}>Лента новостей</button></div></>}
      {tab === 'Наряды' && <Schedule day={day} setDay={chooseDay} zone={zone} people={people} editor={profile.role === 'admin' || profile.role === 'editor'} audit={profile.role !== 'member'}/>}
      {tab === 'Новости' && <NewsFeed zone={zone}/>}
      {tab === 'Настройки' && <>
        <h1>Настройки</h1><div className="panel stack">
          <div><strong>{profile.display_name}</strong><div className="muted">{email}</div><div>{roles[profile.role]}</div></div>
          <label>Тема<select value={theme} onChange={e => setTheme(e.target.value)}><option value="system">Как в системе</option><option value="light">Светлая</option><option value="dark">Тёмная</option></select></label>
          <span className="muted">Версия {__APP_VERSION__}</span>
          <button onClick={() => void client().auth.signOut()}>Выйти из аккаунта</button>
        </div>
        {profile.role === 'admin' && <Admin zone={zone} refresh={refresh}/>}
      </>}
    </main>
    <nav aria-label="Основные разделы">{tabs.map((label, index) => <button key={label} aria-current={tab === label ? 'page' : undefined} onClick={() => setTab(label)}>
      <span aria-hidden="true">{['⌂','▦','▤','⚙'][index]}</span>{label}
    </button>)}</nav>
  </>;
}

function Schedule({ day, setDay, zone, people, editor, home, audit }: { day: string; setDay: (day: string) => void; zone: string; people: Person[]; editor: boolean; home?: boolean; audit?: boolean }) {
  const [now, setNow] = useState(Date.now());
  const [selected, setSelected] = useState<Shift>();
  const [planner, setPlanner] = useState(false);
  const [historyVersion, setHistoryVersion] = useState(0);
  const shifts = useLoad(async () => {
    const [from, to] = bounds(day, zone);
    return (await unwrap(client().from('shifts').select('id,person_id,starts,ends,replacements(id,substitute_id,revoked_at)')
      .eq('cancelled', false).lt('starts', to).gt('ends', from).order('starts').returns<Shift[]>())) ?? [];
  }, [day, zone]);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 10000);
    return () => clearInterval(id);
  }, []);
  const personName = (id: string) => people.find(p => p.id === id)?.name ?? 'Участник';
  const choose = (next: string) => { if (next) { setSelected(undefined); setDay(next); } };
  return <section className="stack">
    <header><p className="muted">{zone}</p><h1>{day === today(zone) ? 'Наряды на сегодня' : 'Наряды на день'}</h1></header>
    <div className="date-controls">
      <button aria-label="Предыдущий день" onClick={() => choose(addDay(day, -1))}>‹</button>
      <input type="date" aria-label="Дата нарядов" value={day} onChange={e => choose(e.target.value)}/>
      <button aria-label="Следующий день" onClick={() => choose(addDay(day, 1))}>›</button>
      {!home && <button onClick={() => choose(today(zone))}>Сегодня</button>}
    </div>
    <State result={shifts}>{rows => rows.length ? <ul className="shift-list">{rows.map(row => {
      const rep = row.replacements.find(r => !r.revoked_at);
      const current = Date.parse(row.starts) <= now && now < Date.parse(row.ends);
      return <li key={row.id} className={current ? 'panel current' : 'panel'}>
        <div className="row between"><span className="muted">{range(row.starts, row.ends, zone)}</span>{current && <span className="tag">Сейчас</span>}</div>
        <strong>{personName(rep?.substitute_id ?? row.person_id)}</strong>
        {rep && <p className="muted">Замена · по графику {personName(row.person_id)}</p>}
        {editor && Date.parse(row.ends) > now && <button onClick={() => setSelected(row)}>Изменить наряд</button>}
      </li>;
    })}</ul> : <p className="panel muted">На этот день наряды ещё не опубликованы.</p>}</State>
    {selected && editor && <ShiftEdit key={selected.id} shift={selected} people={people} zone={zone} done={() => { setSelected(undefined); shifts.reload(); setHistoryVersion(v => v + 1); }} close={() => setSelected(undefined)}/>}
    {editor && <><button className="primary" onClick={() => setPlanner(v => !v)}>{planner ? 'Закрыть форму' : 'Новый цикл или продление'}</button>
      {planner && <Planner zone={zone} people={people} done={() => { setPlanner(false); shifts.reload(); setHistoryVersion(v => v + 1); }}/>}</>}
    {audit && <History key={historyVersion} zone={zone}/>}
  </section>;
}

type CycleRow = { key: string; personId: string; hours: string; minutes: string };
const newCycleRow = (): CycleRow => ({ key: crypto.randomUUID(), personId: '', hours: '4', minutes: '0' });
const rowMinutes = (row: CycleRow) => Number(row.hours) * 60 + Number(row.minutes);
const durationLabel = (minutes: number) => `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
const previewPage = 100;

function Planner({ zone, people, done }: { zone: string; people: Person[]; done: () => void }) {
  const [mode, setMode] = useState('new');
  const [start, setStart] = useState('');
  const [days, setDays] = useState(7);
  const [roster, setRoster] = useState(() => [newCycleRow()]);
  const [visible, setVisible] = useState(previewPage);
  const [preview, setPreview] = useState<Preview>();
  const [request, setRequest] = useState('');
  const [accept, setAccept] = useState(false);
  const action = useAction();
  const reset = () => { setPreview(undefined); setAccept(false); setVisible(previewPage); };
  function updateRoster(next: CycleRow[]) {
    setRoster(next);
    reset();
  }
  function updateRow(index: number, patch: Partial<CycleRow>) {
    updateRoster(roster.map((row, n) => n === index ? { ...row, ...patch } : row));
  }
  function moveRow(index: number, direction: number) {
    const next = [...roster];
    [next[index], next[index + direction]] = [next[index + direction], next[index]];
    updateRoster(next);
  }
  const total = roster.reduce((sum, row) => sum + rowMinutes(row), 0);
  const durationsValid = roster.every(row => {
    const value = rowMinutes(row);
    return Number.isInteger(value) && value >= 15 && value <= 1440;
  });
  const params = () => ({
    p_start: mode === 'new' ? localInstant(start, zone) : null,
    p_days: days,
    p_roster: mode === 'new' ? roster.map(row => row.personId) : [],
    p_minutes: mode === 'new' ? roster.map(rowMinutes) : [],
    p_mode: mode,
  });
  async function calculate(publication?: { p_cut: boolean; p_revision: number; p_request: string }) {
    const { p_minutes, ...legacy } = { ...params(), ...publication };
    const response = await client().rpc('plan_flexible', { ...legacy, p_minutes });
    if (!response.error) return response.data;
    if (response.error.code !== 'PGRST202') throw new Error(response.error.message);
    // Cloudflare and Supabase can be upgraded independently.
    if (mode === 'new' && (p_minutes.length !== 4 || p_minutes.some(value => value !== 240))) {
      throw new Error('Для гибкого цикла примените миграцию Supabase 202611270003.');
    }
    const result = await unwrap(client().rpc('plan', legacy));
    return result && { ...result, cycle_minutes: 960 };
  }
  return <form className="panel stack" onSubmit={e => {
    e.preventDefault();
    void action.run(async () => {
      reset();
      const result = await calculate() as Preview | null;
      if (!result) throw new Error('Нет результата расчёта');
      setPreview(result); setRequest(crypto.randomUUID());
    });
  }}>
    <h2>Планирование</h2>
    <fieldset className="stack" disabled={action.busy}><legend>Параметры графика</legend>
    <label>Режим<select value={mode} onChange={e => { setMode(e.target.value); reset(); }}><option value="new">Новый цикл</option><option value="extend">Продление цикла</option></select></label>
    {mode === 'new' && <>
      {people.length === 0 && <p className="muted">Сначала добавьте кодовые имена в справочник.</p>}
      <p className="muted">От 15 минут до 24 часов на каждого.</p>
      {roster.map((row, index) => <fieldset className="stack cycle-person" key={row.key}>
        <legend>Участник {index + 1}</legend>
        <label>Кодовое имя<select required value={row.personId} onChange={e => updateRow(index, { personId: e.target.value })}>
          <option value="">Выберите кодовое имя</option>
          {people.map(p => <option key={p.id} value={p.id} disabled={row.personId !== p.id && roster.some(other => other.personId === p.id)}>{p.name}</option>)}
        </select></label>
        <div className="duration-fields">
          <label>Часы<input type="number" min="0" max="24" step="1" inputMode="numeric" value={row.hours} onChange={e => updateRow(index, { hours: e.target.value })}/></label>
          <label>Минуты<input type="number" min="0" max="59" step="1" inputMode="numeric" value={row.minutes} onChange={e => updateRow(index, { minutes: e.target.value })}/></label>
        </div>
        <div className="row">
          <button type="button" disabled={index === 0} aria-label={`Поднять участника ${index + 1}`} onClick={() => moveRow(index, -1)}>↑ Выше</button>
          <button type="button" disabled={index === roster.length - 1} aria-label={`Опустить участника ${index + 1}`} onClick={() => moveRow(index, 1)}>↓ Ниже</button>
          <button type="button" disabled={roster.length === 1} aria-label={`Удалить участника ${index + 1}`} onClick={() => updateRoster(roster.filter((_, n) => n !== index))}>Удалить</button>
        </div>
      </fieldset>)}
      <button type="button" disabled={roster.length >= people.length} onClick={() => updateRoster([...roster, newCycleRow()])}>Добавить участника</button>
      <p aria-live="polite">Полный цикл · {durationLabel(total)}</p>
      {!durationsValid && <p className="error">Проверьте длительность каждого наряда.</p>}
      <label>Начало по времени коллектива<input type="datetime-local" step="1" required value={start} onChange={e => { setStart(e.target.value); reset(); }}/></label>
    </>}
    <label>Период<select value={days} onChange={e => { setDays(Number(e.target.value)); reset(); }}>{[7,14,30].map(n => <option key={n} value={n}>{n} дней</option>)}</select></label>
    <button disabled={action.busy || (mode === 'new' && (!durationsValid || people.length === 0))}>Рассчитать</button></fieldset>
    {action.notice}
    {preview && <>
      <h3>Предпросмотр · {preview.rows.length} нарядов</h3>
      {mode === 'extend' && <p>Полный цикл · {durationLabel(preview.cycle_minutes)}</p>}
      {preview.overlap > 0 && <p className="error">График заменит {preview.overlap} ранее назначенных нарядов с выбранного момента. История сохранится.</p>}
      {preview.cut && <p className="error">Новый цикл начнётся посреди наряда. Подтвердите досрочное завершение или перенесите начало.</p>}
      {preview.cut_end && <button type="button" onClick={() => { setStart(localInput(preview.cut_end!, zone)); reset(); }}>Перенести на {format(preview.cut_end, zone)}</button>}
      <ol className="preview">{preview.rows.slice(0, visible).map(row => <li key={row.starts}>{range(row.starts, row.ends, zone)} · {row.name}</li>)}</ol>
      {visible < preview.rows.length && <button type="button" onClick={() => setVisible(n => n + previewPage)}>Показать ещё · {visible} из {preview.rows.length}</button>}
      <label className="check"><input type="checkbox" checked={accept} onChange={e => setAccept(e.target.checked)}/>{preview.cut ? 'Подтверждаю досрочное завершение и переход на новый цикл' : 'Подтверждаю публикацию этого графика'}</label>
      <button type="button" className="primary" disabled={action.busy || !accept} onClick={() => void action.run(async () => {
        await calculate({ p_cut: preview.cut, p_revision: preview.revision, p_request: request });
        done();
      })}>Опубликовать</button>
    </>}
  </form>;
}

function ShiftEdit({ shift, people, zone, done, close }: { shift: Shift; people: Person[]; zone: string; done: () => void; close: () => void }) {
  const rep = shift.replacements.find(r => !r.revoked_at);
  const [kind, setKind] = useState(rep ? 'revoke' : 'replace');
  const [person, setPerson] = useState('');
  const [start, setStart] = useState(localInput(shift.starts, zone));
  const [end, setEnd] = useState(localInput(shift.ends, zone));
  const [preview, setPreview] = useState<{ kind: string; person: string | null; starts: string | null; ends: string | null }>();
  const action = useAction();
  return <form className="panel stack" onSubmit={e => {
    e.preventDefault();
    void action.run(async () => setPreview({ kind, person: person || null, starts: kind === 'edit' ? localInstant(start, zone) : null, ends: kind === 'edit' ? localInstant(end, zone) : null }));
  }}>
    <h2>Изменение наряда</h2><p>{range(shift.starts, shift.ends, zone)}</p>
    <label>Действие<select value={kind} onChange={e => { setKind(e.target.value); setPreview(undefined); }}>
      {rep ? <option value="revoke">Отменить замену</option> : <><option value="replace">Назначить замену</option>{Date.parse(shift.starts) > Date.now() && <option value="edit">Исправить назначение</option>}</>}
    </select></label>
    {!rep && <label>Кодовое имя<select required value={person} onChange={e => { setPerson(e.target.value); setPreview(undefined); }}>
      <option value="">Выберите человека</option>{people.filter(p => kind === 'edit' || p.id !== shift.person_id).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
    </select></label>}
    {kind === 'edit' && <>
      <p className="muted">Можно изменить весь интервал или его часть. Остальное время останется за исходным участником.</p>
      <label>Начало<input type="datetime-local" step="1" required value={start} onChange={e => { setStart(e.target.value); setPreview(undefined); }}/></label>
      <label>Конец<input type="datetime-local" step="1" required value={end} onChange={e => { setEnd(e.target.value); setPreview(undefined); }}/></label>
    </>}
    <div className="row"><button type="button" onClick={close}>Закрыть</button><button disabled={action.busy}>Предпросмотр</button></div>
    {action.notice}
    {preview && <>
      <p>{preview.kind === 'revoke' ? 'Будет возвращено исходное назначение.' : people.find(p => p.id === preview.person)?.name}
        {preview.starts && preview.ends && ' · ' + range(preview.starts, preview.ends, zone)}</p>
      <button type="button" className="primary" disabled={action.busy} onClick={() => void action.run(async () => {
        await unwrap(client().rpc('change_shift', {
          p_id: shift.id, p_action: preview.kind, p_person: preview.person,
          p_before: { person: shift.person_id, starts: shift.starts, ends: shift.ends, replacement: rep?.id ?? null },
          p_start: preview.starts, p_end: preview.ends,
        }));
        done();
      })}>Подтвердить</button>
    </>}
  </form>;
}

function History({ zone }: { zone: string }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={e => setOpen(e.currentTarget.open)} className="panel"><summary>История изменений</summary>{open && <HistoryItems zone={zone}/>}</details>;
}
function HistoryItems({ zone }: { zone: string }) {
  const result = useLoad(() => unwrap(client().from('audit').select('*').order('id', { ascending: false }).limit(50)), []);
  const kinds: Record<string, string> = { publish: 'Публикация', cycle_transition: 'Смена цикла', replace: 'Замена', revoke: 'Отмена замены', edit: 'Правка наряда' };
  return <State result={result}>{rows => rows?.length ? <ul className="stack">{rows.map(row => <li key={row.id}>
    <strong>{kinds[row.kind] ?? row.kind}</strong> · {format(row.at, zone)}<small>Редактор {row.actor}</small>
    <details><summary>Данные изменения</summary><pre>{JSON.stringify(row.details, null, 2)}</pre></details>
  </li>)}</ul> : <p>Изменений пока нет.</p>}</State>;
}

function relatedNews(items: News[]) {
  const groups = new Map<string, News[]>();
  for (const item of items) {
    const title = item.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const key = title.length < 36 ? item.id : item.published_at.slice(0, 10) + ' ' + title;
    const matches = groups.get(key);
    if (matches) matches.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

function NewsFeed({ zone }: { zone: string }) {
  const [category, setCategory] = useState('');
  const agents = useLoad(() => unwrap(client().from('agents').select('id,name,topic,last_success').order('name').returns<Agent[]>()), []);
  const news = useLoad(async () => {
    const request = client().from('news').select('*,news_categories!inner(agent_id)');
    if (category) request.eq('news_categories.agent_id', category);
    return unwrap(request.order('published_at', { ascending: false }).limit(80).returns<News[]>());
  }, [category]);
  return <section className="stack">
    <h1>Новости</h1>
    <State result={agents}>{items => {
      const latest = items?.filter(a => !category || category === a.id).flatMap(a => a.last_success ? [Date.parse(a.last_success)] : []);
      return <><label>Категория<select value={category} onChange={e => setCategory(e.target.value)}><option value="">Все категории</option>{items?.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        <p className="muted">{latest?.length ? 'Последнее успешное обновление · ' + format(new Date(Math.max(...latest)).toISOString(), zone) : 'Успешных обновлений пока нет'}</p></>;
    }}</State>
    <State result={news}>{rows => rows?.length ? relatedNews(rows).map(([item, ...related]) => <article key={item.id} className="panel stack">
      <p className="muted">{[...new Set([item, ...related].flatMap(n => n.news_categories.map(c => agents.data?.find(a => a.id === c.agent_id)?.name)).filter(Boolean))].join(' · ')}</p>
      <h2>{item.title}</h2><p>{item.summary}</p>
      <small>{item.source} · {item.discovered ? 'Найдено ' : ''}{format(item.published_at, zone)}</small>
      <details><summary>Подробная сводка</summary><p>{item.detail}</p>{item.limited && <small>Ограниченный режим · данные из доступного описания</small>}</details>
      <a href={item.url} rel="noopener noreferrer" target="_blank">Открыть оригинал ↗</a>
      {related.length > 0 && <details><summary>Материалы с тем же заголовком</summary><ul>
        {related.map(other => <li key={other.id}><a href={other.url} rel="noopener noreferrer" target="_blank">{other.source}</a> · {format(other.published_at, zone)}</li>)}
      </ul></details>}
    </article>) : <p className="panel muted">Свежих материалов пока нет.</p>}</State>
  </section>;
}

function Admin({ zone, refresh }: { zone: string; refresh: () => void }) {
  return <section className="stack">
    <h2>Управление</h2>
    <AdminPeople zone={zone} refresh={refresh}/>
    <AdminNews zone={zone}/>
  </section>;
}
function AdminPeople({ zone, refresh }: { zone: string; refresh: () => void }) {
  const users = useLoad(() => unwrap(client().from('profiles').select('*').order('display_name').returns<Profile[]>()), []);
  const [person, setPerson] = useState('');
  const [newZone, setZone] = useState(zone);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [inviteUrl, setInviteUrl] = useState('');
  const [confirmed, setConfirmed] = useState('');
  const action = useAction();
  const admin = (p_action: string, p_data: object) => unwrap(client().rpc('admin', { p_action, p_data }));
  const handle = (e: FormEvent, task: () => Promise<unknown>) => { e.preventDefault(); void action.run(task); };
  return <div className="panel stack">
    <h3>Участники и наряды</h3>
    <State result={users}>{rows => <ul className="stack plain">{rows?.map(user => <li key={user.id} className="stack list-item">
      <strong>{user.display_name}</strong><small>{user.active ? roles[user.role] : 'Доступ отключён'}</small>
      {user.role !== 'admin' && <div className="row">
        <button disabled={action.busy} onClick={() => { setConfirmed(''); void action.run(async () => {
          if (!window.confirm(user.active ? 'Отключить доступ этого участника?' : 'Вернуть доступ этому участнику?')) return;
          await admin('active', { id: user.id, active: !user.active }); users.reload();
        }); }}>{user.active ? 'Отключить доступ' : 'Вернуть доступ'}</button>
        {user.active && user.role === 'member' && <button disabled={action.busy} onClick={() => setConfirmed(user.id)}>Назначить редактором</button>}
      </div>}
      {confirmed === user.id && <div className="stack"><p>Новый редактор получит право публиковать наряды. Предыдущий редактор станет участником.</p>
        <button disabled={action.busy} onClick={() => void action.run(async () => {
          await admin('editor', { id: user.id }); setConfirmed(''); users.reload();
        })}>Подтвердить назначение</button></div>}
    </li>)}</ul>}</State>
    <form className="stack" onSubmit={e => handle(e, async () => {
      setInviteUrl('');
      const result = await unwrap(client().functions.invoke<{ url: string }>('invite', { body: { email, name } }));
      if (!result) throw new Error('Ссылка не создана');
      setInviteUrl(result.url); users.reload(); setEmail(''); setName('');
    })}>
      <h3>Приглашение</h3>
      <label>Имя в профиле<input value={name} onChange={e => setName(e.target.value)} maxLength={100} required/></label>
      <label>Электронная почта<input type="email" value={email} onChange={e => setEmail(e.target.value)} required/></label>
      <button disabled={action.busy}>Создать ссылку</button>
      {inviteUrl && <label>Одноразовая ссылка. Передайте её участнику лично.<input readOnly value={inviteUrl} onFocus={e => e.target.select()}/></label>}
    </form>
    <form className="stack" onSubmit={e => handle(e, async () => { await admin('person', { name: person }); refresh(); })}>
      <label>Новое кодовое имя<input required maxLength={100} value={person} onChange={e => setPerson(e.target.value)}/></label>
      <button disabled={action.busy}>Добавить в справочник</button>
    </form>
    <form className="stack" onSubmit={e => handle(e, async () => {
      if (!window.confirm('Изменить часовой пояс отображения всех нарядов?')) return;
      await admin('zone', { zone: newZone.trim() }); refresh();
    })}>
      <label>Часовой пояс коллектива<input required value={newZone} onChange={e => setZone(e.target.value)}/></label>
      <button disabled={action.busy || newZone === zone}>Сохранить часовой пояс</button>
    </form>
    {action.notice}
  </div>;
}

function AdminNews({ zone }: { zone: string }) {
  const agents = useLoad(() => unwrap(client().from('agents').select('id,name,topic,last_success').order('name').returns<Agent[]>()), []);
  const runs = useLoad(() => unwrap(client().from('news_runs').select('*,agents(name)').order('id', { ascending: false }).limit(30)), []);
  const [form, setForm] = useState<AgentForm>();
  const [refreshes, setRefreshes] = useState<Record<string, { busy: boolean; label: string; error?: boolean }>>({});
  function setRefresh(id: string, result: { busy: boolean; label: string; error?: boolean }) {
    setRefreshes(current => ({ ...current, [id]: result }));
  }
  async function refreshAgent(id: string) {
    if (refreshes[id]?.busy) return;
    setRefresh(id, { busy: true, label: 'Обновляем новости…' });
    try {
      const { data, error } = await client().functions.invoke<{ status: 'success' | 'partial' | 'error'; detail: string }>('news/manual', {
        body: { agent_id: id },
      });
      if (error) {
        const response = 'context' in error ? error.context : null;
        const failure = response instanceof Response ? await response.json().catch(() => null) : null;
        throw new Error(typeof failure?.error === 'string' ? failure.error : 'Не удалось связаться с обработчиком новостей.');
      }
      if (!data || !['success', 'partial', 'error'].includes(data.status)) throw new Error('Проверьте, что Edge Function news обновлена.');
      const label = { success: 'Обновлено', partial: 'Обновлено частично', error: 'Ошибка обновления' }[data.status];
      setRefresh(id, { busy: false, label: label + ' · ' + data.detail, error: data.status === 'error' });
      agents.reload();
    } catch (error) {
      setRefresh(id, { busy: false, label: message(error), error: true });
    } finally {
      runs.reload();
    }
  }
  const action = useAction();
  const admin = (p_action: string, p_data: object) => unwrap(client().rpc('admin', { p_action, p_data }));
  const selectAgent = (id: string) => void action.run(async () => {
    const [agent, sources] = await Promise.all([
      admin('get_agent', { id }) as Promise<AgentForm | null>,
      unwrap(client().from('sources').select('kind,url').eq('agent_id', id).returns<Source[]>()),
    ]);
    if (!agent) throw new Error('Агент не найден');
    setForm({ ...agent, sources: sources ?? [] });
  });
  return <div className="panel stack">
    <h3>Новостные агенты</h3>
    <p className="muted">Включённые агенты обновляются раз в 24 часа. Возможны задержки.</p>
    <State result={agents}>{items => <div className="stack">{items?.map(a => <section key={a.id} className="stack list-item" aria-label={a.name}>
      <div className="row">
        <button disabled={action.busy} onClick={() => selectAgent(a.id)}>{a.name}</button>
        <button disabled={refreshes[a.id]?.busy} onClick={() => void refreshAgent(a.id)}>
          {refreshes[a.id]?.busy ? 'Обновляем…' : 'Обновить сейчас'}
        </button>
      </div>
      <div role="status" className={refreshes[a.id]?.error ? 'error' : 'muted'}>{refreshes[a.id]?.label}</div>
    </section>)}</div>}</State>
    <button disabled={action.busy} onClick={() => setForm(blankAgent)}>Новый агент</button>
    {form && <AgentEditor key={form.id ?? 'new'} initial={form} close={() => setForm(undefined)} save={data => action.run(async () => {
      await admin('agent', data); setForm(undefined); agents.reload();
    })} busy={action.busy}/>}
    {action.notice}
    <details><summary>Диагностика обновлений</summary>
      <State result={runs}>{rows => rows?.length ? <ul className="stack">{rows.map(row => <li key={row.id}><strong>{row.agents?.name}</strong> · {format(row.started, zone)}{row.trigger_kind === 'manual' && ' · вручную'}<p>{({ success: 'Успешно', partial: 'Частично', error: 'Ошибка', running: 'В работе' } as Record<string, string>)[row.status] ?? row.status} · {row.detail}</p></li>)}</ul> : <p>Запусков ещё нет.</p>}</State>
      <button onClick={runs.reload}>Обновить диагностику</button>
    </details>
  </div>;
}
const split = (value: string) => value.split(',').map(x => x.trim()).filter(Boolean).slice(0, 20);
function AgentEditor({ initial, close, save, busy }: { initial: AgentForm; close: () => void; save: (data: AgentForm) => Promise<void>; busy: boolean }) {
  const [form, setForm] = useState(initial);
  const [keywords, setKeywords] = useState(initial.keywords.join(', '));
  const [excluded, setExcluded] = useState(initial.excluded.join(', '));
  const patch = (value: Partial<AgentForm>) => setForm(f => ({ ...f, ...value }));
  function updateSource(index: number, value: Partial<Source>) {
    patch({ sources: form.sources.map((s, i) => i === index ? { ...s, ...value } : s) });
  }
  return <form className="stack" onSubmit={e => {
    e.preventDefault();
    void save({ ...form, keywords: split(keywords), excluded: split(excluded), sources: form.sources.map(s => ({ ...s, url: s.url.trim() })) });
  }}>
    <label>Название<input maxLength={100} required value={form.name} onChange={e => patch({ name: e.target.value })}/></label>
    <label>Тема или поисковый запрос<input maxLength={200} required value={form.topic} onChange={e => patch({ topic: e.target.value })}/></label>
    <label>Инструкция по отбору<textarea maxLength={2000} value={form.instruction} onChange={e => patch({ instruction: e.target.value })}/></label>
    <p className="muted">Инструкция применяется с подключённой моделью. В базовом режиме действуют ключевые слова и исключения.</p>
    <label>Ключевые слова через запятую<input maxLength={500} value={keywords} onChange={e => setKeywords(e.target.value)}/></label>
    <label>Исключения через запятую<input maxLength={500} value={excluded} onChange={e => setExcluded(e.target.value)}/></label>
    <label>Режим<select value={form.mode} onChange={e => patch({ mode: e.target.value as AgentForm['mode'] })}>
      <option value="sources">Выбранные источники</option><option value="search">Тематический поиск</option><option value="mixed">Смешанный</option>
    </select></label>
    {form.mode !== 'search' && <>
      {form.sources.map((source, index) => <fieldset key={index} className="stack">
        <legend>Источник {index + 1}</legend>
        <label>Тип<select value={source.kind} onChange={e => updateSource(index, { kind: e.target.value as Source['kind'] })}><option value="rss">RSS / Atom</option><option value="telegram">Telegram</option></select></label>
        <label>{source.kind === 'rss' ? 'HTTPS-адрес ленты' : 'Имя открытого канала без @'}<input required maxLength={2048} type={source.kind === 'rss' ? 'url' : 'text'} value={source.url} onChange={e => updateSource(index, { url: e.target.value })}/></label>
        <button type="button" onClick={() => patch({ sources: form.sources.filter((_, i) => i !== index) })}>Удалить источник</button>
      </fieldset>)}
      <button type="button" disabled={form.sources.length >= 8} onClick={() => patch({ sources: [...form.sources, { kind: 'rss', url: '' }] })}>Добавить источник</button>
    </>}
    <label className="check"><input type="checkbox" checked={form.enabled} onChange={e => patch({ enabled: e.target.checked })}/>Включён</label>
    <div className="row"><button type="button" onClick={close}>Закрыть</button><button disabled={busy} className="primary">Сохранить агента</button></div>
  </form>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><App/></StrictMode>);
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(console.error));
}
