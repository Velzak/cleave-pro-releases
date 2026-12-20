# Cleave Pro

> **Vibecoded as fuck.** Cleave Pro was written with AI and nobody hand-reviewed it line by line. It works well enough to cut real videos, but expect rough edges, and use it at your own risk.

A lean video editor for Windows. Multi-track timeline, shader effects and transitions, text, keyframes, motion blur, voiceover recording from your microphone, and export to MP4 (H.264 or H.265), WebM or ProRes. No accounts, no cloud: everything runs on your PC.

## Download

**[Get the latest installer](https://github.com/Velzak/cleave-pro-releases/releases/latest)**, then download `Cleave-Pro-Setup-<version>.exe` under "Assets".

Windows 10 or 11, 64-bit only.

## Install

1. Double-click the installer. It installs just for you (no admin rights needed), adds a Start menu entry and a desktop shortcut, and opens Cleave Pro.
2. **Windows will probably warn you.** The installer is not code-signed (a certificate costs money), so SmartScreen says "Windows protected your PC". Click **More info**, then **Run anyway**.
3. If your PC has **Smart App Control** turned on, Windows may block the installer completely. That is Windows being strict about unsigned apps. This project will not tell you to turn security features off; if it is blocked, don't install it.

To uninstall: Windows Settings, Apps, Cleave Pro. Your projects stay where you saved them.

## Updates

Cleave Pro checks this page for a newer version a few seconds after it starts. When there is one, a green **Update available** button shows up in the top bar. Nothing is downloaded until you click it, and it will not restart over unsaved work. That check is the only thing the app does on the internet.

## What you should know

- It is AI-written and unaudited. Save your project often.
- No warranty of any kind.
- Windows only.

## The code

The source is in this repo (Electron + WebGL2, FFmpeg for media). To run it: install Node.js, then `npm install` and `npm start`. `npm run dist` builds the installer. No open-source license has been chosen yet, so by default all rights are reserved: you can read it, but ask before reusing it.

## Third-party software

Cleave Pro bundles **FFmpeg 6.1.1** (the gyan.dev "essentials" build), licensed under the **GNU GPL v3**, as a separate program it starts to read and write video. The license text ships with it in the install folder. Source code of that FFmpeg: <https://ffmpeg.org/releases/ffmpeg-6.1.1.tar.xz>, build recipe: <https://www.gyan.dev/ffmpeg/builds/>. It also runs on Electron (Chromium); their licenses are in the install folder too.
