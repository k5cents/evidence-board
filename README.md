# evidence-board

A shared corkboard for a tabletop group: cards and colored string, live for everyone with the link. There are no accounts. The link opens the board, and a board can also have one shared password.

The server is one Python file using aiohttp, the page is plain JavaScript, and each board is a JSON file.

![A board from the first sessions of Curse of Strahd: cards for people, places, clues and theories, tied with colored string](docs/board.jpg)

## Features

**Build the board**

- **Cards** for notes, people, groups, places, clues and theories. Double-click the cork for a quick note. Click a card's category, in its top corner, to change it.
- **Notes:** tape a note under any card, yours or another player's, to add what you've learned since without rewriting it. Notes hang under the card in the writer's handwriting and move with it. Drag one away to make it a card of its own.
- **String:** drag from one pin to another, then label it or mark it a hunch. Drag to empty cork for a new card that's already tied.
- **Paste** text onto the cork to make one card, or a card per line.
- **Areas:** labeled parts of the board that carry their cards when you drag the name.
- **Select several** with Shift-drag or Shift-click, to move, line up, spread out, stamp or remove together.
- **Undo and redo** your own changes, without touching anyone else's.

**Work the case**

- **Stamps:** confirmed, ruled out or dead. Right-click a card for these, its color and its category.
- **Open questions:** mark cards you still need to answer, and step through them from the corner.
- **Important cards:** circle the titles that matter, from the right-click menu.
- **Filter** to important cards, open questions, a category or one player's cards. It only changes your own view.
- **Search** with `/`, covering titles, text, names, stamps, string labels and areas.
- **Follow** a card to dim everything it isn't tied to.
- **How are they connected?** Select two cards to see the shortest string between them.
- **Mentions:** type `[[` to link to another card by its title.

**Play together**

- **Live:** see who's here and who's writing. Edits made offline are sent when you reconnect.
- **Player colors:** pins and string take the color of whoever placed them.
- **Handwriting:** each player picks one of eight for their cards. Anyone can switch to plain type for themselves.
- **Look here:** Alt-click (Option on a Mac) to point everyone at a spot.
- **What's new:** step through cards others changed since you last looked.
- **Card links:** copy a link that opens the board at one card. It opens the whole board, so share it with care.
- **Recap:** what changed since an earlier day, as text for Discord or your notes.
- **Rewind:** look back through earlier days, read-only.
- **Export** everything as JSON.

The `?` button on the board lists the controls.

![Two cards selected, with the string between them lit and everything else dimmed](docs/connected.jpg)

## Run it

```bash
mkdir -p data && sudo chown 8780:8780 data   # the container's user
docker compose up -d --build
docker compose exec evidence-board python board.py new "Case name" --people Ann:red,Bob:blue
```

The last command prints the board's path, `/b/<key>`. Open it at `http://localhost:8780/b/<key>`. Boards can only be created from the command line.

Without Docker:

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python board.py new "Case name" --people Ann:red,Bob:blue
.venv/bin/python board.py serve
```

To put it online, run it behind a reverse proxy that handles HTTPS and WebSockets. The proxy must set `X-Forwarded-For` and `X-Forwarded-Proto` itself rather than pass on what the visitor sent. The limit on wrong passwords depends on the first, and the secure cookie on the second. Caddy does this by default:

```
board.example.com {
    reverse_proxy localhost:8780
}
```

The container runs read-only, without privileges, and with limits on CPU and processes. The board never needs to start a connection, so on a Linux host you can also block its container from your network and the internet:

```bash
sudo install -m 644 deploy/evidence-board.nft /etc/
sudo install -m 644 deploy/evidence-board-firewall.service /etc/systemd/system/
sudo systemctl enable --now evidence-board-firewall
```

## Look after it

Run these with `docker compose exec evidence-board` in front. With more than one board, add its key at the end.

- **`python board.py password`** sets, changes or (if left empty) removes the password. It applies at once. Devices are remembered for 180 days, and changing the password signs them out on their next page load. Restart the container to cut off pages already open. Ten wrong tries from one address means a ten-minute wait.
- **`python board.py export`** prints the same JSON as More > Export, without needing the password.

Everything is in `data/`: `<key>.json` is the board and `<key>.lock` its hashed password. `backups/` keeps a copy from the start of each active day, up to 60, and recap and rewind read from those. To replace a leaked link, stop the server, rename both to a new key, and start it again.

## Tests

```bash
.venv/bin/python -m unittest discover tests
```

## Fonts

The handwriting fonts in `web/fonts/` are trimmed copies of open fonts from Google Fonts. Their credits and licenses are in that folder.
