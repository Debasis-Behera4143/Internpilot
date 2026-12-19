# 🚀 Deploying InternPilot to Render

This project is configured for seamless deployment on [Render](https://render.com) (both Free and Paid tiers).

---

## ⚡ Option 1: Automatic Blueprint Deployment (Recommended)

Render can automatically detect and configure everything using the included [`render.yaml`](file:///c:/Users/debas/Desktop/MONIR%20PRO/internpilot/render.yaml) blueprint file.

1. **Push your code to GitHub / GitLab:**
   ```bash
   git add .
   git commit -m "Configure Render deployment"
   git push origin main
   ```
2. **Log into Render:**
   - Go to [dashboard.render.com](https://dashboard.render.com).
3. **Deploy with Blueprint:**
   - Click **New +** > **Blueprint**.
   - Connect your GitHub repository.
   - Render reads [`render.yaml`](file:///c:/Users/debas/Desktop/MONIR%20PRO/internpilot/render.yaml) automatically and sets up the Web Service.
   - Click **Apply**.

---

## 🛠️ Option 2: Manual Web Service Setup

If you prefer to configure the service manually in the Render dashboard:

1. In Render Dashboard, click **New +** > **Web Service**.
2. Connect your GitHub repository.
3. Configure the following fields:

| Field | Value |
| :--- | :--- |
| **Name** | `internpilot` (or your choice) |
| **Region** | Oregon (US West) or closest to you |
| **Branch** | `main` |
| **Runtime** | `Python 3` |
| **Build Command** | `pip install --upgrade pip && pip install -r requirements.txt` |
| **Start Command** | `gunicorn -w 1 -k uvicorn.workers.UvicornWorker backend.api.app:app --bind 0.0.0.0:$PORT --timeout 120` |
| **Plan** | Free (or Starter) |

4. Scroll down to **Advanced** > **Environment Variables** and add:

| Key | Recommended Value | Notes |
| :--- | :--- | :--- |
| `PYTHON_VERSION` | `3.11.9` | Ensures consistent modern Python build |
| `APP_ENV` | `production` | Production mode |
| `DEBUG` | `False` | Disables debug reloading |
| `HOST` | `0.0.0.0` | Binds to all network interfaces |
| `JWT_SECRET_KEY` | *(Click "Generate" or enter 32+ characters)* | JWT token signing key |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Set before first launch | Initial admin account. Use a unique password with 16 or more characters and at most 72 UTF-8 bytes. |
| `GOOGLE_CLIENT_ID` | Optional web client ID | Enable student Google sign-in for your authorized web origin. |
| `TELEGRAM_WEBHOOK_SECRET` | Optional shared secret | Enable the webhook and configure the forwarder to send the same value in the `X-Telegram-Bot-Api-Secret-Token` header. |
| `AUTO_INGEST_ON_STARTUP` | `True` | Runs opportunity aggregator on start |
| `ENABLE_SAMPLE_FALLBACK` | `False` | Keeps preview data off production listings |

5. Under **Health Check Path**, enter:
   `/api/health`

6. Click **Create Web Service**.

---

## Durable storage for production

Attach a persistent disk to the web service and set DATA_DIR to the absolute mount path, for example /var/data. By default the SQLite database, resumes, listing snapshot, and collector checkpoints all live in that directory. Stop writes before migrating existing data, then copy the data into the mounted directory and verify account login and resume downloads. Leave DATABASE_URL and the individual file path overrides unset when using the mounted SQLite layout. The Free preview uses ephemeral storage. [Render persistent disks](https://render.com/docs/disks)

### Password recovery

Set PASSWORD_RESET_ORIGIN to the deployed app's HTTPS origin and configure SMTP_HOST, SMTP_PORT, SMTP_FROM and, when required, SMTP_USERNAME and SMTP_PASSWORD. Port 465 uses implicit TLS. Other ports require STARTTLS. Recovery links expire after 20 minutes and are single use. The form serves local student accounts. Google accounts recover through Google, and administrators follow the deployment operator's account recovery procedure.

Render Free web services block outbound SMTP on ports 25, 465 and 587. If your provider offers STARTTLS on port 2525, set SMTP_PORT=2525 for a Free preview. Render Free also discards local SQLite and uploaded resumes on restart, redeploy, or spin-down. Use durable storage for production accounts and uploads. [Render Free service limitations](https://render.com/docs/free) and [Render SMTP guidance](https://render.com/articles/can-i-send-email-over-smtp-from-render).
