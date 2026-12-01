$env:DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:5434/credito_sur_test?schema=public"
Set-Location "c:\Users\ACER\Desktop\Creditos del Sur\credito-sur_backend"
npx ts-node --project tsconfig.json --transpile-only scripts\reproducir-escenarios.ts
