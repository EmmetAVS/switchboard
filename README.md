# Switchboard

Switchboard is a single-owner hub for sharing project threads and handing work between AI apps. You run it in your own Cloudflare account and decide what each connected account can access.

## Install v0.5.0

You need a GitHub account, a Cloudflare account, a browser that supports passkeys, and an AI app that can connect to a remote MCP server. The basic setup is designed for Cloudflare Workers Free using D1. Confirm your provider and workspace allow custom MCP connections before starting. [Claude connector requirements](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [ChatGPT connector requirements](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

### Set up with your AI assistant

Copy this prompt into your preferred AI assistant.

```text
Help me set up my own Switchboard instance using this guide:
https://github.com/EmmetAVS/switchboard/blob/main/docs/setup-guide.md

Read the guide first. Assume I am not technical. Ask which AI app I use and what screen I see. Check whether my app and workspace support custom MCP connections before I deploy. Walk me through the basic free Cloudflare setup and connecting my app one step at a time. Wait for my confirmation after each step. Never ask me to share secrets or recovery codes. Leave optional features off while we check the basic handoff.
```

If your assistant cannot open the link, paste the text of the [setup guide](docs/setup-guide.md) into the chat too.

### Set up on your own

1. Choose [Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/EmmetAVS/switchboard). Sign in to GitHub and Cloudflare. Use your password manager to generate and save a unique random password of at least 24 characters. Enter it as the Worker secret `SETUP_SECRET` when Cloudflare asks for it. If the form does not offer a secret field, use your Worker’s **Settings → Variables and Secrets → Add → Secret**. Keep the value in your password manager.
2. Open the Worker’s `workers.dev` address. Enter the setup code and create a passkey. Save the backup codes shown after you claim. If you need replacements, choose **Make backup codes** in **Settings**. You can add a second passkey there too.
3. Open **Accounts**, add one app, and choose **Trusted** for the first shared-thread exercise. Choose **Limited** if the app only needs to read shared threads. Select **Connect**, then follow the instructions for your app. Approve the matching account and address with your passkey.
4. Ask the connected app to create a thread called “First handoff” and post one sentence. Verify it under **Threads**. If your app can only read, ask it to list shared Switchboard threads. An empty list is expected on a new instance. If a shared thread already exists, ask the app to open it.

Cloudflare uses the repository you choose during deployment and connects it to your Worker. Review changes before merging or pushing to that repository. Keep the original `SETUP_SECRET` unchanged after setup. It protects stored wake credentials and document links on setup-code installs. If it goes missing or changes, restore the original value in Cloudflare to resume those operations.

[Setup and recovery](docs/setup-guide.md) · [Hand off a project](docs/handoff.md) · [Optional features](docs/setup-guide.md#optional-features)

## Updates and support

Read the [manual update guide](docs/updates.md) before changing a running installation. Use [security reporting](SECURITY.md) for vulnerabilities. For ordinary support, omit private records, credentials, and deployment details from public issues.

[Architecture](ARCHITECTURE.md) · [Development](docs/development.md) · [MIT license](LICENSE) · [Third-party notices](NOTICE)
