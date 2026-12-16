<div align="center">

# 🤖 WhatsApp Pair Bot

### Multi-User WhatsApp Bot with Public Pairing Dashboard

*Apna number pair karo, bot apne WhatsApp par lagao — koi setup nahi, sirf ek code.*

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Baileys](https://img.shields.io/badge/Baileys-WhatsApp%20MD-25D366?style=for-the-badge&logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![Heroku](https://img.shields.io/badge/Deploy-Heroku-430098?style=for-the-badge&logo=heroku&logoColor=white)](https://heroku.com)
[![License](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](#license)

</div>

---

## ✨ Features

- 🌐 **Public Pairing Dashboard** — koi bhi apna number likhe, pairing code le, aur bot apne WhatsApp par laga le
- 👥 **Multi-User** — har number ki alag session, sab ke bot ek saath chalte hain
- 🔄 **Auto Reconnect** — connection drop ho to khud wapis jud jata hai
- 🧠 **AI Chat** — ChatGPT se sawal-jawab (`.ai`)
- ⬇️ **Downloader** — YouTube video/audio aur TikTok bina watermark
- 🎨 **Sticker Maker** — photo se sticker ek command main
- 👑 **Group Management** — tagall, kick/add, promote/demote, antilink protection

---

## 🚀 Deploy on Heroku

[![Deploy to Heroku](https://www.herokucdn.com/deploy/button.svg)](https://heroku.com/deploy?template=https://github.com/ZAHREELA-OFC/whatsapp-bot)

**Ya manually:**

1. [Heroku](https://heroku.com) par login karo → **New** → **Create new app**
2. **Deploy** tab → **GitHub** connect karo → `whatsapp-bot` repo select karo
3. **Deploy Branch** dabao — config vars deploy ke waqt khud maang lega
4. App kholo, apna number likho, pairing code lo ✅

> ⚠️ Heroku ka free plan ab nahi raha. Sab se sasta **Eco dyno (~$5/month)** hai,
> jis par takreeban **10–30 numbers** araam se chalte hain.

---

## 📱 Pair Kaise Karein

1. Dashboard kholo, apna WhatsApp number country code ke sath likho (maslan `923001234567`)
2. **Pairing Code Lo** dabao — 8-digit code milega
3. WhatsApp → **Settings** → **Linked Devices** → **Link a Device**
4. **Link with phone number instead** → code likho
5. Bot connect ho jayega — `.menu` likh kar check karo 🎉

---

## 📜 Commands

### General
| Command | Kaam |
|---|---|
| `.menu` | Command list |
| `.ping` | Bot speed check |
| `.alive` | Bot online hai ya nahi |
| `.time` | Pakistan time |
| `.owner` | Owner info |

### Group (Admin Only)
| Command | Kaam |
|---|---|
| `.tagall` | Sab members ko tag |
| `.hidetag <text>` | Chhupa tag sab ko |
| `.kick @user` | Member nikalo |
| `.add 92300xxxxxxx` | Member add karo |
| `.promote @user` | Admin banao |
| `.demote @user` | Admin hatao |
| `.antilink on/off` | Link protection |

> Group commands ke liye **bot ka group admin hona zaroori hai.**

### Downloader & Media
| Command | Kaam |
|---|---|
| `.yt <link ya naam>` | YouTube video download |
| `.yta <link ya naam>` | YouTube audio (MP3) |
| `.tiktok <link>` | TikTok video bina watermark |
| `.sticker` | Photo par reply karke sticker banao |

> Limit: 15MB / 15 minute se bari file WhatsApp par nahi jati.

### AI
| Command | Kaam |
|---|---|
| `.ai <sawal>` | ChatGPT se poochho |

---

## ⚙️ Config Vars

| Variable | Zaroori | Default | Matlab |
|---|---|---|---|
| `BOT_NAME` | Nahi | `Froza Bot` | Bot ka naam |
| `OWNER_NAME` | Nahi | `Abdullah` | Owner ka naam |
| `PREFIX` | Nahi | `.` | Command prefix |
| `OPENAI_API_KEY` | AI ke liye | — | [platform.openai.com](https://platform.openai.com) se API key |
| `OPENAI_MODEL` | Nahi | `gpt-4o-mini` | ChatGPT model |

---

## 💻 Run Locally

```bash
git clone https://github.com/ZAHREELA-OFC/whatsapp-bot.git
cd whatsapp-bot
npm install
npm start
```

Phir browser main kholo: **http://localhost:3000**

---

## ⚠️ Zaroori Baatein

- **Sessions:** Pairing sessions `sessions/` folder main save hoti hain. Heroku ka
  filesystem temporary hai — dyno restart par users ko dobara pair karna par sakta hai.
  Permanent hal ke liye MongoDB Atlas (free) main auth state save karein.
- **Ban Risk:** Ye official WhatsApp API nahi hai. Spam ya zyada tez messaging par
  number ban ho sakta hai. Har user apne risk par pair kare.
- **Capacity:** Ek chhote dyno par "unlimited" users mumkin nahi — zyada users
  ke liye bara dyno lein.

---

## 🛠️ Tech Stack

- **Node.js** + **Express** — dashboard server
- **Baileys** — WhatsApp multi-device protocol
- **play-dl** — YouTube downloader
- **sharp** — sticker maker
- **OpenAI API** — AI chat

---

## 📄 License

MIT — free to use, modify, and share.

<div align="center">

**Made with ❤️ by Abdullah**

</div>
