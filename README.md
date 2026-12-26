# evidence-board

A shared corkboard for a tabletop group: cards and colored string, live for everyone with the link. There are no accounts. The link opens the board, and a board can also have one shared password.

The server is one Python file using aiohttp, the page is plain JavaScript, and each board is a JSON file.

![A board from the first sessions of Curse of Strahd: cards for people, places, clues and theories, tied with colored string](docs/board.jpg)

## Features

**Build the board**

- **Cards** for notes, people, groups, places, clues, questions and theories. Add one from the **+** button in the bottom-right corner, or right-click bare cork to pick the kind and put it right there. Double-click the cork for a quick note. Click a card's category, in its top corner, to change it.
- **Pads:** click a card's top-right corner, or press `P`, to open a legal pad beside it for what won't fit on the card. The **Party** page is shared, and everyone can write on it at once, with each player's cursor in their color and their words in their handwriting. The **Mine** page is for each player alone (and the DM, to read) and needs their [personal link](#personal-links). A card with words on its pad has a corner turned down.
- **Notes:** tape a note under any card, yours or another player's, to add what you've learned since without rewriting it. Notes hang under the card in the writer's handwriting and move with it. Drag one away to make it a card of its own.
- **String:** drag from one pin to another, then label it or mark it a hunch. Drag to empty cork for a new card that's already tied.
- **Paste** text onto the cork to make one card, or a card per line.
- **Areas:** labeled parts of the board that carry their cards when you drag the name. Pick Area from the + menu, then drag on the cork to draw one.
- **Select several** with Shift-drag or Shift-click, to move, line up, spread out, stamp or remove together.
- **Undo and redo** your own changes, without touching anyone else's.

**Work the case**

- **Stamps:** confirmed, ruled out or dead. Right-click a card for these, its color and its category.
- **Questions:** a card for what you still need to answer, marked with a blue question mark. Tie the clues that bear on it, then stamp it answered.
- **Important cards:** circle the titles that matter, from the right-click menu.
- **Filter** to important cards, a category or one player's cards. It only changes your own view.
- **Search** with `/`, covering titles, text, names, stamps, string labels, areas and the party's pads.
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

The view tools (zoom, Show all, Search, Filter, Pads, More and Help) stack in the bottom-left corner. Help lists the controls.

![Two cards selected, with the string between them lit and everything else dimmed](docs/connected.jpg)

## Run it

```bash
mkdir -p data && sudo chown 8780:8780 data   # the container's user
docker compose up -d --build
docker compose exec evidence-board python board.py new "Case name" --people Ann:red,Bob:blue
```

The last command prints the board's path, `/b/<key>`, and a personal link for each player. Open the board at `http://localhost:8780/b/<key>`. Boards can only be created from the command line.

### Personal links

Each player's own pages need a personal link, `/b/<key>/me/<token>`. Opening it once leaves a cookie in that browser, so send each player theirs privately and have them open it on every device they use. New links always end in a letter or digit, so chat apps don't clip them when they make them clickable. The link also settles who they are on the board: they can't pick a different name, and nobody else can open their pages by picking theirs. Anyone can still type a player's name in the name box, though, so cards can still be signed with someone else's name.

A player's own pages are private from the other players, not from the DM or whoever runs the server, who can read the files. Tell your players that.

### The DM's link

