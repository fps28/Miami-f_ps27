import { createClient } from '@supabase/supabase-js';
const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
export const db = url && key ? createClient(url, key) : null;

export async function unwrap<T extends { data: unknown; error: { message: string } | null }>(request: PromiseLike<T>): Promise<T['data']> {
  const { data, error } = await request;
  if (error) throw new Error(error.message);
  return data;
}
export const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось выполнить действие';
