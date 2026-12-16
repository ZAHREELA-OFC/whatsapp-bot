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

Downloader / sticker / AI:
- `.yt <link ya naam>` — YouTube video download
- `.yta <link ya naam>` — YouTube audio (MP3)
- `.tiktok <link>` — TikTok video bina watermark
- `.sticker` — photo par reply karke sticker banao
- `.ai <sawal>` — ChatGPT jawab (OPENAI_API_KEY zaroori hai)

Downloader limit: 15MB / 15 minute se bari file WhatsApp par nahi jati,
bot khud bata deta hai.

Add more functions in `index.js` inside the `commands` object.

## Run locally
```
npm install
npm start
```
Open http://localhost:3000

## Deploy on Heroku
Heroku has no free dynos anymore; the cheapest is the Eco dyno (~$5/month).

Repo pehle se GitHub par hai (private): `ZAHREELA-OFC/whatsapp-bot`.
Heroku ko seedha GitHub se connect karo, CLI ki zaroorat nahi:

1. heroku.com par account banao / login karo (card lagega, Eco dyno paid hai).
2. Dashboard → **New → Create new app** → app ka naam rakho (maslan
   `zahreela-whatsapp-bot`) → Create app.
3. App khulne par **Deploy** tab → Deployment method main **GitHub** chuno →
   Connect to GitHub → `whatsapp-bot` repo search karke **Connect** dabao.
4. Neeche **Manual deploy** main branch `main` chuno → **Deploy Branch**.
   (Chaho to **Enable Automatic Deploys** bhi on kar do — phir GitHub par
   har push khud Heroku par deploy ho jayega.)
5. Deploy ho jaye to **Resources** tab main `web` dyno ON confirm karo aur
   Eco dyno select karo.
6. **Settings → Config Vars** main neeche wale vars lagao (khaas kar
   `OPENAI_API_KEY`, warna `.ai` command nahi chalegi).
7. **Open app** dabao — jo page khulega wahi public pairing dashboard hai.
   Us ka link jis ko doge, wo apna number pair kar sakega.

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