`python board.py link --dm` makes a link for the DM. Opened once, it leaves its own cookie, so the same browser can hold a player's link too. The DM's pad then has a tab for each player with a personal link, besides Party (and Mine, if the DM holds a player's link). A player's tab shows their own pages as they write, and Pads lists them to read through. The DM can't write on them, and the players don't see the DM reading. A player given a link after the DM's page loaded shows up once it reloads.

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

### Automatic updates

Every merge to `main` that passes the tests is published as an image for 64-bit ARM, such as a Raspberry Pi. `deploy/update.sh` installs the newest one, and a timer can run it every five minutes. It runs as you, not root, so you need to be in the `docker` group. The timer expects this folder at `~/services/evidence-board`; if yours is elsewhere, change the path in the `.service` file.

```bash
mkdir -p ~/.config/systemd/user
cp deploy/evidence-board-update.* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now evidence-board-update.timer
sudo loginctl enable-linger "$USER"   # so it runs while you're signed out
```

An update waits until nobody has the board open, so **a page left open anywhere holds it back**. `deploy/update.sh --now` doesn't wait. Before installing, it checks that the new version can open your boards, and copies `data/` to `~/backups`, keeping the last ten copies. If the new version doesn't start, it puts the old one back and leaves that version alone from then on. `journalctl --user -u evidence-board-update` says what happened.

- **To go back a version** and skip the newest: `docker tag evidence-board:local evidence-board:failed && docker tag evidence-board:previous evidence-board:local && docker compose up -d --no-build`.
- **To pause updates:** `systemctl --user stop evidence-board-update.timer`. Do this before running a version you built yourself, or the next update replaces it.
- **Only the board itself is updated.** Changes to `compose.yml` or `deploy/` have to be copied over by hand.

To run it from your own fork, change the image's address in `deploy/update.sh` and `.github/workflows/tests.yml`.

## Look after it

Run these with `docker compose exec evidence-board` in front. With more than one board, add its key at the end.

- **`python board.py password`** sets, changes or (if left empty) removes the password. It applies at once. Devices are remembered for 180 days, and changing the password signs them out on their next page load. Restart the container to cut off pages already open. Ten wrong tries on a board from one address means a ten-minute wait.
- **`python board.py export`** prints the same JSON as More > Export, without needing the password.
- **`python board.py link Name`** makes a new personal link for that player (with more than one board, `link Name <key>`). Their old one stops working, and so do the cookies it left once those pages reload. Their pages stay as they were.
- **`python board.py link --dm`** makes a new link for the DM, and the old one stops working the same way.

Everything is in `data/`: `<key>.json` is the board, `<key>.lock` its hashed password and `<key>.people` the hashed personal links, `<key>.dm` the DM's. `pads/<key>/` holds the pads: `party.json`, and a `player-….json` for each player's own. `backups/` keeps a copy of the board from the start of each active day, up to 60, and recap and rewind read from those. The board file includes the party's pads as plain text, so the backups include them too. The players' own pads aren't backed up, so back up `data/` yourself.

### If a link leaks

Every link to a board contains its key, so give the board a new key. That means renaming everything in `data/` that has the old one in its name: `<key>.json`, `<key>.lock`, `<key>.people`, `<key>.dm`, the folder `pads/<key>/` and every `backups/<key>-….json`. Stop the server first, or it will write the old files again:

```bash
docker compose stop
old=the-old-key
new=$(openssl rand -hex 16)
find data -depth -name "${old:?}*" | while read -r f; do sudo mv "$f" "${f%/*}/${new:?}${f##*/$old}"; done
docker compose start
echo "/b/$new"
```

Without Docker, stop and start `board.py serve` yourself and leave out `sudo`.

The old links then open nothing. The cards, pads, backups and password stay as they were, but every device needs the new link and has to enter the password again. Make new personal links too, with `python board.py link Name` for each player and `python board.py link --dm`. Until you do, the old ones still work for anyone who puts the new key in them.

## Tests

```bash
.venv/bin/python -m unittest discover tests
```

One test puts two players on a board in real browsers, and is skipped unless you add Playwright. Another tries the automatic updates with real containers, and only runs when asked, because it takes the live board's name and port. GitHub runs all the tests on every pull request.

```bash
.venv/bin/pip install -r requirements-dev.txt && .venv/bin/playwright install --only-shell chromium
.venv/bin/python -m unittest tests.test_two_players
```

## The pad editor

The pads use [Yjs](https://github.com/yjs/yjs) to merge everyone's typing, and [CodeMirror](https://codemirror.net) to edit. On the server, [pycrdt](https://github.com/y-crdt/pycrdt) merges and stores the same documents. The browser side is bundled once into `web/vendor/pad.js` and committed, so running the board needs no Node. To update it, change the versions in `pad/package.json`, then:

```bash
cd pad && npm install && npm run build
```

## Fonts

The handwriting fonts in `web/fonts/` are trimmed copies of open fonts from Google Fonts. Their credits and licenses are in that folder.
