#!/usr/bin/env bash
# One-shot setup to host the InHuman AI app on your droplet behind your domain.
# Edit the two lines below, then run:   sudo bash host-on-droplet.sh
set -e

DOMAIN="inhumanai.online"          # your domain (also sets up www.)
APP_DIR="/opt/inhuman-app"         # where the GitHub repo is cloned on the droplet
PORT=3000

echo "==> Installing Node 18, nginx, certbot (if missing)"
if ! command -v node >/dev/null || [ "$(node -v | cut -c2-3)" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_18.x | bash -
  apt-get install -y nodejs
fi
apt-get install -y nginx certbot python3-certbot-nginx git

echo "==> Installing app dependencies"
cd "$APP_DIR"
npm install --omit=dev

echo "==> Checking for the .env file"
if [ ! -f "$APP_DIR/.env" ]; then
  echo "!! No .env found. Copy .env.example to .env and fill it in, then re-run."
  exit 1
fi

echo "==> Creating the systemd service (auto-start + restart)"
cat > /etc/systemd/system/inhuman-app.service <<UNIT
[Unit]
Description=InHuman AI app
After=network.target
[Service]
WorkingDirectory=$APP_DIR
ExecStart=$(command -v node) $APP_DIR/server.js
Environment=PORT=$PORT
Restart=always
RestartSec=3
User=root
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now inhuman-app
systemctl restart inhuman-app

echo "==> Configuring nginx for $DOMAIN"
cat > /etc/nginx/sites-available/inhuman <<NGINX
server {
    listen 80;
    server_name $DOMAIN www.$DOMAIN;
    client_max_body_size 20m;
    location / {
        proxy_pass http://127.0.0.1:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/inhuman /etc/nginx/sites-enabled/inhuman
nginx -t && systemctl reload nginx

echo "==> Getting the free SSL certificate"
certbot --nginx -d "$DOMAIN" -d "www.$DOMAIN" --non-interactive --agree-tos -m "admin@$DOMAIN" --redirect || \
  echo "!! certbot failed — make sure your domain's DNS A records already point to this droplet, then run: certbot --nginx -d $DOMAIN -d www.$DOMAIN"

echo "==> Done. Check it: https://$DOMAIN"
echo "    Logs:   journalctl -u inhuman-app -f"
echo "    Update: cd $APP_DIR && git pull && npm install && systemctl restart inhuman-app"
