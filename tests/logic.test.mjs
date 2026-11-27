import { test } from 'node:test';
import { strict as a } from 'node:assert';
import { bounds, addDay, localInstant, range } from '../src/time.ts';
import { pick, canonicalUrl, summarize } from '../supabase/functions/news/processing.ts';
test('Calendar shows a cross-midnight shift on both days and respects DST', () => {
  const start = localInstant('2026-11-28T22:00','Europe/Moscow');
  const end = localInstant('2026-11-29T02:00','Europe/Moscow');
  for (const day of ['2026-11-28','2026-11-29']) {
    const [from,to] = bounds(day,'Europe/Moscow');
    a.ok(start < to && end > from);
  }
  a.match(range(start,end,'Europe/Moscow'), /28.*22:00.*29.*02:00/);
  a.equal(addDay('2026-12-31',1),'2027-01-01');
  for (const [day,hours] of [['2026-03-29',23],['2026-10-25',25]]) {
    const [from,to] = bounds(day,'Europe/Amsterdam');
    a.equal((Date.parse(to)-Date.parse(from))/3600000,hours);
  }
  a.throws(() => localInstant('2026-10-25T02:30','Europe/Amsterdam'),RangeError);
  a.throws(() => localInstant('2026-03-29T02:30','Europe/Amsterdam'),RangeError);
});
test('News deduplicates URLs and filters age, excludes and unsupported URLs', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  const agent = { keywords:['игра'], excluded:['слух'] };
  const item = { title:'Вышла игра', text:'Описание', url:'https://example.org/a?utm_source=rss', date:'2026-11-29T08:00:00Z' };
  a.deepEqual(pick([item,{...item,url:'https://example.org/a#duplicate'},
    {...item,url:'https://example.org/b',title:'Слух: игра'},
    {...item,url:'https://example.org/c',date:'2026-11-22T00:00:00Z'},
    {...item,url:'javascript:alert(1)'}],agent,now).map(x=>x.url),['https://example.org/a']);
  a.throws(() => canonicalUrl('https://user@example.org/'));
});
test('Unavailable model falls back to available source description; missing text stays missing', async () => {
  const item = {text:'Подтверждённый в источнике текст.'};
  const result = await summarize(item, {}, async () => { throw Error('quota'); });
  a.equal(result.limited,true);
  a.equal(result.detail,item.text);
  a.match((await summarize({text:''},{})).summary,/только заголовок/);
  a.equal(await summarize(item,{},async () => ({ include:false })), null);
});
