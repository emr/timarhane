# timarhane

Needs [Node.js](https://nodejs.org).

```
npm install
npm start
```

Then open http://localhost:8080. To use another port: `PORT=3000 npm start`.

## Publish to the internet

Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/) (`brew install cloudflared` on macOS) and keep the server running. Anyone with the link can join and see recent messages.

For a temporary random URL, no account needed:

```
cloudflared tunnel --url http://localhost:8080
```

For your own domain, which must be on Cloudflare, set it up once:

```
cloudflared tunnel login
cloudflared tunnel create timarhane
cloudflared tunnel route dns timarhane chat.example.com
```

Then run it:

```
cloudflared tunnel run --url http://localhost:8080 timarhane
```

If you have a `~/.cloudflared/config.yml`, its rules override `--url` in both cases.
