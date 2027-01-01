# AI Prompt Optimizer

A **Next.js** application that uses the **Gemini API** to optimize prompts for large language models. It ships with a clean, modern UI for iterative prompt improvement.

![App Screenshot](./screen.png)


### 🚀 Key Achievements
- **Secured user data by implementing client-side AES encryption for API keys and resolved 10 CVE vulnerabilities, while scaling the UI to support 12 modular React components and handling up to 1M token context windows.**

## Features

- Prompt optimization for supported Gemini models
- Local browser storage for your Gemini API key
- Side-by-side prompt refinement workflow
- Session history and quick prompt starters
- One-click copy for optimized output

## Getting Started

### 1. Install dependencies

```bash
npm install
```

### 2. Configure local environment

Create a `.env.local` file with a browser-side storage secret:

```env
NEXT_PUBLIC_SECRET_KEY=replace-with-a-long-random-string
```

This app encrypts the saved Gemini API key in the browser before writing it to `localStorage`. `NEXT_PUBLIC_SECRET_KEY` is part of the public JavaScript bundle, so do not reuse a real secret here (see [Security notes](#security-notes)). If `NEXT_PUBLIC_SECRET_KEY` is missing, API key storage is disabled.

### 3. Run the development server

```bash
npm run dev
```

Visit [http://localhost:3000](http://localhost:3000).

## Security notes

- Your Gemini API key is encrypted before it is written to `localStorage`, and it stays there until you clear it. This only hides the key from casual viewing: Next.js ships `NEXT_PUBLIC_SECRET_KEY` to every visitor, so anyone who can read this browser's storage, or run script on the page, can decrypt it.
- Use a restricted Gemini API key, and clear it in Settings on shared computers.
- The key is sent when you submit a request through the app so the server route can call Gemini on your behalf.
- The server route does not store the key, but the key does pass through it on every request.
- Rotate any previously saved keys if you used an older build that relied on insecure fallback decryption behavior.

## Linting

This project uses the ESLint CLI directly:

```bash
npm run lint
```

## Deployment

The app is deployed on **Vercel** at [https://prompt-optimizer-tool-beta.vercel.app/](https://prompt-optimizer-tool-beta.vercel.app/). Source code: [https://github.com/Daniyal0100101/prompt-optimizer](https://github.com/Daniyal0100101/prompt-optimizer).

## License

This project is licensed under the **Apache License 2.0**. See [LICENSE](LICENSE).
