# 🎧 AI Music Downloader Web App

## 📌 Project Overview
Build a full-stack web application that allows users to generate and download music based on filters such as genre, mood, and number of songs using the OpenAI API.

The application should:
1. Use OpenAI to generate a list of songs
2. Match those songs with available audio files (from a licensed source)
3. Download and bundle the songs into a ZIP file
4. Allow the user to download the ZIP file

---

## ⚙️ Core Features

### 1. User Input (Frontend)
- Genre (e.g. Rap, Pop, Drill, Love)
- Mood (e.g. Sad, Motivational, Chill)
- Number of Songs (e.g. 10, 20, 50)

### 2. AI Song Generation
- Use OpenAI API (`gpt-4.1-mini`)
- Prompt format:
  - Return songs in format: "Song - Artist"
  - Only return a clean list (no explanations)

### 3. Song Matching System
- Match generated songs to a licensed database or API
- Must support:
  - Searching by title + artist
  - Returning downloadable file paths or URLs

### 4. Download System
- Download audio files to server
- Store temporarily
- Combine into ZIP file using `archiver`
- Send ZIP file to client

---

## 🧠 Backend Requirements (Node.js)

- Framework: Express.js
- API Endpoints:
  - `POST /generate`
    - Input: genre, mood, count
    - Output: ZIP file

### Backend Responsibilities:
- Call OpenAI API
- Parse song list
- Call internal function `downloadSongs()`
- Zip files and return response

---

## 🖥 Frontend Requirements

- Simple UI:
  - Input fields (genre, mood, count)
  - Generate button
- After clicking:
  - Call backend
  - Automatically download ZIP file

Optional:
- Loading spinner
- Progress indicator

---

## 🔐 Important Constraints

- Only use licensed or owned audio sources
- Do NOT scrape or illegally download music
- System must rely on:
  - Internal database OR
  - Licensed API OR
  - Cloud storage (S3, etc.)

---

## 📦 Tech Stack

Frontend:
- HTML / React (optional)

Backend:
- Node.js
- Express

Libraries:
- openai
- axios
- fs
- archiver
- cors

---

## 🔄 Flow Summary

1. User submits filters  
2. Backend calls OpenAI → gets song list  
3. Backend finds matching audio files  
4. Files are downloaded  
5. ZIP is created  
6. ZIP is sent to user  

---

## 🧩 Example Function (Pseudo)

```js
async function downloadSongs(songList) {
  // match songs with licensed source
  // download mp3 files
  // return file paths
}