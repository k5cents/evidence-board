# evidence-board

A shared corkboard for a tabletop group: cards and colored string, live for everyone with the link. There are no accounts. The link opens the board, and a board can also have one shared password.

The server is one Python file using aiohttp, the page is plain JavaScript, and each board is a JSON file.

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

## Use it

- **Cards:** add one from the toolbar, or double-click the cork for a note. Drag to move, click the text to edit.
- **String:** drag a pin to another card, or tap one pin and then the other card. Drag it to empty cork to make a new card that's already tied. Click a string to label it, mark it a hunch, or cut it.
- **Colors:** pins and string take the color of whoever placed them. Right-click one to change it, or long-press a card on a phone. Colors are red, blue, green, yellow, purple and white. Names without one get yellow.
- **Several cards:** Shift-drag a box on the cork, or Shift-click cards. Then drag any of them to move them all, or use the bar in the corner to line them up, spread out the ones that overlap, put an area around them, stamp, color or remove them. Ctrl+A selects everything and Delete removes what's selected.
- **Areas:** "Area" in the toolbar, then drag on the cork, draws a labeled part of the board. Drag its name to move it with every card inside. A card is inside when its pin is. Removing an area leaves its cards.
- **Paste:** Ctrl+V on the cork makes cards from copied text. Several lines can be one card or a card per line, and "Name: details" splits into title and text.
- **Mentions:** type `[[` in a card's text and pick a title to link to that card. Renaming a card updates its mentions. Two cards with the same title can't be told apart, so the link goes to one of them.
- **Stamps:** the same menu stamps a card confirmed, ruled out or dead. Cards that are ruled out, and dead theories, fade but stay up.
- **Open questions:** the same menu marks a card as something still to find out. "5 open questions" in the corner steps through them.
- **Link to a card:** "Copy link" in the same menu. The link opens the whole board, so share it like the board's own.
- **New:** "3 new" in the corner steps through cards other people added or changed since you last looked. Each device keeps its own count, and moving a card doesn't count.
- **Search:** press `/`. Enter goes to the next match and Shift+Enter to the one before. It covers titles, text, names, stamps, string labels, and the name of the area a card is in.
- **Follow:** this button on a card dims everything the card isn't tied to. "One step further" adds whatever those cards are tied to.
- **How are they connected?** Select two cards and this button shows the shortest string between them.
- **Look here:** Alt-click (Option on a Mac), or long-press the cork on a phone, to show everyone a spot. If it's off their screen they get an arrow to click.
- **Who's writing:** a card someone is writing on is outlined in their color. If two people change the same text at once, the last one to type wins.
- **Undo:** Ctrl+Z or Cmd+Z takes back your own changes, and Shift redoes them. It leaves anything someone else has changed since. Reloading the page clears the history.
- **Recap:** under More. Pick an earlier day and it lists what's new, stamped, answered, rewritten and taken down since, ready to copy.
- **Rewind:** under More. Slide or play through earlier days. Nothing can be changed there, and other people can keep working. Both use the daily backups, so they go back 60 active days at most.
- **Export:** under More, downloads JSON. Cards carry their author and edit times (moving a card isn't an edit), strings carry the titles they join, `loose` marks cards with no string, `stamp` is the card's stamp, `question` marks open questions, and `areas` names the areas a card is in.

## Look after it

Run these with `docker compose exec evidence-board` in front. With more than one board, add its key at the end.

- **`python board.py password`** sets, changes or (if left empty) removes the password. It applies at once. Devices are remembered for 180 days, and changing the password signs them out on their next page load. Restart the container to cut off pages already open. Ten wrong tries from one address means a ten-minute wait.
- **`python board.py export`** prints the same JSON as the button, without needing the password.

Everything is in `data/`: `<key>.json` is the board and `<key>.lock` its hashed password. `backups/` keeps a copy from the start of each active day, up to 60. To replace a leaked link, stop the server, rename both to a new key, and start it again.

## Tests

```bash
.venv/bin/python -m unittest discover tests
```
