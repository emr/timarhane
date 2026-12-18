# timarhane

Needs [Node.js](https://nodejs.org).

```
npm install
npm start
```

Then open http://localhost:8080. To use another port: `PORT=3000 npm start`.

## Publish to the internet

```
./share.sh                    # a random https://….trycloudflare.com link, no account needed
./share.sh chat.example.com   # your own domain, which must be on Cloudflare
```

It installs what's missing (cloudflared through Homebrew), starts the server and prints the link to share. With a domain, the first run opens a browser to log in to Cloudflare, creates a tunnel named `timarhane` and points the domain at it. If the domain already goes to another tunnel, name that one: `TUNNEL=<name> ./share.sh chat.example.com`.

Anyone with the link can join and see recent messages. Ctrl+C stops it.
