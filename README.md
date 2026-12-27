![Photos for Codex. Search your photo library in plain English.](docs/banner.png)

> Show me my favorite photo from November.

**Photos for Codex** is a read-only plugin for Codex Desktop on macOS and Windows. Find a photo by date, album, filename or favorite status, then ask for a preview right in the conversation.

That search finds photos taken in November that are marked as favorites today. You can also ask “Which day did I take the most videos last month?” or “List last week’s screenshots without opening them.” Search uses library metadata. It doesn’t scan the images for faces, objects or scenes.

## Demo

Watch Codex find a November favorite. You can [approve previews](#preview-approvals) once, for this chat or for every chat.

https://github.com/user-attachments/assets/9b3f32ab-06b2-438e-96ee-a1fc3a142ca5

*Animated macOS demo with sample data. The confirmation prompt may look different in your version of Codex.*

## Install

You’ll need Git, Node.js 24 or newer, and a Codex CLI that supports `codex plugin`. There are no npm dependencies to install. Clone into a folder you plan to keep, since Codex uses it as a local marketplace.

### macOS

Use Terminal with Xcode or its command line tools installed. Build the **Photos Reader** helper before installing the plugin.

```sh
git clone https://github.com/itsasheruwu/codex-photos.git
cd codex-photos
npm run build:mac
codex plugin marketplace add .
codex plugin add photos@codex-photos
```

In a new local Codex chat, select **Photos for Codex** and ask “Connect Photos and count my library.” Choose the access you want in the macOS prompt. The default PhotoKit integration doesn’t need Full Disk Access. You can change access in **System Settings → Privacy & Security → Photos**.

### Windows

Run these commands in Windows PowerShell 5.1 with Node installed on Windows.

```powershell
git clone https://github.com/itsasheruwu/codex-photos.git
cd codex-photos
codex plugin marketplace add .
codex plugin add photos@codex-photos
```

Start a new local chat, select **Photos for Codex** and ask “How many photos are in my Pictures folder?”

Windows searches local files in Pictures. A compatible Microsoft Photos catalog adds album and favorite information when available. Otherwise, folders act as albums and file modification times stand in for missing capture dates. Live Photo filtering is unavailable. To use another folder, set `PHOTOS_PICTURES_DIR` to its absolute local path and restart Codex. Network shares, junctions and cloud placeholders are skipped.

## What goes into the chat?

The plugin runs locally. **Results returned to Codex become part of the conversation**, including filenames, captions and any previews you request. For a total without individual details, ask for a count.

- Search and album queries return metadata.
- The plugin can’t change or delete your photos. It makes no cloud download requests, so an item may appear in search even when no preview is available.
- On macOS, direct SQLite access is optional. Only set `PHOTOS_LIBRARY_PATH` if you want to read a specific accessible `.photoslibrary` package instead of using PhotoKit. This mode skips previews when it can’t verify the current edit.

### Preview approvals

When you request a preview, Photos shows the filename and any available capture date, dimensions and favorite status. Choose how long Photos should remember your approval.

| Choice | What happens |
| --- | --- |
| **Allow once** (default) | Share this resized image. Photos asks again next time. |
| **Always allow in this chat** | Skip the preview prompt in this conversation until the plugin server restarts. Other chats still ask. |
| **Always allow in every chat** | Skip the preview prompt in all chats using this computer’s user account, even after a restart. This stays on until you reset it. |

To restore the default, tell Codex **“Reset my Photos preview approvals.”** This clears both remembered choices and invalidates pending prompts. It does not remove images already shared in chats.

Declining, canceling or letting a prompt expire shares no image. Without a chat ID, Photos only offers one-time approval. Clients without MCP confirmation forms can search and count but cannot request previews. Codex may separately ask for permission to run a tool.

The plugin stores the every-chat preference and a reset identifier in local app data. It saves no chat IDs or photo details there. Reset approvals before uninstalling if you want to start fresh on reinstall.

<details>
<summary>Tools and development</summary>

The local [MCP server](plugins/photos/src/server.mjs) communicates over standard input and output. See the [tool definitions](plugins/photos/src/tools.mjs) for filters and pagination.

| Tool | Purpose |
| --- | --- |
| `library_status` | Check the source and permission state without prompting. |
| `request_photos_access` | Request Photos Reader access on macOS. |
| `find_albums` | Find albums by name and count visible items. |
| `search_photos` | Filter photos and videos and return their IDs. |
| `read_photos` | Look up metadata and album membership for selected IDs. |
| `read_image` | Return a single JPEG preview by ID. |
| `reset_preview_approvals` | Clear saved preview approvals for all chats without opening the library. |
| `count_photos` | Count matches overall or by day, month or year. |

Run `npm test` with synthetic libraries after building the helper on macOS. [GitHub Actions](.github/workflows/test.yml) runs the tests on macOS and Windows, including a Windows-only PowerShell preview test. After installation, `npm run check` verifies tool discovery without reading your library.

</details>

## Update or remove

To update, run `git pull --ff-only` in the cloned folder, repeat `npm run build:mac` on macOS, then run `codex plugin add photos@codex-photos` again.

To uninstall, run both commands.

```sh
codex plugin remove photos@codex-photos
codex plugin marketplace remove codex-photos
```

[MIT license](LICENSE) · An independent project by [itsasheruwu](https://github.com/itsasheruwu). Unaffiliated with OpenAI, Apple or Microsoft.
