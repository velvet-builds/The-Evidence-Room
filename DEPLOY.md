# Free Cloud Deployment (No Node.js Needed on Your Laptop)

Hosting `server.js` on a free cloud platform keeps your `GEMINI_API_KEY` hidden on the server while giving classmates a single website link with zero setup.

## Deploy on Render (Free Tier)

1. Create a **private** repository on https://github.com and upload all files from this folder (do **not** upload a `.env` file).
2. Sign in to https://render.com and click **New + → Web Service**.
3. Connect your private GitHub repo and use:
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
4. Under **Environment Variables**, add:
   - `GEMINI_API_KEY` = *(your Google AI Studio key)*
   - `GEMINI_MODEL` = `gemini-2.5-flash`
   - `ACCESS_CODE` = *(optional passcode you share only with paying classmates)*
5. Click **Deploy Web Service**. Share the generated `https://...onrender.com` link with your classmates.

## Notes
- Each classmate gets an isolated browser session ID (`X-Client-Id`), so they only see their own cases.
- On Render's free plan, the server sleeps after ~15 minutes of inactivity and resets local disk files (`data/cases/`), so classmates should finish or download their Final Case Report as Markdown if needed.
