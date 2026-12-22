# Hosting InHuman AI on the droplet (inhumanai.online)

Your app keeps all its code; this just runs it on the droplet instead of Vercel.
The voice server stays where it is (port 8000). Do these in order.

## 1. Point the domain at the droplet (at your domain registrar)
Add two DNS records (your droplet's public IP is in the DigitalOcean panel):

| Type | Name | Value              |
|------|------|--------------------|
| A    | @    | YOUR_DROPLET_IP    |
| A    | www  | YOUR_DROPLET_IP    |

Wait a few minutes for it to take effect.

## 2. Put the app on the droplet
In the droplet console:

    sudo mkdir -p /opt/inhuman-app
    sudo git clone https://github.com/Cashfx21/<your-repo>.git /opt/inhuman-app
    cd /opt/inhuman-app

(Use the GitHub repo that holds index.html, the /api folder, server.js, etc.)

## 3. Add your settings
    cp .env.example .env
    nano .env

Paste in the SAME values you have in Vercel (Settings → Environment Variables) —
every key, especially your Redis/KV variables and your GEMINI, PayPal, SMTP, VAPID
and VOICE_SERVER_KEY values. Set VOICE_SERVER_URL to http://127.0.0.1:8000.
Save with Ctrl+O, Enter, Ctrl+X.

## 4. Run the installer
    sudo bash host-on-droplet.sh

It installs Node, nginx and the SSL certificate, starts the app, and turns on HTTPS.
If certbot says DNS isn't ready yet, wait and run:

    sudo certbot --nginx -d inhumanai.online -d www.inhumanai.online

## 5. Check it
Open https://inhumanai.online — the app should load, sign-in and all.

## Everyday commands
- See logs:      `journalctl -u inhuman-app -f`
- Restart:       `sudo systemctl restart inhuman-app`
- Update code:   `cd /opt/inhuman-app && git pull && npm install && sudo systemctl restart inhuman-app`

## Notes
- Redis/KV: the app still talks to the same database you used on Vercel, over the
  internet, using the variables you copied into .env. Nothing to install locally.
- The voice server must be running on this droplet on port 8000 (it already is).
- PayPal webhook URL becomes: https://inhumanai.online/api/client?action=paypal-webhook
- Update your Google sign-in allowed origins to include https://inhumanai.online.
