import { createClient } from '@supabase/supabase-js'
export const sb = createClient(import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_SUPABASE_KEY)
// Lê todas as linhas de uma consulta, por páginas (o servidor devolve no máximo 1000 de cada vez).
// `consulta` é uma função que devolve a consulta já com select/filtros/ordem, ex.: () => sb.from('t').select('*').order('id')
export async function sbTodas(consulta, porPagina = 1000) {
  const todas = [];
  for (let de = 0; ; de += porPagina) {
    const { data, error } = await consulta().range(de, de + porPagina - 1);
    if (error) return { data: null, error };
    todas.push(...(data || []));
    if (!data || data.length < porPagina) return { data: todas, error: null };
  }
}
