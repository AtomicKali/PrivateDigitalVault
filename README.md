# 🔐 Private Digital Vault v3 — Cloud Storage

A full self-hosted cloud storage system. Think Google Drive, but yours.

## Features

- 📁 Folders & nested folders
- 🖱 Drag files into folders
- ✏️ Rename files and folders
- 🔑 Per-file AND per-folder Gmail access control
- 🗑 Trash + restore + permanent delete
- 📋 Activity log (uploads, downloads, deletes, renames)
- 👥 User list (everyone who signed in)
- 📊 Storage stats dashboard
- 🔍 Search files and folders
- 🔐 Google OAuth login
- ⏰ 24/7 uptime via /ping endpoint

## Quick Start

```bash
npm install
copy .env.example .env   # Windows
# cp .env.example .env   # Mac/Linux
# Edit .env
npm start
```

Open http://localhost:3000

## Deploy to Render (Free)

1. Push to GitHub
2. Create Web Service on render.com
3. Build: `npm install` | Start: `node server.js`
4. Set all env variables from .env.example
5. Set up UptimeRobot pointing at /ping

## Folder Structure

```
vault/
├── server.js          # Express backend
├── package.json
├── .env.example
├── .gitignore
├── public/
│   └── index.html     # Full SPA frontend
├── uploads/           # Uploaded files (auto-created)
├── trash/             # Pending permanent deletion (auto-created)
└── data/
    └── db.json        # All metadata: folders, permissions, users, activity
```

## How Access Control Works

**Folder-level:** Share an entire folder → everyone with access can see all files inside

**File-level:** Share individual files → fine-grained control

**Inheritance:** If a user has access to a folder, they can access all files inside it

**Admin:** Full access to everything, upload, delete, manage permissions
