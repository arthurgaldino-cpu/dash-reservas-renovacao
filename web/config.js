// Preencha com os dados do seu projeto Supabase (Project Settings > API).
// A "anon key" é pública por design: quem protege os dados é o login + RLS.
window.DASH_CONFIG = {
  SUPABASE_URL: 'https://SEU-PROJETO.supabase.co',
  SUPABASE_ANON_KEY: 'COLE-A-ANON-KEY-AQUI',
  HUBSPOT_PORTAL_ID: '51904919',
  PIPELINES: {
    reservas: ['959041329', '934984222'], // Funil de Vendas Yuca, (Vendas) Moradia Flexível
    renovacao: ['964548995'],             // Renovação
  },
};
