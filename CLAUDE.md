# Evidence board

A shared board for a D&D party: one Python server (`board.py`), one plain JavaScript page (`web/board.js`), and boards kept as JSON files in `data/`. It should stay small. No frameworks and no build step, except the pad editor in `pad/`, which is built into `web/vendor/pad.js`.

`data/` holds real boards, passwords and private notes. Don't open it unless asked, and never test against it. Set `BOARD_DATA` to a scratch folder instead.

## Before a change is done

Most bugs here have come from a feature that worked for one person on a good connection. For anything a player can do, try it when:

- **someone else is editing the same thing.** Send only what this person changed, and never undo or remove what someone else added.
- **the connection drops**, before and after, and the server restarts. Nothing typed may be lost without a word.
- **it's undone and redone.**
- **it meets the other features:** notes taped under a card, strings, areas, an open pad, an open menu, a group selection, rewind.
- **it's on a phone:** a small screen and touch.
- **the text is awkward:** blank, at the length limit, emoji.

Losing someone's writing, or showing private notes to the wrong player, is worth stopping for. Most else can wait until a player minds.

## Working on it

- One feature or fix per pull request.
- Merging to `main` deploys: the live board installs it within minutes, once nobody has it open. Only merge when asked, and treat the pull request as the last check.
- `compose.yml` and `deploy/` aren't deployed that way. If a change touches them, say in the pull request that they need copying to the server by hand, and keep the board working with the old copies until then.
- `deploy/update.sh` tells whether anyone is connected by the board's port, and checks a new version with `/healthz` and `board.py export`. Changing any of those can stop updates.
- A server change comes with a test in `tests/test_board.py` that fails without it.
- Before merging something risky, have someone who didn't write it try to break it, a fresh agent for example.
- A page left open from before an update must still work with the new server, and old board files must still open.
- When something changes for players or whoever runs the server, update the README.
