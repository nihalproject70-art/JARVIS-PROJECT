# 🤖 Jarvis – AI Personal Assistant

> An AI-powered personal assistant that automates daily tasks, interacts with web applications, and offers intelligent help through chat and voice.

![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB)
![Node.js](https://img.shields.io/badge/Node.js-339933?logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?logo=express&logoColor=white)
![Firebase](https://img.shields.io/badge/Firebase-DD2C00?logo=firebase&logoColor=white)

## 📑 Table of Contents

- [Features](#-features)
- [Tech Stack](#️-tech-stack)
- [Getting Started](#-getting-started)
- [User Data Management](#-user-data-management)
- [Contributing](#-contributing)
- [Developer](#-developer)

## ✨ Features

| Feature | Description |
|---|---|
| 🤖 AI Chatbot | Chat with Jarvis in AI-powered conversations |
| 🎙️ Voice Assistant | Interact through voice commands |
| ⚙️ Task Automation | Automate tasks and simplify daily activities |
| 🌐 Web Application Access | Interact with web applications |
| 💬 Discord Bot | Connect and chat with Jarvis on Discord |
| 🧠 RAG | Retrieve relevant stored knowledge to improve responses |
| 💾 Long-Term Memory | Keep context across conversations |
| 📚 Content Management | Manage and organize the assistant's content |
| 🔐 Authentication | Secure user sign-up and login |
| 👤 Per-User Data | Each user's information and conversations are stored separately |

## 🛠️ Tech Stack

| Layer | Technologies |
|---|---|
| Frontend | React.js, JavaScript, HTML5, CSS3 |
| Backend | Node.js, Express.js |
| Database & Auth | Firebase Cloud Firestore, Firebase Authentication |
| AI | RAG, Long-Term Memory, AI Chatbot Integration, Agentic Task Automation |

## 🚀 Getting Started

### Prerequisites

- Node.js (LTS) and npm
- A Firebase project with Authentication and Firestore enabled
- An API key for your AI model provider
- A Discord bot token (for the Discord integration)

### Installation

```bash
git clone https://github.com/nihalproject70-art/<repository-name>.git
cd <repository-name>
npm install
```

### Configuration

Create a `.env` file and add your credentials (match the names to your code):

```env
PORT=5000
AI_API_KEY=your_ai_api_key
DISCORD_BOT_TOKEN=your_discord_bot_token
FIREBASE_PROJECT_ID=your_project_id
FIREBASE_CLIENT_EMAIL=your_client_email
FIREBASE_PRIVATE_KEY=your_private_key
```

> ⚠️ Never commit `.env` files or Firebase service account keys. Add them to `.gitignore`.

### Run

```bash
npm start
```

## 📂 User Data Management

Jarvis uses **Firebase Authentication** to manage user accounts. Each user's data is maintained separately in **Cloud Firestore**, keeping personal information and conversation history organized by user.

## 🤝 Contributing

Contributions are welcome. Fork the repository, create a feature branch, commit your changes and open a pull request.

## 👨‍💻 Developer

**Niyal Ahmed N**
GitHub: [@nihalproject70-art](https://github.com/nihalproject70-art)

---

⭐ If you find this project useful, consider giving it a star!
