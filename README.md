# Shorba demo website

A demo site for a family restaurant in Pune. It is not the restaurant's official website.

| File | What it is |
|---|---|
| `index.html` | Main website |
| `join.html` | Sign-up form that the QR code opens |
| `supabase/functions/signup/index.ts` | Checks each sign-up and saves it |
| `supabase/migrations/` | The locked `customers` table |

The key in `join.html` is Supabase's public key. It can call the signup function but cannot read customers.
