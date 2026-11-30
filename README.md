# InGate online — Vercel + Supabase

Supabase project: ingate-online (https://uuxwnjmikcfxdteqzaek.supabase.co) — database tables already created.

## Deploy (2 minutes, from this folder)
    npm i -g vercel
    vercel login
    vercel link 
    vercel env add SUPABASE_URL production            # https://uuxwnjmikcfxdteqzaek.supabase.co
    vercel env add SUPABASE_SERVICE_ROLE_KEY production   # Supabase > Project Settings > API Keys > service_role (secret)
    vercel env add ACCESS_CODE production            # the code your team types once per device
    vercel --prod

Never put the service_role key in index.html or commit it to GitHub. 
Note: Vercel limits one request to ~4.5 MB.
