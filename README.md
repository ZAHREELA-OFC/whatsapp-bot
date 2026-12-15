# WhatsApp Pair Bot (Baileys)

Multi-user WhatsApp bot with a public pairing dashboard. Anyone opens the
dashboard, enters their number, gets a pairing code, and links their own
WhatsApp. Each number runs as its own session.

## Commands (prefix `.`)
- `.menu` — command list
- `.ping` — speed check
- `.alive` — bot status
- `.time` — Pakistan time
- `.owner` — owner info

Group commands (bot must be group admin; only group admins / bot owner can run them):
- `.tagall` — tag all members
- `.hidetag <text>` — hidden tag all members
- `.kick @user` — remove member (tag or reply)
- `.add 92300xxxxxxx` — add member by number
- `.promote @user` / `.demote @user` — make/remove admin
- `.antilink on/off` — auto-delete link messages from non-admins

Add more functions in `index.js` inside the `commands` object.

## Run locally
```
npm install
npm start
```
Open http://localhost:3000

## Deploy on Heroku
Heroku has no free dynos anymore; the cheapest is the Eco dyno (~$5/month).

1. Create a Heroku account and install the Heroku CLI.
2. In this folder:
   ```
   git init
   git add .
   git commit -m "whatsapp bot"
   heroku create your-bot-name
   git push heroku main
   ```
3. Open `https://your-bot-name.herokuapp.com` — that is the public pairing dashboard.

Optional config vars (Heroku → Settings → Config Vars):
- `BOT_NAME` — bot ka naam
- `OWNER_NAME` — owner ka naam
- `PREFIX` — command prefix (default `.`)
- `OPENAI_API_KEY` — ChatGPT (`.ai` command) ke liye zaroori hai.
  platform.openai.com se API key banao (paid hai, gpt-4o-mini boht sasta hai).
- `OPENAI_MODEL` — default `gpt-4o-mini`

## Zaroori baatein (limits)
- **Sessions:** Pairing sessions `sessions/` folder main save hoti hain.
  Heroku ka filesystem temporary hai — dyno restart par sessions ur sakti
  hain aur users ko dobara pair karna parega. Permanent rakhne ke liye
  MongoDB Atlas (free) ya Heroku Postgres main auth state save karna hoga.
- **Kitne user:** Eco dyno (512MB RAM) par takreeban 10–30 numbers araam se
  chalte hain. Zyada users ke liye bara dyno lena hoga — "unlimited" ek
  chhote dyno par mumkin nahi.
- **Ban risk:** Ye official API nahi hai. Spam ya zyada tez messaging par
  WhatsApp number ban kar sakta hai. Har user apne risk par pair kare.
